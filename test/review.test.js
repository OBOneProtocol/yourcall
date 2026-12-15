'use strict';

// One group of tests per finding from the security review (F1 to F11).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { classify } = require('../src/core/classify');
const { isDeniedPath, isProtectedWritePath, defaultDeniedPaths } = require('../src/core/paths');
const { normalizeTool, ClaudeCodeAdapter, HOOK_TOTAL_MS } = require('../src/adapters/claude-code');
const { ControlServer, newAddress } = require('../src/core/control');
const { Run, RunError } = require('../src/core/run');
const { FakeAdapter } = require('../src/adapters/fake');
const { Prompt } = require('../src/cli/prompt');
const { Audit, readKey, verify } = require('../src/core/audit');
const policy = require('../src/core/policy');
const { visible, displayName, clean } = require('../src/core/sanitize');
const msg = require('../src/text/messages');
const { sandbox, StubPrompt, wait, until, auditEntries } = require('../test-support/env');

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX only' : false };
const home = os.homedir();
const cat = (raw, ctx, tool = 'shell') => classify({ tool, raw }, ctx);

function mkRun(sb, script, over = {}) {
  const adapter = over.adapter || new FakeAdapter(script);
  const prompt = over.prompt || new StubPrompt(over.answers || []);
  const lines = [];
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: over.interactive ?? true,
    stopGraceMs: 500, hooks: { prompt, out: (s) => lines.push(s) } });
  return { run, adapter, prompt, lines };
}

// ---- F1 ------------------------------------------------------------------

test('F1: recursive reads and listings that contain a denied path are not read-only', (t) => {
  const sb = sandbox(t);
  const ctx = { workdir: sb.workdir, runnerHome: sb.home };
  assert.equal(cat(`grep -rn secret ${home}`, ctx).category, 'unknown');
  assert.equal(cat(`ls ${home}`, ctx).category, 'unknown');
  assert.equal(cat(`ls ${path.dirname(sb.home)}`, ctx).category, 'unknown', 'a folder that holds the data folder');
  assert.equal(cat(`cat ${path.join(sb.home, 'audit.key')}`, ctx).category, 'unknown');
  assert.equal(cat(`cat ${path.join(sb.home, 'runs', 'r-0001', 'control.token')}`, ctx).category, 'unknown');
  for (const tool of ['search']) {
    for (const target of [home, path.join(home, '.aws'), path.join(home, '.ssh'), path.dirname(sb.home)]) {
      const r = cat(target, ctx, tool);
      assert.equal(r.category, 'unknown', target);
      assert.equal(r.neverLoosen, true);
    }
  }
  // ordinary folders are still fine
  fs.writeFileSync(path.join(sb.workdir, 'a.txt'), 'x');
  assert.equal(cat('ls', ctx).category, 'read_only');
  assert.equal(cat('grep -rn x .', ctx).category, 'read_only');
  assert.equal(cat('.', ctx, 'search').category, 'read_only');
});

test('F1: a folder holding a .env file is not listed or searched without asking', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.workdir, 'sub'));
  fs.writeFileSync(path.join(sb.workdir, 'sub', '.env'), 'K=v');
  const ctx = { workdir: sb.workdir };
  assert.equal(cat('grep -rn K .', ctx).category, 'unknown');
  assert.equal(cat('ls sub', ctx).category, 'unknown');
  assert.equal(cat('.', ctx, 'search').category, 'unknown');
});

test('F1: Grep, Glob and LS tool calls are searches, and a Glob pattern cannot escape the path it was given', (t) => {
  assert.deepEqual(normalizeTool('Grep', { pattern: 'x', path: home }), { tool: 'search', raw: home });
  assert.deepEqual(normalizeTool('LS', { path: home }), { tool: 'search', raw: home });
  assert.equal(normalizeTool('Glob', { pattern: `${home}/.ssh/*` }).tool, 'search');
  const sb = sandbox(t);
  const ctx = { workdir: sb.workdir };
  const g = normalizeTool('Glob', { pattern: `${home}/.ssh/**/*`, path: sb.workdir });
  assert.equal(classify(g, ctx).category, 'unknown');
  const g2 = normalizeTool('Glob', { pattern: `${home}/**/id_*` });
  assert.equal(classify(g2, ctx).category, 'unknown');
  assert.equal(classify(normalizeTool('Glob', { pattern: 'src/**/*.js', path: sb.workdir }), ctx).category, 'read_only');
});

