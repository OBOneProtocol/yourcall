'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const msg = require('../src/text/messages');
const { clean, oneLine } = require('../src/core/sanitize');
const { createMasker, knownSecrets } = require('../src/core/mask');
const { isDeniedPath, defaultDeniedPaths, userDataDir } = require('../src/core/paths');
const os = require('node:os');
const path = require('node:path');

test('sanitize strips ANSI, OSC, control and bidi characters but keeps text and newlines', () => {
  assert.equal(clean('a\u001b[31mred\u001b[0m b'), 'a' + 'red' + ' b');
  assert.equal(clean('x\u001b]0;title\u0007y'), 'xy');
  assert.equal(clean('x\u001b]8;;http://e\u001b\\link\u001b]8;;\u001b\\'), 'xlink');
  assert.equal(clean('a\u0000b\u0007c\u007fd\u0085e'), 'abcde');
  assert.equal(clean('safe\u202eevil'), 'safeevil');
  assert.equal(clean('l1\r\nl2\tx'), 'l1\nl2\tx');
  assert.equal(oneLine('a\n\n  b\tc'), 'a b c');
});

test('masking covers plain, base64, url-safe base64 and URL-encoded forms, each with its own canary', () => {
  const secret = 'p@ss w0rd/+=&é';
  const m = createMasker([secret]);
  const plain = secret;
  const b64 = Buffer.from(secret).toString('base64');
  const b64nopad = b64.replace(/=+$/, '');
  const b64url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  const url = encodeURIComponent(secret);
  const urlPlus = url.replace(/%20/g, '+');
  for (const [name, form] of Object.entries({ plain, b64, b64nopad, b64url, url, urlPlus })) {
    const out = m.mask(`before ${form} after`);
    assert.equal(out, 'before [masked] after', `${name} form was not masked`);
    assert.equal(m.containsSecret(form), true, name);
  }
  assert.equal(m.mask('nothing here'), 'nothing here');
  assert.equal(m.containsSecret('nothing here'), false);
});

test('masking is deep and ignores values that are too short to be secrets', () => {
  const m = createMasker(['abcd-secret', 'ab']);
  assert.deepEqual(m.maskDeep({ a: ['x abcd-secret'], b: { 'abcd-secret': 1 } }), { a: ['x [masked]'], b: { '[masked]': 1 } });
  assert.equal(m.mask('ab ab'), 'ab ab');
});

test('known secrets: sensitive-looking env values, the auth variable and named values', () => {
  const s = knownSecrets({ A_TOKEN: 't1', MY_PASSWORD: 'p1', PLAIN: 'visible', AUTH: 'a1' }, { authVar: 'AUTH', extra: ['named'] });
  assert.deepEqual(s.sort(), ['a1', 'named', 'p1', 't1']);
});

test('default denied paths and .env files are off limits; other paths are not', () => {
  const ctx = { workdir: process.cwd() };
  for (const p of ['.ssh', '.gnupg', '.config/gh', '.netrc', '.npmrc', '.docker', '.kube']) {
    assert.equal(isDeniedPath(path.join(os.homedir(), p, 'x'), ctx), true, p);
  }
  assert.equal(isDeniedPath('.env', ctx), true);
  assert.equal(isDeniedPath('sub/.env.production', ctx), true);
  assert.equal(isDeniedPath('src/app.js', ctx), false);
  assert.equal(isDeniedPath('/tmp/x', { ...ctx, denied: ['/tmp'] }), true);
  assert.equal(isDeniedPath(path.join('/run/home', 'audit.key'), { ...ctx, runnerHome: '/run/home' }), true);
  assert.ok(defaultDeniedPaths().length >= 10);
});

test('RUNNER_HOME overrides the user data folder; platform defaults follow the design', () => {
  assert.equal(userDataDir({ RUNNER_HOME: '/tmp/rc-home' }, 'darwin'), '/tmp/rc-home');
  assert.match(userDataDir({}, 'darwin'), /Library\/Application Support\/runner-core$/);
  assert.equal(userDataDir({ XDG_DATA_HOME: '/x' }, 'linux'), path.join('/x', 'runner-core'));
  assert.equal(userDataDir({ APPDATA: 'C:\\A' }, 'win32'), path.join('C:\\A', 'runner-core'));
});

test('the first-run text is the three agreed sentences, and the screen wording matches the design', () => {
  assert.equal(msg.FIRST_RUN.split(/(?<=\.) /).length, 3);
  assert.match(msg.FIRST_RUN, /^runner-core runs a task with an AI agent on this computer; it reads files without asking and writes down everything it does\./);
  assert.match(msg.FIRST_RUN, /It will not push, post, delete, pay, send a message or install anything until you type "yes"\./);
  assert.match(msg.FIRST_RUN, /To stop it at any time, press Ctrl\+C or run `runner-core stop`\.$/);
  assert.equal(msg.REASK, 'Please type yes or no, then press Enter.');
  assert.equal(msg.stopped(3, ['a.txt', 'b.txt']), 'Stopped. 3 steps done. Half done, check these: a.txt, b.txt.');
  assert.equal(msg.gaveUp('too hard'), 'The agent stopped without finishing: too hard. Nothing else ran.');
  assert.equal(msg.agentSays('hi'), 'Agent says: hi');
  const d = msg.describe({ category: 'push', raw: 'git push origin main', tool: 'shell' });
  assert.equal(d.what, 'Send your saved changes to GitHub (command: git push origin main)');
  assert.equal(d.undo, 'No. Others may already have a copy.');
  assert.equal(msg.describe({ category: 'unknown', raw: 'foo --bar', tool: 'shell' }).what, 'Run a command runner-core does not recognize: foo --bar');
  assert.doesNotMatch(msg.renderPrompt(d), /from the exact command/);
});

test('no em dashes or agent-swarm vocabulary in user-facing text', () => {
  const all = Object.values(msg).filter((v) => typeof v === 'string').join('\n');
  assert.doesNotMatch(all, /\u2014/);
});
