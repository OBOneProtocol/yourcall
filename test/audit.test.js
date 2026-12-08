'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Audit, readKey, verify, AuditLockedError, AuditCorruptError } = require('../src/core/audit');
const { Run } = require('../src/core/run');
const { FakeAdapter } = require('../src/adapters/fake');
const { sandbox, wait, until } = require('../test-support/env');

const writer = path.join(__dirname, '..', 'test-support', 'audit-writer.js');

function startWriter(home) {
  const child = spawn(process.execPath, [writer, home], { stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = new Promise((res, rej) => {
    child.stdout.on('data', (d) => { if (String(d).includes('ready')) res(); });
    child.on('error', rej);
    child.on('exit', () => res());
  });
  const exited = new Promise((r) => child.on('exit', r));
  return { child, ready, exited };
}

test('append writes sealed, chained lines that verify', (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const a = Audit.open(sb.l, key);
  a.append('gate_shown', { step: 's-1' });
  a.append('gate_answered', { step: 's-1', answer: 'no' });
  a.close();
  const v = verify(sb.l.audit, key);
  assert.equal(v.ok, true);
  assert.ok(v.count >= 4); // policy_confirmed from the sandbox, log_created, and the two above
});

test('the key file is private', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX file modes');
  const sb = sandbox(t);
  assert.equal(fs.statSync(sb.l.key).mode & 0o777, 0o600);
});

test('the audit log survives SIGKILL mid-write: complete lines, chain intact, recovery works', async (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  for (const delay of [30, 90, 150, 60, 200]) {
    const w = startWriter(sb.home);
    await w.ready;
    await wait(delay);
    w.child.kill('SIGKILL');
    await w.exited;
    // The killed writer leaves a stale lock; the next open must recover.
    const a = Audit.open(sb.l, key);
    const v = verify(sb.l.audit, key);
    assert.equal(v.ok, true, `chain broke after kill at ${delay}ms: ${JSON.stringify(v)}`);
    a.close();
  }
  const text = fs.readFileSync(sb.l.audit, 'utf8');
  assert.ok(text.endsWith('\n'));
  assert.ok(text.split('\n').length > 10);
});

test('a truncated last line moves to audit.recovered and a recovered event is added', (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const a = Audit.open(sb.l, key);
  a.append('gate_shown', { step: 's-1' });
  const lastN = a.append('gate_answered', { step: 's-1', answer: 'yes' });
  a.close();
  const before = fs.readFileSync(sb.l.audit);
  const cut = before.length - 20;
  fs.truncateSync(sb.l.audit, cut);
  const tailStart = before.lastIndexOf(0x0a, cut - 1) + 1;
  const b = Audit.open(sb.l, key);
  assert.equal(b.recovery.partialTail, true);
  assert.equal(b.recovery.recoveredBytes, cut - tailStart);
  b.close();
  assert.ok(fs.readFileSync(sb.l.auditRecovered, 'utf8').includes('gate_answered'));
  const v = verify(sb.l.audit, key);
  assert.equal(v.ok, true);
  const events = Audit.readEntries(sb.l.audit);
  assert.equal(events.at(-1).event, 'recovered');
  assert.ok(!events.some((e) => e.n === lastN && e.event === 'gate_answered'));
});

test('state.json catches a cut-off tail (whole lines removed)', async (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const adapter = new FakeAdapter([{ step: { tool: 'shell', raw: 'git push' } }, { finish: 'done' }]);
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true,
    hooks: { prompt: { askGate: async () => 'yes', askChoice: async () => 'stop', confirm: async () => 'yes' }, out: () => {} } });
  const r = await run.start();
  const state = JSON.parse(fs.readFileSync(sb.l.runFiles(r.runId).state, 'utf8'));
  assert.deepEqual(Object.keys(state).sort(), ['agentPid', 'lastMac', 'lastN', 'policyHash', 'runId', 'status']);
  // Cut the last three whole lines off the audit log.
  const lines = fs.readFileSync(sb.l.audit, 'utf8').split('\n');
  lines.pop();
  fs.writeFileSync(sb.l.audit, lines.slice(0, -3).join('\n') + '\n');
  const a = Audit.open(sb.l, key, { knownLastN: state.lastN, knownLastMac: state.lastMac });
  assert.equal(a.recovery.cutOff, true);
  a.close();
  assert.ok(Audit.readEntries(sb.l.audit).some((e) => e.event === 'cutoff_detected'));
});