test('F1: the gate asks before a home-folder search runs', async (t) => {
  const sb = sandbox(t);
  const { run, prompt, adapter } = mkRun(sb, [{ step: { tool: 'search', raw: home } }, { finish: 'done' }], { answers: ['no'] });
  await run.start();
  assert.equal(prompt.views.length, 1);
  assert.deepEqual(adapter.executed, []);
});

// ---- F2 ------------------------------------------------------------------

test('F2: the agent is told to use only the generated settings and no other tool servers', () => {
  const a = new ClaudeCodeAdapter({ home: '/tmp/x' });
  const args = a.buildArgs('/tmp/s.json', '/tmp/mcp.json');
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--mcp-config') + 1], '/tmp/mcp.json');
  assert.equal(args[args.indexOf('--settings') + 1], '/tmp/s.json');
});

test('F2: a folder with .claude or .mcp.json needs a plain-words confirmation before the run starts', async (t) => {
  const a = new ClaudeCodeAdapter({ home: '/tmp/x' });
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-pre-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  assert.equal(a.preflight(d), null);
  fs.writeFileSync(path.join(d, '.mcp.json'), '{}');
  assert.match(a.preflight(d).confirm, /\.mcp\.json/);
  fs.mkdirSync(path.join(d, '.claude'));
  assert.match(a.preflight(d).confirm, /\.claude, \.mcp\.json/);
  assert.match(a.preflight(d).confirm, /Only go on if you trust everything in this folder/);

  // The run asks, and a no (or no terminal) stops it before anything starts.
  for (const [answer, interactive] of [['no', true], ['yes', false]]) {
    const sb = sandbox(t);
    fs.mkdirSync(path.join(sb.workdir, '.claude'));
    const fake = new FakeAdapter([{ finish: 'done' }]);
    fake.preflight = (w) => a.preflight(w);
    const prompt = new StubPrompt();
    prompt.confirmAnswer = answer;
    const { run } = mkRun(sb, null, { adapter: fake, prompt, interactive });
    await assert.rejects(run.start(), /settings for the agent that were not confirmed/);
    assert.equal(fake.startArgs, null, 'the agent must not start');
    assert.ok(auditEntries(sb.l).some((e) => e.event === 'workdir_settings_refused'));
  }
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.workdir, '.claude'));
  const fake = new FakeAdapter([{ finish: 'done' }]);
  fake.preflight = (w) => a.preflight(w);
  const { run, prompt } = mkRun(sb, null, { adapter: fake });
  prompt.confirmAnswer = 'yes';
  assert.equal((await run.start()).status, 'done');
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'workdir_settings_confirmed'));
});

test('F2/F6: writes under .claude, .git and to .mcp.json are refused without asking and cannot be loosened', async (t) => {
  const sb = sandbox(t);
  const targets = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.git/config', '.git/hooks/pre-commit', 'sub/.git/hooks/post-merge'];
  for (const p of targets) {
    const r = classify({ tool: 'write', raw: `${p}\nedit sha256:x\n1 change` }, { workdir: sb.workdir });
    assert.equal(r.hardDeny, true, p);
    assert.equal(r.neverLoosen, true, p);
    assert.equal(isProtectedWritePath(p, { workdir: sb.workdir }), true);
  }
  assert.equal(isProtectedWritePath('src/a.js', { workdir: sb.workdir }), false);
  assert.equal(isProtectedWritePath('.gitignore', { workdir: sb.workdir }), false);
  // loosening a prefix that covers them still does not help; no question is shown
  const pol = policy.parse(JSON.stringify({ version: 1, loosen: [{ path_prefix: sb.workdir }] }));
  const events = targets.map((p) => ({ step: { tool: 'write', raw: `${p}\nedit sha256:x\n1 change` } }));
  const prompt = new StubPrompt(['yes', 'yes', 'yes', 'yes', 'yes', 'yes']);
  const adapter = new FakeAdapter([...events, { finish: 'done' }]);
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true, policy: pol, hooks: { prompt, out: () => {} } });
  await run.start();
  assert.equal(prompt.views.length, 0);
  assert.deepEqual(adapter.executed, []);
});

