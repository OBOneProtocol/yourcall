'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const policy = require('../src/core/policy');
const { Run } = require('../src/core/run');
const { FakeAdapter } = require('../src/adapters/fake');
const { Gate } = require('../src/core/gate');
const { createMasker } = require('../src/core/mask');
const { sandbox, StubPrompt, auditEntries } = require('../test-support/env');

test('the default policy gates every category', () => {
  const p = policy.defaultPolicy();
  assert.equal(Object.keys(p.gates).length, 9);
  assert.ok(Object.values(p.gates).every((v) => v === 'ask'));
});

test('invalid values, allow, bad JSON and unknown settings are load errors', () => {
  assert.throws(() => policy.parse('{"version":1,"gates":{"push":"allow"}}'), /"ask" or "deny"/);
  assert.throws(() => policy.parse('{"version":1,"gates":{"push":"yes"}}'), policy.PolicyError);
  assert.throws(() => policy.parse('{"version":1,"gates":{"fly":"ask"}}'), /unknown category/);
  assert.throws(() => policy.parse('not json'), /not valid JSON/);
  assert.throws(() => policy.parse('{"version":2}'), /version/);
  assert.throws(() => policy.parse('{"version":1,"extra":1}'), /unknown setting/);
});

test('a missing file means the built-in default', () => {
  assert.deepEqual(policy.loadFile('/nonexistent/yourcall.policy.json'), policy.defaultPolicy());
});

test('loosen entries are exact; wildcards and never-loosen categories are refused', () => {
  const mk = (l) => JSON.stringify({ version: 1, loosen: l });
  assert.throws(() => policy.parse(mk([{ command: 'ls *' }])), /exact/);
  assert.throws(() => policy.parse(mk([{ path_prefix: '/tmp/*' }])), /exact/);
  assert.throws(() => policy.parse(mk([{ path_prefix: 'relative/dir' }])), /full path/);
  assert.throws(() => policy.parse(mk([{ command: 'git push origin main' }])), /cannot be loosened/);
  assert.throws(() => policy.parse(mk([{ command: 'npm install x' }])), /install/);
  assert.throws(() => policy.parse(mk([{ command: 'a', path_prefix: '/b' }])), /exactly one/);
  assert.throws(() => policy.parse(mk(['git status'])), /exactly one/);
  const ok = policy.parse(mk([{ command: 'touch notes.txt' }, { path_prefix: '/tmp/work' }]));
  assert.equal(ok.loosen.length, 2);
});

test('the hash ignores spacing and key order, and changes with content', () => {
  const a = policy.parse('{"version":1,"gates":{"push":"deny","post":"ask"}}');
  const b = policy.parse('{ "gates": {"post":"ask","push":"deny"}, "version": 1 }');
  assert.equal(policy.hashPolicy(a), policy.hashPolicy(b));
  const c = policy.parse('{"version":1,"gates":{"push":"ask"}}');
  assert.notEqual(policy.hashPolicy(a), policy.hashPolicy(c));
});

test('a deny gate blocks without asking', async (t) => {
  const gates = { ...policy.defaultPolicy().gates, push: 'deny' };
  const p = { ...policy.defaultPolicy(), gates };
  const events = [];
  const g = new Gate({
    policy: p, where: { workdir: process.cwd() }, log: (e) => events.push(e), feed: () => {},
    ask: async () => { throw new Error('should not ask'); }, askChoice: async () => 'stop',
    masker: createMasker([]), interactive: true, stopSignal: new Promise(() => {}), task: 't',
  });
  const r = await g.handle({ stepId: 's1', tool: 'shell', raw: 'git push' });
  assert.equal(r.decision, 'denied');
  assert.deepEqual(events, ['gate_policy_denied']);
});

