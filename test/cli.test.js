'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { main, parseArgs } = require('../src/cli/index');
const { Audit } = require('../src/core/audit');
const policy = require('../src/core/policy');
const msg = require('../src/text/messages');
const { sandbox, auditEntries } = require('../test-support/env');
const { drive } = require('../test-support/cli');

test('about --data prints the data statement text exactly', async (t) => {
  const sb = sandbox(t, { setup: false });
  const d = drive(sb.env);
  assert.equal(await main(['about', '--data'], d.io), 0);
  assert.equal(d.text(), msg.dataStatement(sb.home) + '\n');
  assert.match(d.text(), /^runner-core itself sends nothing anywhere and has no telemetry\. /);
  assert.match(d.text(), /the files it reads and the results of commands it runs to its provider\./);
  assert.match(d.text(), new RegExp(`Your run record stays on this computer, in ${sb.home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.$`, 'm'));
});

test('about shows the first-run text and the isolation line', async (t) => {
  const sb = sandbox(t, { setup: false });
  const d = drive(sb.env);
  assert.equal(await main(['about'], d.io), 0);
  assert.ok(d.text().includes(msg.FIRST_RUN));
  assert.ok(d.text().includes(msg.ISOLATION_LINE));
});

test('the bin entry point works and exits with the right code', (t) => {
  const sb = sandbox(t, { setup: false });
  const bin = path.join(__dirname, '..', 'bin', 'runner-core.js');
  const r = spawnSync(process.execPath, [bin, 'about', '--data'], { env: sb.env, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, msg.dataStatement(sb.home) + '\n');
  const bad = spawnSync(process.execPath, [bin, 'nonsense'], { env: sb.env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown command: nonsense/);
});

test('argument parsing', () => {
  assert.deepEqual(parseArgs(['run', 'do a thing', '--dir', '/x', '--plain']), { cmd: 'run', pos: ['do a thing'], flags: { dir: '/x', plain: true } });
});

test('setup asks three questions, writes a valid policy and logs it as confirmed', async (t) => {
  const sb = sandbox(t, { setup: false });
  const d = drive(sb.env, ['claude-code', sb.workdir, 'yes'], { cwd: sb.root });
  assert.equal(await main(['setup'], d.io), 0, d.text());
  assert.equal(d.remaining(), 0);
  const text = d.text();
  assert.ok(text.indexOf('1 of 3.') < text.indexOf('2 of 3.') && text.indexOf('2 of 3.') < text.indexOf('3 of 3.'));
  const written = policy.loadFile(sb.l.policy);
  assert.deepEqual(written, policy.defaultPolicy());
  const confirmed = auditEntries(sb.l).filter((e) => e.event === 'policy_confirmed');
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].policy_hash, policy.hashPolicy(written));
  assert.equal(confirmed[0].by, 'local-user');
  assert.deepEqual(JSON.parse(fs.readFileSync(sb.l.config, 'utf8')), { adapter: 'claude-code', workdir: sb.workdir });
  if (process.platform !== 'win32') assert.equal(fs.statSync(sb.l.key).mode & 0o777, 0o600);
});

test('setup re-asks on a bad answer and writes nothing without a terminal', async (t) => {
  const sb = sandbox(t, { setup: false });
  const d = drive(sb.env, ['firefox', 'claude-code', '/no/such/folder', sb.workdir, 'maybe', 'no'], { cwd: sb.root });
  assert.equal(await main(['setup'], d.io), 0, d.text());
  assert.match(d.text(), /"firefox" is not one of the choices/);
  assert.match(d.text(), /does not exist/);
  assert.match(d.text(), /edit .*policy\.json/);
  const none = sandbox(t, { setup: false });
  const n = drive(none.env, [], { isTTY: false });
  assert.equal(await main(['setup'], n.io), 1);
  assert.equal(fs.existsSync(none.l.key), false);
});

test('policy check reports valid and invalid files in plain words', async (t) => {
  const sb = sandbox(t, { setup: false });
  const good = path.join(sb.root, 'good.json');
  const bad = path.join(sb.root, 'bad.json');
  fs.writeFileSync(good, JSON.stringify({ version: 1, loosen: [{ command: 'touch a' }] }));
  fs.writeFileSync(bad, '{"version":1,"gates":{"push":"allow"}}');
  let d = drive(sb.env);
  assert.equal(await main(['policy', 'check', good], d.io), 0);
  assert.match(d.text(), /is valid/);
  assert.match(d.text(), /Asks less about: command "touch a"/);
  d = drive(sb.env);
  assert.equal(await main(['policy', 'check', bad], d.io), 1);
  assert.match(d.text(), /There is no way to switch a gate off/);
  d = drive(sb.env);
  assert.equal(await main(['policy', 'check', path.join(sb.root, 'missing.json')], d.io), 0);
  assert.match(d.text(), /built-in default applies/);
});

test('audit verify reports the first bad line', async (t) => {
  const sb = sandbox(t);
  let d = drive(sb.env);
  assert.equal(await main(['audit', 'verify'], d.io), 0);
  assert.match(d.text(), /intact: \d+ entries/);
  const lines = fs.readFileSync(sb.l.audit, 'utf8').split('\n');
  lines[0] = lines[0].replace('log_created', 'log_edited');
  fs.writeFileSync(sb.l.audit, lines.join('\n'));
  d = drive(sb.env);
  assert.equal(await main(['audit', 'verify'], d.io), 1);
  assert.match(d.text(), /problem at line 1: the entry was changed/);
});

test('run before setup says to run setup', async (t) => {
  const sb = sandbox(t, { setup: false });
  const d = drive(sb.env);
  assert.equal(await main(['run', 'do it'], d.io), 1);
  assert.match(d.text(), /Run `runner-core setup` first/);
});

test('run refuses an agent that has not passed its check, naming the reason', async (t) => {
  const sb = sandbox(t);
  const d = drive({ ...sb.env, PATH: path.join(sb.root, 'nothing') }, [], { cwd: sb.workdir });
  assert.equal(await main(['run', 'do it'], d.io), 1);
  assert.match(d.text(), /The agent "claude-code" cannot be used: Claude Code was not found/);
  assert.equal(fs.existsSync(sb.l.runs), false);
});

test('adapters lists the reason an agent is not usable', async (t) => {
  const sb = sandbox(t);
  const d = drive({ ...sb.env, PATH: path.join(sb.root, 'nothing') });
  assert.equal(await main(['adapters'], d.io), 0);
  assert.match(d.text(), /claude-code: not usable\. Claude Code was not found/);
});
