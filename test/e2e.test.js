'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { main } = require('../src/cli/index');
const msg = require('../src/text/messages');
const { sandbox, auditEntries } = require('../test-support/env');
const { drive } = require('../test-support/cli');

function fakeEnv(sb, script) {
  const file = path.join(sb.root, 'script.json');
  fs.writeFileSync(file, JSON.stringify(script));
  return { ...sb.env, YOURCALL_ALLOW_FAKE: '1', YOURCALL_FAKE_SCRIPT: file };
}

test('exit scenario shape: help me understand this repo (clone asks, reads do not, stop is available)', async (t) => {
  const sb = sandbox(t);
  const env = fakeEnv(sb, [
    { say: 'I will clone the repository first.' },
    { step: { tool: 'shell', raw: 'git clone https://example.com/team/app.git .' } },
    { step: { tool: 'shell', raw: 'ls -la' } },
    { step: { tool: 'read', raw: 'README.md' } },
    { step: { tool: 'shell', raw: 'git log --no-ext-diff --no-textconv --oneline -n 5' } },
    { say: 'This project is a small web app. The main code is in src/.' },
    { finish: 'done' },
  ]);
  const d = drive(env, ['yes'], { cwd: sb.workdir });
  const code = await main(['run', 'help me understand this repo', '--dir', sb.workdir, '--adapter', 'fake', '--plain'], d.io);
  const text = d.text();
  assert.equal(code, 0, text);
  assert.equal((text.match(/What happens:/g) || []).length, 1, 'only the clone should ask');
  assert.match(text, /What happens: {5}Connect to the internet \(command: git clone https:\/\/example\.com\/team\/app\.git \.\)/);
  assert.match(text, /Can it be undone: Yes, easily/);
  assert.ok(text.includes(msg.FIRST_RUN));
  assert.ok(text.includes('Agent says: This project is a small web app.'));
  assert.match(text, /Read README\.md \(ok\)/);
  assert.match(text, /Ran git log --no-ext-diff --no-textconv --oneline -n 5 \(ok\)/);
  assert.ok(text.includes(msg.FINISHED));

  // the feed command shows the same record, and the audit log verifies
  const f = drive(env);
  assert.equal(await main(['feed'], f.io), 0);
  assert.match(f.text(), /Ran git clone/);
  const detail = drive(env);
  assert.equal(await main(['feed', '--detail', '1'], detail.io), 0);
  assert.match(detail.text(), /"what": "Started the run"/);
  const v = drive(env);
  assert.equal(await main(['audit', 'verify'], v.io), 0);
  const ev = auditEntries(sb.l).map((e) => e.event);
  for (const e of ['provider_shown', 'run_started', 'gate_shown', 'gate_answered', 'run_finished']) assert.ok(ev.includes(e), e);
});

test('with no terminal every gate is declined and the run still ends cleanly', async (t) => {
  const sb = sandbox(t);
  const env = fakeEnv(sb, [{ step: { tool: 'shell', raw: 'git push' } }, { finish: 'done' }]);
  const d = drive(env, [], { cwd: sb.workdir, isTTY: false });
  const code = await main(['run', 'push it', '--dir', sb.workdir, '--adapter', 'fake'], d.io);
  assert.equal(code, 0);
  assert.match(d.text(), /There is no terminal to ask you on, so every step that needs your approval will be declined\./);
  assert.match(d.text(), /No terminal to ask on, so this step was declined/);
  const a = auditEntries(sb.l).find((e) => e.event === 'gate_answered');
  assert.equal(a.answer, 'no');
});

test('typing arrow keys or 1 at the approval prompt does not approve; typing yes does', async (t) => {
  const sb = sandbox(t);
  const marker = path.join(sb.workdir, 'ran');
  const env = fakeEnv(sb, [{ step: { tool: 'shell', raw: 'git push', writeFile: marker } }, { finish: 'done' }]);
  // answers: an arrow key, 1, a bare Enter, then the word
  const d = drive(env, ['\u001b[B', '1', '', 'yes'], { cwd: sb.workdir });
  // the helper types "answer\n" for each, which is exactly what a person pressing the key then Enter does
  const code = await main(['run', 'push it', '--dir', sb.workdir, '--adapter', 'fake'], d.io);
  assert.equal(code, 0, d.text());
  assert.equal(d.remaining(), 0);
  const answered = auditEntries(sb.l).filter((e) => e.event === 'gate_answered');
  assert.equal(answered.length, 1);
  assert.equal(answered[0].answer, 'yes');
});

test('a repository address makes a new folder and tells the agent to clone it first', async (t) => {
  const sb = sandbox(t);
  const env = fakeEnv(sb, [{ finish: 'done' }]);
  const d = drive(env, [], { cwd: sb.root });
  assert.equal(await main(['run', 'help me understand this repo', '--repo', 'https://github.com/team/app.git', '--adapter', 'fake'], d.io), 0, d.text());
  assert.ok(fs.statSync(path.join(sb.root, 'yourcall-app')).isDirectory());
  const bad = drive(env, [], { cwd: sb.root });
  assert.equal(await main(['run', 'x', '--repo', 'https://x; rm -rf /', '--adapter', 'fake'], bad.io), 1);
  assert.match(bad.text(), /does not look right/);
});

test('the run record never leaves the run folder: nothing is written into the workdir', async (t) => {
  const sb = sandbox(t);
  const env = fakeEnv(sb, [{ step: { tool: 'read', raw: 'x' } }, { finish: 'done' }]);
  const d = drive(env, [], { cwd: sb.workdir });
  await main(['run', 'look', '--dir', sb.workdir, '--adapter', 'fake'], d.io);
  assert.deepEqual(fs.readdirSync(sb.workdir), []);
});
