'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { main } = require('../src/cli/index');
const adapters = require('../src/adapters');
const { ClaudeCodeAdapter } = require('../src/adapters/claude-code');
const { sandbox, until } = require('../test-support/env');
const { drive } = require('../test-support/cli');

const BIN = path.join(__dirname, '..', 'bin', 'yourcall.js');

/** A parent folder for demo temp folders, so tests can see what is left behind. */
function tmpParent(t) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-demo-parent-'));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));
  return fs.realpathSync(p);
}

function demoDrive(t, answers, extra = {}) {
  const parent = tmpParent(t);
  const env = { PATH: '/nonexistent', HOME: parent };
  const d = drive(env, answers, { ...extra, io: { demoTmp: parent, ...(extra.io || {}) } });
  return { d, parent };
}

test('demo, answer yes: the change really happens, the audit log verifies, the folder is removed', async (t) => {
  const { d, parent } = demoDrive(t, ['yes']);
  const code = await main(['demo', '--plain'], d.io);
  const text = d.text();
  assert.equal(code, 0, text);
  assert.equal(text.split('\n')[0], 'This is a demo. The agent is a scripted stand-in, not a real AI, and nothing leaves this computer.');
  assert.equal((text.match(/What happens:/g) || []).length, 1, 'only the change should ask');
  assert.match(text, /Read .*notes\.txt \(ok\)/);
  assert.match(text, /Result: you said yes, so the change really happened/);
  assert.match(text, /audit log is intact: \d+ entries/);
  assert.deepEqual(fs.readdirSync(parent), [], 'the demo folder must be gone');
});

