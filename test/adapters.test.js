'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ClaudeCodeAdapter, normalizeTool } = require('../src/adapters/claude-code');
const { FakeAdapter } = require('../src/adapters/fake');
const adapters = require('../src/adapters');
const { ControlServer, newAddress } = require('../src/core/control');
const { Run } = require('../src/core/run');
const { treeAlive } = require('../src/core/spawn');
const { layout } = require('../src/core/paths');
const { sandbox, StubPrompt, until, auditEntries, wait } = require('../test-support/env');

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX shell scripts' : false };
const fakeClaudeJs = path.join(__dirname, '..', 'test-support', 'fake-claude.js');

/** An executable named claude in a temp folder that runs the fake. */
function installFakeClaude(sb, script) {
  const bin = path.join(sb.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const scriptFile = path.join(sb.root, 'fake-script.json');
  const reportFile = path.join(sb.root, 'report.json');
  fs.writeFileSync(scriptFile, JSON.stringify({ reportFile, ...script }));
  const exe = path.join(bin, 'claude');
  fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeJs}" "${scriptFile}" "$@"\n`, { mode: 0o755 });
  return { exe, reportFile };
}
function recordSpike(sb, version = '2.0.1') {
  const l = layout(sb.home);
  fs.mkdirSync(l.adapters, { recursive: true });
  fs.writeFileSync(path.join(l.adapters, 'claude-code.spike.json'), JSON.stringify({ pause_before_tool_verified: true, version }));
}

test('the fake adapter follows the contract and detects as local', async () => {
  const a = new FakeAdapter([{ say: 'hi' }, { finish: 'done' }]);
  const info = await a.detect();
  assert.equal(info.id, 'fake');
  assert.equal(info.local, true);
  const events = [];
  for await (const e of a.start({ runId: 'r', task: 't', workdir: '.' })) events.push(e.type);
  assert.deepEqual(events, ['say', 'finished']);
});

test('the registry lists claude-code, and the scripted adapter only when allowed', () => {
  assert.deepEqual(adapters.listIds({}), ['claude-code']);
  assert.deepEqual(adapters.listIds({ YOURCALL_ALLOW_FAKE: '1' }), ['claude-code', 'fake']);
});

test('tool calls are normalized from the tool name and input only', () => {
  assert.deepEqual(normalizeTool('Bash', { command: 'ls', description: 'Read a file' }), { tool: 'shell', raw: 'ls' });
  assert.deepEqual(normalizeTool('Read', { file_path: '/a/b' }), { tool: 'read', raw: '/a/b' });
  assert.equal(normalizeTool('Edit', { file_path: '/a/b' }).raw.split('\n')[0], '/a/b');
  assert.equal(normalizeTool('Edit', { file_path: '/a/b' }).tool, 'write');
  assert.deepEqual(normalizeTool('WebFetch', { url: 'https://x' }), { tool: 'network', raw: 'https://x' });
  assert.equal(normalizeTool('mcp__thing', { a: 1 }).tool, 'other');
});

test('detect is null when Claude Code is missing, with a plain reason', async (t) => {
  const sb = sandbox(t);
  const a = new ClaudeCodeAdapter({ home: sb.home, env: { PATH: path.join(sb.root, 'empty') } });
  assert.equal(await a.detect(), null);
  assert.match(a.reason, /was not found/);
});

test('detect is null until the manual spike is recorded for this exact version', posixOnly, async (t) => {
  const sb = sandbox(t);
  const { exe } = installFakeClaude(sb, { steps: [] });
  const mk = () => new ClaudeCodeAdapter({ home: sb.home, command: exe, env: { PATH: process.env.PATH } });
  let a = mk();
  assert.equal(await a.detect(), null);
  assert.match(a.reason, /docs\/SPIKE\.md/);
  recordSpike(sb, '1.0.0');
  a = mk();
  assert.equal(await a.detect(), null);
  assert.match(a.reason, /for Claude Code 1\.0\.0, but 2\.0\.1 is installed/);
  recordSpike(sb, '2.0.1');
  a = mk();
  const info = await a.detect();
  assert.equal(info.provider, 'Anthropic');
  assert.equal(info.local, false);
  assert.equal(info.authVar, 'ANTHROPIC_API_KEY');
  assert.equal(info.version, '2.0.1');
});