test('a loosened exact command skips the question and is logged; never-loosen steps still ask', async () => {
  const p = policy.parse(JSON.stringify({ version: 1, loosen: [{ command: 'touch notes.txt' }] }));
  const events = [];
  let asked = 0;
  const g = new Gate({
    policy: p, where: { workdir: process.cwd() }, log: (e) => events.push(e), feed: () => {},
    ask: async () => { asked++; return 'no'; }, askChoice: async () => 'stop',
    masker: createMasker([]), interactive: true, stopSignal: new Promise(() => {}), task: 't',
  });
  assert.equal((await g.handle({ stepId: 'a', tool: 'shell', raw: 'touch notes.txt' })).decision, 'approved');
  assert.equal((await g.handle({ stepId: 'b', tool: 'shell', raw: 'touch notes.txt2' })).decision, 'denied');
  assert.equal(asked, 1);
  assert.ok(events.includes('gate_loosened'));
});

async function runWithPolicyFile(sb, text, answer) {
  fs.writeFileSync(path.join(sb.workdir, 'yourcall.policy.json'), text);
  const prompt = new StubPrompt();
  prompt.confirmAnswer = answer;
  const run = new Run({
    home: sb.home, adapter: new FakeAdapter([{ finish: 'done' }]), task: 't', workdir: sb.workdir, env: sb.env,
    interactive: true, hooks: { prompt, out: () => {} },
  });
  let err = null;
  try { await run.start(); } catch (e) { err = e; }
  return { prompt, err, run };
}

test('a policy hash change is shown as a diff and needs a typed yes', async (t) => {
  const sb = sandbox(t);
  const text = JSON.stringify({ version: 1, gates: { push: 'deny' }, loosen: [{ command: 'touch a.txt' }] });
  const { prompt, err } = await runWithPolicyFile(sb, text, 'yes');
  assert.equal(err, null);
  assert.equal(prompt.confirms.length, 1);
  assert.match(prompt.confirms[0], /gate "push": ask -> deny/);
  assert.match(prompt.confirms[0], /loosened \(asks less\): command "touch a.txt"/);
  const confirmed = auditEntries(sb.l).filter((e) => e.event === 'policy_confirmed');
  assert.equal(confirmed.length, 2); // setup, then this change
  assert.equal(confirmed[1].policy_hash, policy.hashPolicy(policy.parse(text)));
  // The same file next time: nothing to confirm.
  const again = await runWithPolicyFile(sb, text, 'no');
  assert.equal(again.err, null);
  assert.equal(again.prompt.confirms.length, 0);
});

test('declining the changed policy stops the run before it starts', async (t) => {
  const sb = sandbox(t);
  const { err, run } = await runWithPolicyFile(sb, JSON.stringify({ version: 1, gates: { delete: 'deny' } }), 'no');
  assert.match(err.message, /was not confirmed/);
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'policy_rejected'));
  assert.equal(run.runId, undefined);
});

test('a policy file in the workdir is input only: the active copy lives in the data folder', async (t) => {
  const sb = sandbox(t);
  await runWithPolicyFile(sb, JSON.stringify({ version: 1, gates: { push: 'deny' } }), 'yes');
  assert.equal(policy.loadFile(sb.l.policy).gates.push, 'ask'); // never copied from the project folder
});

test('an invalid policy file stops the run with a plain message', async (t) => {
  const sb = sandbox(t);
  const { err } = await runWithPolicyFile(sb, '{"version":1,"gates":{"push":"allow"}}', 'yes');
  assert.match(err.message, /There is no way to switch a gate off/);
});

test('a policy file changed mid-run is ignored and logged', async (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.workdir, 'yourcall.policy.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1 }));
  const adapter = new FakeAdapter([
    { step: { tool: 'shell', raw: 'cat a.txt' }, run: () => fs.writeFileSync(file, JSON.stringify({ version: 1, gates: { push: 'deny' } })) },
    { step: { tool: 'shell', raw: 'cat b.txt' } },
    { finish: 'done' },
  ]);
  const prompt = new StubPrompt();
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true, hooks: { prompt, out: () => {} } });
  await run.start();
  assert.ok(auditEntries(sb.l).some((e) => e.event === 'policy_change_ignored'));
  assert.equal(run.policy.gates.push, 'ask');
});