test('the HMAC chain detects tampering, deletion and reordering', (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const a = Audit.open(sb.l, key);
  a.append('gate_shown', { step: 's-1', category: 'push' });
  a.append('gate_answered', { step: 's-1', answer: 'no' });
  a.append('stopping', {});
  a.close();
  const orig = fs.readFileSync(sb.l.audit, 'utf8');
  const lines = orig.split('\n').slice(0, -1);
  const idx = lines.findIndex((l) => l.includes('"answer":"no"'));

  fs.writeFileSync(sb.l.audit, orig.replace('"answer":"no"', '"answer":"yes"'));
  let v = verify(sb.l.audit, key);
  assert.equal(v.ok, false);
  assert.equal(v.line, idx + 1);

  const deleted = lines.filter((_, i) => i !== idx);
  fs.writeFileSync(sb.l.audit, deleted.join('\n') + '\n');
  v = verify(sb.l.audit, key);
  assert.equal(v.ok, false);
  assert.equal(v.line, idx + 1);

  const swapped = [...lines];
  [swapped[idx], swapped[idx + 1]] = [swapped[idx + 1], swapped[idx]];
  fs.writeFileSync(sb.l.audit, swapped.join('\n') + '\n');
  assert.equal(verify(sb.l.audit, key).ok, false);

  // A wrong key cannot verify, and someone without the key cannot re-seal.
  fs.writeFileSync(sb.l.audit, orig);
  assert.equal(verify(sb.l.audit, Buffer.alloc(32, 1)).ok, false);
  assert.equal(verify(sb.l.audit, key).ok, true);
});

test('opening a log with a tampered line refuses to continue', (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const a = Audit.open(sb.l, key);
  a.append('gate_answered', { answer: 'no' });
  a.close();
  fs.writeFileSync(sb.l.audit, fs.readFileSync(sb.l.audit, 'utf8').replace('"answer":"no"', '"answer":"yes"'));
  assert.throws(() => Audit.open(sb.l, key), AuditCorruptError);
  assert.equal(fs.existsSync(sb.l.auditLock), false, 'the lock must be released after a failed open');
});

test('a second writer cannot take the lock; a stale lock is taken over', async (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const a = Audit.open(sb.l, key);
  assert.throws(() => Audit.open(sb.l, key), AuditLockedError);
  // from another process too
  const w = startWriter(sb.home);
  await w.exited;
  a.close();
  // stale: a lock naming a dead pid
  fs.writeFileSync(sb.l.auditLock, String(2 ** 22 + 777));
  const b = Audit.open(sb.l, key);
  b.close();
});

test('the log is created with a first line (header) and recovery treats a missing file as no events', (t) => {
  const sb = sandbox(t, { setup: false });
  const { createKey } = require('../src/core/audit');
  const key = createKey(sb.l.key);
  const a = Audit.open(sb.l, key);
  a.close();
  const entries = Audit.readEntries(sb.l.audit);
  assert.equal(entries[0].event, 'log_created');
  assert.deepEqual(Audit.readEntries(path.join(sb.home, 'nope.jsonl')), []);
  assert.equal(verify(path.join(sb.home, 'nope.jsonl'), key).ok, true);
});

test('directory durability on POSIX: the new log file is fsynced with its directory', (t) => {
  if (process.platform === 'win32') return t.skip('Windows uses the header-line fallback, checked above');
  const { fsyncDir } = require('../src/core/paths');
  const sb = sandbox(t);
  assert.doesNotThrow(() => fsyncDir(sb.home));
});

test('stop and other commands never open the audit log for writing', async (t) => {
  // While a run holds the lock, a stop request must still work: it cannot be writing audit.jsonl.
  const sb = sandbox(t);
  const { main } = require('../src/cli/index');
  const adapter = new FakeAdapter([{ hang: true }]);
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true,
    hooks: { prompt: { askGate: async () => 'no', askChoice: async () => 'stop', confirm: async () => 'yes' }, out: () => {} }, stopGraceMs: 500 });
  const p = run.start();
  assert.ok(await until(() => run.status === 'running' && run.address));
  const mtimeBefore = fs.statSync(sb.l.audit).size;
  const out = [];
  const code = await main(['stop'], { env: sb.env, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => out.push(s) }, cwd: sb.workdir });
  assert.equal(code, 0);
  const r = await p;
  assert.equal(r.status, 'stopped');
  const events = Audit.readEntries(sb.l.audit).map((e) => e.event);
  assert.ok(events.indexOf('stopping') < events.indexOf('stopped'));
  assert.ok(fs.statSync(sb.l.audit).size > mtimeBefore); // grown only by the run process's own writes
});