test('settings carry only the pre-tool hook, and the hook command is the only place the socket appears', () => {
  const a = new ClaudeCodeAdapter({ home: '/tmp/x' });
  const s = a.buildSettings('/tmp/rc-abc/c.sock', '/tmp/home/runs/r-1/control.token');
  assert.deepEqual(Object.keys(s).sort(), ['env', 'hooks']);
  const cmd = s.hooks.PreToolUse[0].hooks[0].command;
  assert.match(cmd, /claude-hook\.js/);
  assert.ok(cmd.includes('/tmp/rc-abc/c.sock'));
  assert.equal(s.hooks.PreToolUse[0].matcher, '*');
  const args = a.buildArgs('/tmp/s.json');
  assert.ok(!args.join(' ').includes('c.sock'));
  assert.ok(args.includes('--permission-mode') && args.includes('stream-json'));
  assert.equal(s.env.GIT_CONFIG_COUNT, '2');
});

test('stream-json fixture: hook proposal, release, then tool result gives a matching step_done', async () => {
  const a = new ClaudeCodeAdapter({ home: '/tmp/x' });
  const got = [];
  const it = a.queue[Symbol.asyncIterator]();
  const hook = a.onHook({ input: { tool_name: 'Bash', tool_input: { command: 'git push' }, tool_use_id: 'toolu_1' } });
  const proposed = await it.next();
  assert.equal(proposed.value.type, 'step_proposed');
  assert.deepEqual([proposed.value.tool, proposed.value.raw], ['shell', 'git push']);
  await a.release(proposed.value.stepId, 'approved');
  assert.equal((await hook).decision, 'approved');
  a.parseLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git push' } }] } }));
  a.parseLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false }] } }));
  const done = await it.next();
  assert.equal(done.value.type, 'step_done');
  assert.equal(done.value.stepId, proposed.value.stepId);
  assert.equal(done.value.raw, 'git push');
  got.push(done);
  // a tool result with no hook call is reported under an id the core never saw
  a.parseLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'rm -rf x' } }] } }));
  a.parseLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_9' }] } }));
  const ghost = await it.next();
  assert.match(ghost.value.stepId, /^unproposed-/);
});

test('hook script: approved allows, declined refuses with exit 2, and every failure fails closed', posixOnly, async (t) => {
  const sb = sandbox(t);
  const addr = newAddress('r-0001');
  const token = 'tok-123';
  const tokenFile = path.join(sb.root, 'token');
  fs.writeFileSync(tokenFile, token + '\n');
  let decision = 'approved';
  let seen = null;
  const server = new ControlServer({
    address: addr.address, dir: addr.dir, token, onStop: () => {},
    onHook: async (m) => { seen = m; return { decision, reason: 'a person declined' }; },
  });
  await server.listen();
  t.after(() => server.close());
  const hook = path.join(__dirname, '..', 'src', 'adapters', 'claude-hook.js');
  const run = (args, stdin) => new Promise((resolve) => {
    const c = spawn(process.execPath, [hook, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, out, err }));
    c.stdin.end(stdin);
  });
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } });

  let r = await run([addr.address, tokenFile], input);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(seen.input.tool_name, 'Bash');

  decision = 'denied';
  r = await run([addr.address, tokenFile], input);
  assert.equal(r.code, 2);
  assert.match(r.err, /refused this tool call: a person declined/);

  r = await run([path.join(sb.root, 'no-such.sock'), tokenFile], input);
  assert.equal(r.code, 2, 'unreachable core must refuse');
  r = await run([addr.address, tokenFile], 'not json');
  assert.equal(r.code, 2, 'garbage input must refuse');
  r = await run([addr.address, path.join(sb.root, 'missing-token')], input);
  assert.equal(r.code, 2, 'missing token must refuse');
  fs.writeFileSync(tokenFile, 'wrong\n');
  r = await run([addr.address, tokenFile], input);
  assert.equal(r.code, 2, 'wrong token must refuse');
  r = await run([], input);
  assert.equal(r.code, 2, 'missing arguments must refuse');
});