test('demo, answer no: nothing changes', async (t) => {
  const { d, parent } = demoDrive(t, ['no']);
  const code = await main(['demo', '--plain'], d.io);
  assert.equal(code, 0, d.text());
  assert.match(d.text(), /Result: you said no, so nothing changed/);
  assert.match(d.text(), /audit log is intact/);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('demo with no terminal declines the change and exits cleanly', async (t) => {
  const { d, parent } = demoDrive(t, [], { isTTY: false });
  const code = await main(['demo', '--plain'], d.io);
  assert.equal(code, 0, d.text());
  assert.match(d.text(), /There is no terminal to ask you on/);
  assert.match(d.text(), /Result: the step was declined, so nothing changed/);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('demo: Ctrl+C at the question stops the run and removes the folder', async (t) => {
  const { d, parent } = demoDrive(t, []);
  const p = main(['demo', '--plain'], d.io);
  assert.ok(await until(() => d.text().includes('Type yes to do it'), 10000), d.text());
  d.input.write('\u0003');
  assert.equal(await p, 130, d.text());
  assert.deepEqual(fs.readdirSync(parent), []);
  assert.doesNotMatch(d.text(), /Result:/);
});

test('demo: a real Ctrl+C (SIGINT) to the process removes the folder', async (t) => {
  const parent = tmpParent(t);
  const { spawn } = require('node:child_process');
  const home = fs.mkdtempSync(path.join(parent, 'h-'));
  // No terminal here, so the demo finishes by itself; interrupt it as early as possible instead.
  const child = spawn(process.execPath, [BIN, 'demo'], { env: { PATH: '/nonexistent', HOME: home, TMPDIR: parent }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let sent = false;
  child.stdout.on('data', (x) => { out += x; if (!sent && out.includes('It works in a temporary folder')) { sent = true; child.kill('SIGINT'); } });
  const code = await new Promise((r) => child.on('close', (c, s) => r(c ?? s)));
  assert.ok(code === 130 || code === 0 || code === 'SIGINT', `exit ${code}`);
  assert.deepEqual(fs.readdirSync(parent).filter((n) => n.startsWith('yourcall-demo-')), []);
});

test('demo: closing the terminal (SIGHUP) removes the folder', { skip: process.platform === 'win32' }, async (t) => {
  const parent = tmpParent(t);
  const home = fs.mkdtempSync(path.join(parent, 'h-'));
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [BIN, 'demo'], { env: { PATH: '/nonexistent', HOME: home, TMPDIR: parent }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let sent = false;
  child.stdout.on('data', (x) => { out += x; if (!sent && out.includes('Read ')) { sent = true; child.kill('SIGHUP'); } });
  const code = await new Promise((r) => child.on('close', (c, s) => r(c ?? s)));
  assert.equal(sent, true, out);
  assert.equal(code, 129, out);
  assert.deepEqual(fs.readdirSync(parent).filter((n) => n.startsWith('yourcall-demo-')), []);
});

test('demo only names a way to stop that works for the demo', async (t) => {
  const { d } = demoDrive(t, ['yes']);
  assert.equal(await main(['demo', '--plain'], d.io), 0, d.text());
  assert.match(d.text(), /To stop it at any time, press Ctrl\+C\./);
  assert.doesNotMatch(d.text(), /yourcall stop/);
  assert.match(d.text(), /Asked to change .*todo\.txt/);
});

test('the demo agent cannot be chosen by run --adapter, an environment variable or config', async (t) => {
  assert.deepEqual(adapters.listIds({}), ['claude-code']);
  assert.deepEqual(adapters.listIds({ YOURCALL_ALLOW_FAKE: '1' }), ['claude-code', 'fake']);
  assert.throws(() => adapters.create('demo', { home: '/x' }), /Unknown agent/);
  const sb = sandbox(t);
  fs.writeFileSync(sb.l.config, JSON.stringify({ adapter: 'demo', workdir: sb.workdir }));
  const viaConfig = drive({ ...sb.env, YOURCALL_ALLOW_FAKE: '1' }, [], { cwd: sb.workdir, isTTY: false });
  assert.equal(await main(['run', 'x', '--plain'], viaConfig.io), 1);
  assert.match(viaConfig.text(), /"demo" is not an agent yourcall knows/);
  const viaFlag = drive({ ...sb.env, YOURCALL_ALLOW_FAKE: '1', YOURCALL_ADAPTER: 'demo' }, [], { cwd: sb.workdir, isTTY: false });
  assert.equal(await main(['run', 'x', '--adapter', 'demo', '--plain'], viaFlag.io), 1);
  assert.match(viaFlag.text(), /"demo" is not an agent yourcall knows/);
  assert.doesNotMatch(viaFlag.text(), /scripted stand-in/);
});

test('a real run with a wrong Claude Code version is still refused', async (t) => {
  const sb = sandbox(t);
  const bin = path.join(sb.root, 'bin');
  fs.mkdirSync(bin);
  const fake = path.join(bin, 'claude');
  fs.writeFileSync(fake, '#!/bin/sh\necho "9.9.9 (Claude Code)"\n', { mode: 0o755 });
  fs.mkdirSync(sb.l.adapters, { recursive: true });
  fs.writeFileSync(path.join(sb.l.adapters, 'claude-code.spike.json'), JSON.stringify({ pause_before_tool_verified: true, version: '1.0.0' }));
  const env = { ...sb.env, PATH: bin + path.delimiter + process.env.PATH };
  const a = new ClaudeCodeAdapter({ home: sb.home, env });
  assert.equal(await a.detect(), null);
  assert.match(a.reason, /done for Claude Code 1\.0\.0, but 9\.9\.9 is installed/);
  const d = drive(env, [], { cwd: sb.workdir, isTTY: false });
  assert.equal(await main(['run', 'x', '--dir', sb.workdir, '--plain'], d.io), 1);
  assert.doesNotMatch(d.text(), /scripted stand-in/);
});

test("the person's real data folder is not created or touched by the demo", (t) => {
  const parent = tmpParent(t);
  const home = path.join(parent, 'fakehome');
  fs.mkdirSync(home);
  const tmp = path.join(parent, 'tmp');
  fs.mkdirSync(tmp);
  const env = { PATH: '/nonexistent', HOME: home, TMPDIR: tmp, XDG_DATA_HOME: path.join(home, 'xdg'), APPDATA: path.join(home, 'appdata') };
  const r = spawnSync(process.execPath, [BIN, 'demo', '--plain'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(home), [], 'nothing may be created in the real home');
  assert.deepEqual(fs.readdirSync(tmp), [], 'the temporary folder must be removed');
  assert.match(r.stdout, /^This is a demo\. The agent is a scripted stand-in/);
});

test('npm pack lists src/demo', () => {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const files = JSON.parse(out)[0].files.map((f) => f.path);
  for (const f of ['src/demo/agent.js', 'src/demo/adapter.js', 'src/demo/index.js']) assert.ok(files.includes(f), f);
});

test('demo is in the help text', async () => {
  const d = drive({});
  assert.equal(await main(['help'], d.io), 0);
  assert.match(d.text(), /^ {2}demo /m);
});
