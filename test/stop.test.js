'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { main } = require('../src/cli/index');
const { Audit, verify, readKey } = require('../src/core/audit');
const { Run } = require('../src/core/run');
const { FakeAdapter } = require('../src/adapters/fake');
const { execFileSync } = require('node:child_process');

// A killed process whose parent is frozen stays a zombie; it is not running.
function running(pid) {
  try { return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()) && execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim() !== ''; } catch { return false; }
}
const { sandbox, until, wait, auditEntries } = require('../test-support/env');

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX signals' : false };
const childScript = path.join(__dirname, '..', 'test-support', 'run-child.js');

function startChild(t, sb, mode) {
  const child = spawn(process.execPath, [childScript, sb.home, sb.workdir, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } const m = /READY (\d+)/.exec(out); if (m) { try { process.kill(-Number(m[1]), 'SIGKILL'); } catch { /* gone */ } } });
  return { child, exited, output: () => out, ready: () => until(() => out.includes('READY'), 8000) };
}

test('SIGINT while a gate is pending: the run ends, the gated step never runs, stopping then stopped', posixOnly, async (t) => {
  const sb = sandbox(t);
  const c = startChild(t, sb, 'gate');
  assert.ok(await c.ready(), c.output());
  c.child.kill('SIGINT');
  const { code } = await c.exited;
  assert.equal(code, 0, c.output());
  assert.equal(fs.existsSync(path.join(sb.workdir, 'gated-step-ran')), false);
  const ev = auditEntries(sb.l).map((e) => e.event);
  assert.ok(ev.indexOf('gate_shown') < ev.indexOf('stopping'));
  assert.ok(ev.indexOf('stopping') < ev.indexOf('stopped'));
  assert.match(c.output(), /OUT Stopping\. Nothing new will start\. This takes up to 5 seconds\./);
  assert.match(c.output(), /OUT Stopped\. 0 steps done\. Half done, check these: none\./);
  assert.equal(verify(sb.l.audit, readKey(sb.l.key)).ok, true);
  assert.ok(!fs.existsSync(sb.l.auditLock), 'the lock is released');
});

test('`runner-core stop` asks the run process to stop; stop itself writes nothing to the audit log', posixOnly, async (t) => {
  const sb = sandbox(t);
  const c = startChild(t, sb, 'gate');
  assert.ok(await c.ready(), c.output());
  const sizeBefore = fs.statSync(sb.l.audit).size;
  const lines = [];
  const code = await main(['stop'], { env: sb.env, stdout: { write: (s) => lines.push(s) }, stderr: { write: (s) => lines.push(s) }, cwd: sb.workdir });
  assert.equal(code, 0);
  const { code: exitCode } = await c.exited;
  assert.equal(exitCode, 0, c.output());
  assert.equal(fs.existsSync(path.join(sb.workdir, 'gated-step-ran')), false);
  const entries = auditEntries(sb.l);
  // every line after the pre-existing ones was written by the run process (it carries the run id)
  const fresh = entries.filter((e) => e.n > 0).slice(-6);
  assert.ok(fresh.every((e) => e.run === 'r-0001' || e.event === 'provider_shown'), JSON.stringify(fresh.map((e) => [e.event, e.run])));
  assert.ok(fs.statSync(sb.l.audit).size > sizeBefore);
  assert.equal(JSON.parse(fs.readFileSync(sb.l.runFiles('r-0001').runJson, 'utf8')).status, 'stopped');
});

test('stop when the run process does not answer kills the agent tree; the next start marks the run interrupted', posixOnly, async (t) => {
  const sb = sandbox(t);
  const c = startChild(t, sb, 'agent');
  assert.ok(await c.ready(), c.output());
  const agentPid = Number(/READY (\d+)/.exec(c.output())[1]);
  assert.ok(running(agentPid));
  const runJson = sb.l.runFiles('r-0001').runJson;
  assert.ok(await until(() => JSON.parse(fs.readFileSync(runJson, 'utf8')).agentPid === agentPid, 4000), 'run.json never recorded the agent pid');
  c.child.kill('SIGSTOP'); // frozen: it cannot answer
  const auditBefore = fs.readFileSync(sb.l.audit, 'utf8');
  const lines = [];
  const code = await main(['stop'], { env: sb.env, stdout: { write: (s) => lines.push(s) }, stderr: { write: (s) => lines.push(s) }, cwd: sb.workdir, stopTimeoutMs: 400 });
  assert.equal(code, 0);
  assert.match(lines.join(''), /did not answer, so its agent was stopped directly/);
  assert.ok(await until(() => !running(agentPid), 4000), 'agent tree still alive');
  assert.equal(fs.readFileSync(sb.l.audit, 'utf8'), auditBefore, 'stop must not write the audit log');
  c.child.kill('SIGKILL');
  await c.exited;
  // The next start notices the dead run and marks it interrupted.
  const run = new Run({ home: sb.home, adapter: new FakeAdapter([{ finish: 'done' }]), task: 't', workdir: sb.workdir, env: sb.env, hooks: { out: () => {} }, interactive: false });
  await run.start();
  assert.equal(JSON.parse(fs.readFileSync(sb.l.runFiles('r-0001').runJson, 'utf8')).status, 'interrupted');
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'interrupted' && e.run === 'r-0001'));
});

test('stop with no run going says so', async (t) => {
  const sb = sandbox(t);
  const lines = [];
  const code = await main(['stop'], { env: sb.env, stdout: { write: (s) => lines.push(s) }, stderr: { write: (s) => lines.push(s) }, cwd: sb.workdir });
  assert.equal(code, 0);
  assert.match(lines.join(''), /No run is going right now/);
});