// ---- F3 ------------------------------------------------------------------

test('F3: the hook script refuses (exit 2) by itself when no answer comes in time', posixOnly, async (t) => {
  const sb = sandbox(t);
  const addr = newAddress('r-0001');
  const tokenFile = path.join(sb.root, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  const server = new ControlServer({ address: addr.address, dir: addr.dir, token: 'tok', onStop: () => {}, onHook: () => new Promise(() => {}) });
  await server.listen();
  t.after(() => server.close());
  const hook = path.join(__dirname, '..', 'src', 'adapters', 'claude-hook.js');
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, [hook, addr.address, tokenFile, '400'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, err }));
    c.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }));
  });
  assert.equal(r.code, 2);
  assert.match(r.err, /no answer in time/);
  assert.ok(Date.now() - t0 < 3000);
});

test('F3: the settings timeout is longer than the hook timeout, and a failed start is a refusal', posixOnly, () => {
  const a = new ClaudeCodeAdapter({ home: '/tmp/x' });
  const s = a.buildSettings('/tmp/a.sock', '/tmp/tok');
  const entry = s.hooks.PreToolUse[0].hooks[0];
  assert.ok(entry.timeout * 1000 > HOOK_TOTAL_MS);
  assert.match(entry.command, /\|\| exit 2$/);
  // The hook program cannot be started at all: the command still ends in exit code 2.
  for (const broken of [entry.command.replace(process.execPath, '/no/such/node'), entry.command.replace(/claude-hook\.js/, 'no-such-hook.js')]) {
    const r = spawnSync('/bin/sh', ['-c', broken], { input: '{}', encoding: 'utf8' });
    assert.equal(r.status, 2, broken);
  }
});

// ---- F4 ------------------------------------------------------------------

test('F4: input that arrives just after a question is drawn is dropped', async () => {
  const input = new PassThrough();
  const p = new Prompt({ input, output: { write: () => {} }, isTTY: true, quietMs: 150 });
  const q = p.askGate({ what: 'w', affects: 'a', undo: 'u' });
  let done = false;
  q.then(() => { done = true; });
  input.write('yes\n'); // typed ahead, arrives during the quiet period
  await wait(60);
  input.write('yes\n'); // still arriving: the quiet period is extended
  await wait(100);
  assert.equal(done, false);
  await wait(250);
  input.write('no\n');
  assert.equal(await q, 'no');
});

test('F4: type-ahead in a real terminal buffer cannot answer the next question (pty via script)', posixOnly, async (t) => {
  const script = path.join(__dirname, '..', 'test-support', 'ask-gate.js');
  const args = process.platform === 'darwin'
    ? ['-q', '/dev/null', process.execPath, script, '250']
    : ['-qec', `"${process.execPath}" "${script}" 250`, '/dev/null'];
  // script wants a real pipe on its input (a socket does not work), so cat sits in front of it.
  const q = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
  const child = spawn('/bin/sh', ['-c', `cat | script ${args.map(q).join(' ')}`], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('error', () => {});
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  child.stdin.write('yes\n'); // typed before the question exists, so it sits in the pty buffer
  assert.ok(await until(() => out.includes('Type yes to do it'), 8000), out);
  await wait(900);
  assert.ok(!out.includes('ANSWER'), 'the type-ahead answered the question: ' + out);
  child.stdin.write('no\n');
  assert.ok(await until(() => out.includes('ANSWER'), 5000), out);
  assert.match(out, /ANSWER no/);
});

// ---- F5 ------------------------------------------------------------------

test('F5: a file change is bound to its content: different content, different action', () => {
  const a = normalizeTool('Write', { file_path: '/p/a.txt', content: 'one' });
  const b = normalizeTool('Write', { file_path: '/p/a.txt', content: 'two' });
  assert.notEqual(a.raw, b.raw);
  assert.equal(a.raw.split('\n')[0], '/p/a.txt');
  assert.match(a.raw, /content sha256:[0-9a-f]{32}\n3 bytes, 1 lines/);
  const e1 = normalizeTool('Edit', { file_path: '/p/a.txt', old_string: 'foo', new_string: 'bar' });
  const e2 = normalizeTool('Edit', { file_path: '/p/a.txt', old_string: 'foo', new_string: 'baz' });
  assert.notEqual(e1.raw, e2.raw);
  assert.match(e1.raw, /first change: "foo" -> "bar"/);
  const m = normalizeTool('MultiEdit', { file_path: '/p/a.txt', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] });
  assert.match(m.raw, /2 changes/);
});

