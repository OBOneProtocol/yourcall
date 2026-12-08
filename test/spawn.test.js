'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { spawnAgent, scrubEnv, treeAlive, endTree } = require('../src/core/spawn');

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX process model' : false };

function output(child) {
  return new Promise((resolve) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
  });
}

test('the environment is scrubbed: only named variables pass, secrets only via the one authVar', () => {
  const parent = {
    PATH: '/bin', HOME: '/home/x', LANG: 'en_US', LC_ALL: 'C', GH_TOKEN: 'a', MY_KEY: 'b', DB_SECRET: 'c',
    AWS_ACCESS_KEY_ID: 'd', RANDOM_VAR: 'e', ANTHROPIC_API_KEY: 'api', YOURCALL_HOME: '/h',
  };
  const env = scrubEnv(parent, { authVar: 'ANTHROPIC_API_KEY', extra: { GIT_CONFIG_COUNT: '2' } });
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'GIT_CONFIG_COUNT', 'HOME', 'LANG', 'LC_ALL', 'PATH']);
  assert.throws(() => scrubEnv({}, { extra: { X_TOKEN: 'v' } }), /cannot be passed/);
  assert.equal(scrubEnv(parent).ANTHROPIC_API_KEY, undefined);
});

test('the agent has no controlling terminal and runs in a new session and group', posixOnly, async () => {
  const script = `
    const fs = require('fs');
    let tty = 'opened';
    try { fs.closeSync(fs.openSync('/dev/tty', 'r')); } catch (e) { tty = e.code; }
    console.log(JSON.stringify({ tty, pid: process.pid, stdinTTY: Boolean(process.stdin.isTTY), stdoutTTY: Boolean(process.stdout.isTTY) }));`;
  const child = spawnAgent({ command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: scrubEnv(process.env) });
  const r = JSON.parse((await output(child)).trim());
  assert.notEqual(r.tty, 'opened', 'the agent could open /dev/tty');
  assert.equal(r.stdinTTY, false);
  assert.equal(r.stdoutTTY, false);
  assert.equal(r.pid, child.pid);
});

test('the agent leads its own process group (setsid), apart from the run process', posixOnly, async () => {
  const child = spawnAgent({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 3000)'], cwd: process.cwd(), env: scrubEnv(process.env) });
  try {
    const row = execFileSync('ps', ['-o', 'pgid=', '-p', String(child.pid)], { encoding: 'utf8' }).trim();
    assert.equal(Number(row), child.pid, 'the agent is not the leader of its own group');
    const mine = execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
    assert.notEqual(Number(mine), child.pid);
  } finally {
    await endTree(child.pid, { graceMs: 500 });
  }
});

test('private values (socket path, token) are refused in the environment and arguments', () => {
  const base = { command: process.execPath, cwd: process.cwd() };
  assert.throws(() => spawnAgent({ ...base, args: ['--sock', '/tmp/rc-x/c.sock'], env: {}, forbid: ['/tmp/rc-x/c.sock'] }), /arguments/);
  assert.throws(() => spawnAgent({ ...base, args: [], env: { A: 'tok-123' }, forbid: ['tok-123'] }), /environment/);
});

test('endTree ends the whole tree, including grandchildren, and forces it if it will not leave', posixOnly, async () => {
  const stubborn = `
    process.on('SIGTERM', () => {});
    const { spawn } = require('child_process');
    const g = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' });
    console.log(g.pid);
    setInterval(() => {}, 1000);`;
  const child = spawnAgent({ command: process.execPath, args: ['-e', stubborn], cwd: process.cwd(), env: scrubEnv(process.env) });
  const grandchild = Number((await new Promise((r) => child.stdout.once('data', r))).toString().trim());
  assert.ok(treeAlive(child.pid));
  const t0 = Date.now();
  const res = await endTree(child.pid, { graceMs: 300 });
  assert.equal(res.forced, true);
  assert.equal(res.gone, true);
  assert.ok(Date.now() - t0 < 3000);
  assert.throws(() => process.kill(grandchild, 0), /ESRCH/);
});
