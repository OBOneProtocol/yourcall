'use strict';

// A yes covers the file as the person saw it. These tests change the target
// while the question waits and check that the step is refused, and that only
// a real change of content counts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Gate } = require('../src/core/gate');
const policy = require('../src/core/policy');
const { createMasker } = require('../src/core/mask');

function setup(t, { during, answer = 'yes', initial = 'fruit: apple\nowner: alice\n' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gate-target-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes.txt');
  if (initial !== null) fs.writeFileSync(file, initial);
  const events = [];
  const fed = [];
  const g = new Gate({
    policy: policy.defaultPolicy(), where: { workdir: dir },
    log: (e) => events.push(e), feed: (who, what, result) => fed.push({ who, what, result }),
    ask: async () => { if (during) during(file); return answer; }, askChoice: async () => 'stop',
    masker: createMasker([]), interactive: true, stopSignal: new Promise(() => {}), task: 't',
  });
  return { g, file, events, fed };
}

const writeStep = (id = 's1') => ({ stepId: id, tool: 'write', raw: 'notes.txt\nedit sha256:x\n1 change' });

test('a yes on an unchanged file releases the step', async (t) => {
  const { g, events } = setup(t);
  const r = await g.handle(writeStep());
  assert.equal(r.decision, 'approved');
  assert.ok(!events.includes('gate_target_changed'));
  assert.equal(g.inFlight().length, 1);
});

test('a yes is refused when the file changed while the question waited', async (t) => {
  const { g, events, fed } = setup(t, { during: (f) => fs.writeFileSync(f, 'fruit: apple\nowner: mallory\n') });
  const r = await g.handle(writeStep());
  assert.equal(r.decision, 'denied');
  assert.equal(r.by, 'target-changed');
  assert.ok(events.includes('gate_target_changed'));
  assert.equal(g.inFlight().length, 0, 'nothing is released');
  assert.ok(fed.some((x) => /changed while you were deciding/.test(x.what) && x.result === 'declined'), JSON.stringify(fed));
});

test('the check reads the content, not the size or the time stamp', async (t) => {
  const { g } = setup(t, {
    during: (f) => {
      const st = fs.statSync(f);
      fs.writeFileSync(f, 'fruit: apple\nowner: alicx\n'); // same length
      fs.utimesSync(f, st.atime, st.mtime);                 // same time stamp
    },
  });
  assert.equal((await g.handle(writeStep())).decision, 'denied');
});

test('a file that appears while the question waits counts as a change', async (t) => {
  const { g } = setup(t, { initial: null, during: (f) => fs.writeFileSync(f, 'surprise\n') });
  assert.equal((await g.handle(writeStep())).decision, 'denied');
});

test('a file deleted while the question waits counts as a change', async (t) => {
  const { g } = setup(t, { during: (f) => fs.rmSync(f) });
  assert.equal((await g.handle(writeStep())).decision, 'denied');
});

test('a file put back exactly as it was is not a change', async (t) => {
  const { g } = setup(t, {
    during: (f) => {
      const before = fs.readFileSync(f);
      fs.writeFileSync(f, 'something else\n');
      fs.writeFileSync(f, before);
    },
  });
  assert.equal((await g.handle(writeStep())).decision, 'approved');
});

test('a no is still a plain no, and a change does not count as a decline', async (t) => {
  const { g } = setup(t, { answer: 'no', during: (f) => fs.writeFileSync(f, 'x\n') });
  const r = await g.handle(writeStep());
  assert.equal(r.decision, 'denied');
  assert.equal(r.by, 'local-user');
  const changed = setup(t, { during: (f) => fs.writeFileSync(f, 'x\n') });
  for (const id of ['a', 'b', 'c', 'd']) await changed.g.handle(writeStep(id));
  assert.equal(changed.g.declines, 0, 'a refused stale yes is not the person saying no');
});

test('steps with no single file are not affected', async (t) => {
  const { g } = setup(t, { during: (f) => fs.writeFileSync(f, 'x\n') });
  assert.equal((await g.handle({ stepId: 'sh', tool: 'shell', raw: 'touch other.txt' })).decision, 'approved');
});

test('in a run, the agent is told to read the file again, not that the person said no', async (t) => {
  const { Run } = require('../src/core/run');
  const { FakeAdapter } = require('../src/adapters/fake');
  const { sandbox, StubPrompt } = require('../test-support/env');
  const sb = sandbox(t);
  const file = path.join(sb.workdir, 'notes.txt');
  fs.writeFileSync(file, 'fruit: apple\n');
  const prompt = new StubPrompt(['yes']);
  const askGate = prompt.askGate.bind(prompt);
  prompt.askGate = (view) => { fs.writeFileSync(file, 'fruit: apple\nowner: mallory\n'); return askGate(view); };
  const adapter = new FakeAdapter([{ step: { tool: 'write', raw: 'notes.txt\nedit sha256:x\n1 change' }, expect_release: 'denied' }, { finish: 'done' }]);
  const run = new Run({ home: sb.home, adapter, task: 't', workdir: sb.workdir, env: sb.env, interactive: true,
    stopGraceMs: 500, hooks: { prompt, out: () => {} } });
  await run.start();
  const denied = adapter.releases.find((r) => r[1] === 'denied');
  assert.ok(denied, JSON.stringify(adapter.releases));
  assert.match(String(denied[2]), /read it again/);
  assert.doesNotMatch(String(denied[2]), /a person declined/);
});