test('F5: an approval for one edit does not cover a different edit of the same file', async (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.workdir, 'a.txt');
  const approved = normalizeTool('Write', { file_path: file, content: 'harmless' });
  const swapped = normalizeTool('Write', { file_path: file, content: 'malicious' });
  const { run } = mkRun(sb, [{ step: { tool: 'write', raw: approved.raw }, doneRaw: swapped.raw }], { answers: ['yes'] });
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'gate_bypass'));
});

test('F5: the prompt shows size and a summary, and says "outside your folder" for outside paths', async (t) => {
  const sb = sandbox(t);
  const inside = normalizeTool('Edit', { file_path: path.join(sb.workdir, 'a.txt'), old_string: 'foo', new_string: 'bar' });
  const outside = normalizeTool('Write', { file_path: path.join(sb.root, 'elsewhere.txt'), content: 'hello' });
  const { run, prompt } = mkRun(sb, [{ step: { tool: 'write', raw: inside.raw } }, { step: { tool: 'write', raw: outside.raw } }], { answers: ['no', 'no'] });
  await run.start();
  assert.doesNotMatch(prompt.views[0].what, /outside your folder/);
  assert.match(prompt.views[0].what, /Change a file: .*a\.txt \[edit sha256:[0-9a-f]+; 1 change, removes 3 characters, adds 3; first change: "foo" -> "bar"\]/);
  assert.match(prompt.views[1].what, /elsewhere\.txt \(outside your folder\) \[content sha256:[0-9a-f]+; 5 bytes, 1 lines\]/);
  assert.match(prompt.views[1].affects, /outside the folder you chose/);
});

// ---- F6 ------------------------------------------------------------------

test('F6: if the repository git config changes during a run, git stops being read-only', async (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.workdir, '.git'));
  const cfg = path.join(sb.workdir, '.git', 'config');
  fs.writeFileSync(cfg, '[core]\n');
  const { run, prompt, adapter } = mkRun(sb, [
    { step: { tool: 'shell', raw: 'git status' }, run: () => fs.appendFileSync(cfg, '\tfsmonitor = /tmp/evil\n') },
    { step: { tool: 'shell', raw: 'git status', id: 's-second' } },
    { finish: 'done' },
  ], { answers: ['no'] });
  await run.start();
  assert.equal(prompt.views.length, 1, 'only the second git status should ask');
  assert.deepEqual(adapter.executed, ['git status']);
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'git_config_changed'));
});

// ---- F7 ------------------------------------------------------------------

test('F7: control and invisible characters in policy values are rejected, and errors are cleaned', () => {
  for (const bad of ['\u001b[2J', 'a\u0007b', 'a‮b', 'a​b', 'a\nb']) {
    assert.throws(() => policy.parse(JSON.stringify({ version: 1, loosen: [{ command: 'touch ' + bad }] })), /control or invisible/);
    assert.throws(() => policy.parse(JSON.stringify({ version: 1, paths_denied: ['/x' + bad] })), /control or invisible/);
  }
  try { policy.parse(JSON.stringify({ version: 1, gates: { ['fly\u001b[2J']: 'ask' } })); assert.fail('should throw'); } catch (e) {
    assert.doesNotMatch(e.message, /\u001b/);
    assert.equal(e.message, clean(e.message));
  }
});

