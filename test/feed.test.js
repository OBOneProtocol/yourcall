'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Feed } = require('../src/core/feed');
const { createMasker } = require('../src/core/mask');
const { sandbox } = require('../test-support/env');

test('feed lines are numbered, plain past tense, and stripped of control characters and secrets', (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.root, 'feed.jsonl');
  const feed = new Feed(file, createMasker(['hunter2-secret']));
  feed.append('agent', 'Read src/app.js \u001b[31mred\u001b[0m', 'ok', { bytes: 2210 });
  feed.append('person', 'You said no', 'declined');
  feed.append('agent', 'Ran echo hunter2-secret\u0007', 'ok', { out: 'hunter2-secret\u001b[2J' });
  const all = Feed.readAll(file);
  assert.deepEqual(all.map((e) => e.n), [1, 2, 3]);
  assert.equal(all[0].what, 'Read src/app.js red');
  assert.equal(all[2].what, 'Ran echo [masked]');
  assert.equal(all[2].detail.out, '[masked]');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /hunter2|\\u001b/);
  assert.match(Feed.formatLine(all[1]), /^ {2}2 {2}\d\d:\d\d:\d\d {2}You: You said no \(declined\)$/);
  assert.match(Feed.formatDetail(all[0]), /"bytes": 2210/);
});

test('a cut-off last line in the feed is skipped, and numbering continues', (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.root, 'feed.jsonl');
  const f1 = new Feed(file, createMasker([]));
  f1.append('runner', 'Started the run', 'ok');
  fs.appendFileSync(file, '{"n":2,"t":"x","who":"ag');
  assert.equal(Feed.readAll(file).length, 1);
  const f2 = new Feed(file, createMasker([]));
  assert.equal(f2.append('runner', 'More', 'ok').n, 2);
});