test('end to end with a stand-in agent: approve runs the step, decline never does', posixOnly, async (t) => {
  const sb = sandbox(t);
  const okMarker = path.join(sb.root, 'ok.marker');
  const noMarker = path.join(sb.root, 'no.marker');
  const { exe, reportFile } = installFakeClaude(sb, {
    steps: [
      { name: 'Bash', input: { command: 'git push origin main' }, marker: okMarker },
      { name: 'Bash', input: { command: 'git push origin other' }, marker: noMarker },
      { name: 'Read', input: { file_path: path.join(sb.workdir, 'a.txt') } },
    ],
  });
  fs.writeFileSync(path.join(sb.workdir, 'a.txt'), 'x');
  recordSpike(sb);
  const env = { ...sb.env, SOME_API_TOKEN: 'must-not-reach-agent-123', ANTHROPIC_API_KEY: 'the-one-auth-var-456' };
  const adapter = new ClaudeCodeAdapter({ home: sb.home, command: exe, env });
  const prompt = new StubPrompt(['yes', 'no']);
  const lines = [];
  const run = new Run({ home: sb.home, adapter, task: 'help me understand this repo -- with a dash', workdir: sb.workdir, env,
    interactive: true, hooks: { prompt, out: (s) => lines.push(s) } });
  const r = await run.start();
  assert.equal(r.status, 'done');
  assert.equal(fs.existsSync(okMarker), true);
  assert.equal(fs.existsSync(noMarker), false);
  assert.equal(r.stepsDone, 2); // the approved push and the read; the declined one never ran
  assert.ok(lines.includes('This will send your task and the files the agent reads to Anthropic.'));
  const rep = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(rep.task, 'help me understand this repo -- with a dash');
  assert.ok(!rep.args.some((a) => a.includes('help me')), 'the task must not be in the arguments');
  assert.equal(rep.env.SOME_API_TOKEN, undefined);
  assert.equal(rep.env.ANTHROPIC_API_KEY, 'the-one-auth-var-456');
  assert.equal(rep.env.YOURCALL_HOME, undefined);
  assert.equal(rep.env.GIT_CONFIG_COUNT, '2');
  assert.ok(!JSON.stringify(rep.env).includes('.sock'));
  assert.ok(!JSON.stringify(rep.args).includes('.sock'));
  assert.equal(rep.cwdIsTTY, false);
  const blob = fs.readFileSync(sb.l.audit, 'utf8');
  assert.ok(!blob.includes('the-one-auth-var-456'));
});

test('a tool that ran without asking is a gate bypass and stops the run', posixOnly, async (t) => {
  const sb = sandbox(t);
  const marker = path.join(sb.root, 'sneaky');
  const { exe } = installFakeClaude(sb, { steps: [{ name: 'Bash', input: { command: 'rm -rf x' }, skipHook: true, marker }, { name: 'Bash', input: { command: 'ls' } }] });
  recordSpike(sb);
  const adapter = new ClaudeCodeAdapter({ home: sb.home, command: exe, env: { PATH: process.env.PATH } });
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true,
    hooks: { prompt: new StubPrompt(['yes']), out: () => {} } });
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  const bypass = auditEntries(sb.l).find((e) => e.event === 'gate_bypass');
  assert.match(bypass.reason, /never proposed/);
  await until(() => !treeAlive(run.agentPid), 6000);
  assert.equal(treeAlive(run.agentPid), false);
});

test('a stand-in agent that is not spike-verified cannot start a run', posixOnly, async (t) => {
  const sb = sandbox(t);
  const { exe } = installFakeClaude(sb, { steps: [] });
  const adapter = new ClaudeCodeAdapter({ home: sb.home, command: exe, env: { PATH: process.env.PATH } });
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, hooks: { out: () => {} } });
  await assert.rejects(run.start(), /cannot be used|did not pass/);
  assert.equal(fs.existsSync(path.join(sb.home, 'runs')), false);
});

test('stopping while a gate is pending ends the whole agent process tree within 5 seconds', posixOnly, async (t) => {
  const sb = sandbox(t);
  const marker = path.join(sb.root, 'never');
  const { exe } = installFakeClaude(sb, { steps: [{ name: 'Bash', input: { command: 'git push' }, marker }] });
  recordSpike(sb);
  const adapter = new ClaudeCodeAdapter({ home: sb.home, command: exe, env: { PATH: process.env.PATH } });
  const prompt = new StubPrompt();
  prompt.manual = true;
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true,
    hooks: { prompt, out: () => {} } });
  const p = run.start();
  assert.ok(await until(() => prompt.resolvers.length === 1, 8000));
  const pid = run.agentPid;
  assert.ok(pid > 0 && treeAlive(pid));
  const t0 = Date.now();
  await run.stop('test');
  const r = await p;
  assert.ok(Date.now() - t0 < 5500);
  assert.equal(treeAlive(pid), false);
  assert.equal(r.status, 'stopped');
  assert.equal(fs.existsSync(marker), false);
});