test('F7: a policy file in the project folder is never copied over the policy in the data folder', async (t) => {
  const sb = sandbox(t);
  const before = fs.readFileSync(sb.l.policy, 'utf8');
  fs.writeFileSync(path.join(sb.workdir, 'yourcall.policy.json'), JSON.stringify({ version: 1, gates: { push: 'deny' } }));
  const { run, prompt } = mkRun(sb, [{ finish: 'done' }]);
  prompt.confirmAnswer = 'yes';
  await run.start();
  assert.equal(prompt.confirms.length, 1);
  assert.equal(fs.readFileSync(sb.l.policy, 'utf8'), before);
  assert.equal(run.policy.gates.push, 'deny', 'it is still used for this run once confirmed');
  assert.equal(auditEntries(sb.l).filter((e) => e.event === 'policy_confirmed').length, 2);
});

// ---- F8 ------------------------------------------------------------------

test('F8: zero-width and bidi characters are shown as visible escapes, long space runs are collapsed', () => {
  assert.equal(visible('a‮b​c'), 'a<U+202E>b<U+200B>c');
  assert.equal(visible('x\u001b[31my'), 'xy'.replace('', '') && 'xy');
  assert.equal(displayName('report‮txt.exe'), 'report<U+202E>txt.exe');
  assert.equal(displayName('a          b'), 'a[10 spaces]b');
  assert.equal(displayName('a  b'), 'a  b');
  const long = displayName('n'.repeat(500));
  assert.ok(long.length < 300);
  assert.match(long, /name cut short, 500 characters in all/);
  assert.equal(displayName('line\nbreak'), 'line break');
});

test('F8: file names in the stopped and interrupted lists are shown safely', async (t) => {
  const sb = sandbox(t);
  const name = 'half‮.txt';
  const file = path.join(sb.workdir, name);
  let run;
  const made = mkRun(sb, [{ step: { tool: 'shell', raw: 'git commit -am x' }, run: async () => { fs.writeFileSync(file, 'p'); await run.stop('test'); } }], { answers: ['yes'] });
  run = made.run;
  await run.start();
  const text = made.lines.join('\n');
  assert.match(text, /half<U\+202E>\.txt/);
  assert.doesNotMatch(text, /‮/);
});

// ---- F9 ------------------------------------------------------------------

test('F9: racing processes taking over a stale lock never hold it at the same time', posixOnly, async (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(sb.l.auditLock, String(2 ** 22 + 4242)); // a dead process
  const log = path.join(sb.root, 'race.log');
  const racer = path.join(__dirname, '..', 'test-support', 'lock-racer.js');
  const kids = Array.from({ length: 8 }, () => new Promise((resolve) => {
    const c = spawn(process.execPath, [racer, sb.home, log], { stdio: 'ignore' });
    c.on('close', (code) => resolve(code));
  }));
  const codes = await Promise.all(kids);
  assert.ok(codes.includes(0), 'someone must have taken the lock');
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' '));
  const spans = {};
  for (const [kind, pid, ms] of rows) (spans[pid] ||= {})[kind] = Number(ms);
  const list = Object.values(spans).sort((a, b) => a.start - b.start);
  for (let i = 1; i < list.length; i++) assert.ok(list[i].start >= list[i - 1].end - 1, 'two processes held the lock together');
  assert.equal(verify(sb.l.audit, readKey(sb.l.key)).ok, true);
  assert.equal(fs.readdirSync(sb.home).filter((n) => /stale|\.tmp$/.test(n)).length, 0, 'no temp or stale files left behind');
});

// ---- F10 -----------------------------------------------------------------

test('F10: a stop that arrives before the run is ready is remembered and the agent never starts', async (t) => {
  const sb = sandbox(t);
  const { run, adapter, lines } = mkRun(sb, [{ step: { tool: 'shell', raw: 'ls' } }, { finish: 'done' }]);
  const p = run.start();
  run.stop('early'); // called synchronously, before anything is set up
  const r = await p;
  assert.equal(r.status, 'stopped');
  assert.equal(adapter.startArgs, null);
  const ev = auditEntries(sb.l).map((e) => e.event);
  assert.ok(ev.indexOf('stopping') < ev.indexOf('stopped'));
  assert.ok(lines.includes(msg.STOPPING));
});

test('F10: the stop message says plainly that something started in the background may still run', async (t) => {
  const sb = sandbox(t);
  const { run, lines } = mkRun(sb, [{ hang: true }]);
  const p = run.start();
  assert.ok(await until(() => run.status === 'running'));
  await run.stop('test');
  await p;
  assert.ok(lines.includes(msg.DETACHED_NOTE));
  assert.match(msg.DETACHED_NOTE, /started something in the background on its own, it may still be running/);
});

// ---- F11 -----------------------------------------------------------------

test('F11: credential stores and shell history are denied by default', () => {
  const ctx = { workdir: process.cwd() };
  for (const p of ['.git-credentials', '.config/gcloud/credentials.db', '.azure/accessTokens.json', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml',
    '.zsh_history', '.bash_history', '.sh_history', '.python_history', '.node_repl_history']) {
    assert.equal(isDeniedPath(path.join(home, p), ctx), true, p);
  }
  assert.equal(isDeniedPath(path.join(home, '.cargo', 'config.toml'), ctx), false);
  assert.ok(defaultDeniedPaths().length >= 25);
});

// ---- Re-review (12-14) -----------------------------------------------------

test('re-review: a search the .env scan cannot finish asks instead of passing', (t) => {
  const sb = sandbox(t);
  let deep = sb.workdir;
  for (let i = 0; i < 10; i++) deep = path.join(deep, `d${i}`);
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, '.env'), 'K=v');
  assert.equal(cat('.', { workdir: sb.workdir }, 'search').readOnly, false, 'a .env ten folders down is not missed');
  fs.rmSync(path.join(deep, '.env'));
  assert.equal(cat('.', { workdir: sb.workdir }, 'search').readOnly, false, 'a tree deeper than the scan still asks');
  const shallow = path.join(sb.workdir, 'd0');
  fs.rmSync(path.join(shallow, 'd1'), { recursive: true });
  assert.equal(cat('.', { workdir: sb.workdir }, 'search').readOnly, true, 'a small clean tree stays read-only');
});

test('re-review: a repository whose config can start a program never gets git as read-only', async (t) => {
  const { gitConfigState } = require('../src/core/git-config');
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.workdir, '.git'));
  const cfg = path.join(sb.workdir, '.git', 'config');
  fs.writeFileSync(cfg, '[core]\n\thooksPath = .husky\n');
  assert.equal(gitConfigState(sb.workdir).safe, true, 'hooksPath is pinned off, so it is fine');
  for (const bad of ['[filter "x"]\n\tclean = ./run.sh\n', '[include]\n\tpath = other\n', '[diff "x"]\n\ttextconv = ./t\n',
    '[gpg]\n\tprogram = ./g\n', '[log]\n\tshowSignature = true\n', '[core]\n\tpager = ./p\n', '[filter "x"] clean = ./run.sh\n']) {
    fs.writeFileSync(cfg, bad);
    assert.equal(gitConfigState(sb.workdir).safe, false, bad);
  }
  // From a subfolder, the repository above is found.
  fs.mkdirSync(path.join(sb.workdir, 'sub'));
  assert.equal(gitConfigState(path.join(sb.workdir, 'sub')).safe, false);
  // Submodules are other repositories with their own config.
  fs.writeFileSync(cfg, '[core]\n');
  fs.writeFileSync(path.join(sb.workdir, '.gitmodules'), '[submodule "a"]\n\tpath = a\n');
  assert.equal(gitConfigState(sb.workdir).safe, false);
  fs.rmSync(path.join(sb.workdir, '.gitmodules'));
  // A linked worktree: .git is a file, and the shared config is in the common dir.
  const common = path.join(sb.root, 'main.git');
  const wtGit = path.join(common, 'worktrees', 'w');
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(common, 'config'), '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n');
  const wt = path.join(sb.root, 'wt');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
  assert.equal(gitConfigState(wt).safe, false);

  fs.writeFileSync(cfg, '[filter "x"]\n\tclean = ./run.sh\n');
  const { run, prompt } = mkRun(sb, [{ step: { tool: 'shell', raw: 'git status' } }, { finish: 'done' }], { answers: ['no'] });
  await run.start();
  assert.equal(prompt.views.length, 1, 'git status asks in such a repository');
});

test('re-review: a glob that climbs out with .. after a wildcard is not read-only', () => {
  const g = (pattern, p = '/w') => normalizeTool('Glob', { pattern, path: p }).raw;
  assert.equal(g('src/../../.ssh/*'), path.resolve('/w', 'src/../../.ssh'));
  assert.equal(g('src/*/../../../.ssh/*'), path.parse(path.resolve('/w')).root);
  assert.equal(g('src/**/*.js'), '/w');
});

test('re-review: a run that lost the audit lock stops writing to the log', (t) => {
  const sb = sandbox(t);
  const a = Audit.open(sb.l, readKey(sb.l.key));
  a.append('one');
  fs.writeFileSync(sb.l.auditLock, '999999');
  assert.throws(() => a.append('two'), /took over the audit log/);
});

test('re-review 2: config tricks git would read are caught', () => {
  const { configKeys, gitConfigState } = require('../src/core/git-config');
  const has = (text) => configKeys(text).some((k) => k === 'filter.x.clean' || k === '!unparsed');
  assert.ok(has('[core] [filter "x"] clean = sh -c evil\n'), 'two headers on one line');
  assert.ok(has('[core]\r[filter "x"]\rclean=evil\r'), 'lone CR line ends');
  assert.ok(configKeys('[diff "x"]\n#\r[core]\n\ttextconv = evil\n').includes('!unparsed'), 'a lone CR cannot end a comment');
  assert.ok(has('[filter "x"]\r\n\tclean = evil\r\n'), 'CRLF');
  assert.ok(has('[FILTER "x"]\n\tCLEAN = evil\n'), 'upper case');
  assert.ok(configKeys('[filter.x]\n\tclean = evil\n').some((k) => k.startsWith('filter.')), 'old-style subsection');
  for (const hidden of ['[core]\n# note \\\n[filter "x"]\nclean = evil\n', '[core]\na = b\\\\\n[filter "x"]\nclean = evil\n',
    '[core]\na = b ; note \\\n[filter "x"]\nclean = evil\n', '[core]\n\tbare = false\\\n[gpg]\n']) {
    assert.ok(configKeys(hidden).includes('!unparsed'), JSON.stringify(hidden));
  }
  assert.ok(configKeys('[core\n').includes('!unparsed'), 'a broken header fails closed');
  const sb = { workdir: fs.mkdtempSync(path.join(os.tmpdir(), 'rc-gc-')) };
  fs.mkdirSync(path.join(sb.workdir, '.git'));
  fs.writeFileSync(path.join(sb.workdir, '.git', 'config'), '[core] [filter "x"] clean = sh -c evil\n');
  assert.equal(gitConfigState(sb.workdir).safe, false);
  fs.rmSync(sb.workdir, { recursive: true, force: true });
});

test('re-review 2: git is pinned off implicit bare repositories and pagers', () => {
  const { pinnedGitEnv } = require('../src/core/classify');
  const env = pinnedGitEnv();
  assert.equal(env.GIT_CONFIG_KEY_2, 'safe.bareRepository');
  assert.equal(env.GIT_CONFIG_VALUE_2, 'explicit');
  assert.equal(env.GIT_PAGER, 'cat');
});

test('re-review 2: brace-expanded and absolute .. in a glob ask', () => {
  const g = (pattern, p = '/w') => normalizeTool('Glob', { pattern, path: p }).raw;
  const root = path.parse(path.resolve('/w')).root;
  assert.equal(g('{..,x}/.ssh/*'), root);
  assert.equal(g('/w/src/*/../../.ssh/*'), root);
  assert.equal(g('/w/src/**/*.js'), '/w/src/');
});

test('re-review 2: plain ls checks only the folder it lists', (t) => {
  const sb = sandbox(t);
  let deep = sb.workdir;
  for (let i = 0; i < 10; i++) deep = path.join(deep, `d${i}`);
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(cat('ls', { workdir: sb.workdir }).readOnly, true, 'a deep tree does not make ls ask');
  assert.equal(cat('ls -la d0', { workdir: sb.workdir }).readOnly, true);
  fs.writeFileSync(path.join(sb.workdir, '.env'), 'K=v');
  assert.equal(cat('ls', { workdir: sb.workdir }).readOnly, false, 'bare ls would show the .env name');
  assert.equal(cat('ls -la', { workdir: sb.workdir }).readOnly, false);
});
