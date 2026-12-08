'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { Prompt } = require('../src/cli/prompt');
const msg = require('../src/text/messages');
const { wait } = require('../test-support/env');

function make(opts = {}) {
  const input = new PassThrough();
  const text = [];
  const output = { write: (s) => text.push(s) };
  const prompt = new Prompt({ input, output, isTTY: opts.isTTY ?? true, plain: opts.plain, env: opts.env || {}, quietMs: opts.quietMs ?? 0 });
  return { prompt, input, text, out: () => text.join('') };
}
const view = { what: 'Send your saved changes to GitHub (command: git push origin main)', affects: 'The public copy of your work. Anyone can see it.', undo: 'No. Others may already have a copy.' };

async function settled(p, ms = 80) {
  let done = false; let value;
  p.then((v) => { done = true; value = v; });
  await wait(ms);
  return { done, value };
}

test('only the typed word yes then Enter approves', async () => {
  const { prompt, input } = make();
  const p = prompt.askGate(view);
  input.write('yes\n');
  assert.equal(await p, 'yes');
});

test('typed no answers no', async () => {
  const { prompt, input } = make();
  const p = prompt.askGate(view);
  input.write('NO\r\n');
  assert.equal(await p, 'no');
});

test('Enter alone, empty input and whitespace do not answer', async () => {
  const { prompt, input } = make();
  const p = prompt.askGate(view);
  input.write('\n');
  input.write('\r\n');
  input.write('   \n');
  assert.equal((await settled(p)).done, false);
  input.write('yes\n');
  assert.equal(await p, 'yes');
});

test('y, ok, YES please and other text re-ask with the plain line', async () => {
  const { prompt, input, out } = make();
  const p = prompt.askGate(view);
  for (const w of ['y', 'ok', 'YES please', 'yes!', 'yess', 'sure']) input.write(w + '\n');
  assert.equal((await settled(p)).done, false);
  assert.equal(out().split(msg.REASK).length - 1, 6);
  input.write('no\n');
  assert.equal(await p, 'no');
});

test('arrow keys and the digits 1 and 2 never submit', async () => {
  const { prompt, input, out } = make();
  const p = prompt.askGate(view);
  input.write('\u001b[A\u001b[B\u001b[C\u001b[D\u001bOA');
  input.write('1');
  input.write('2');
  input.write('\n');
  input.write('1\n');
  input.write('2\r\n');
  assert.equal((await settled(p)).done, false);
  assert.match(out(), /Marker is on "(yes|no)"\. It does not answer for you/);
  input.write('yes\n');
  assert.equal(await p, 'yes');
});

test('arrow keys in the middle of a typed word do not corrupt or submit it', async () => {
  const { prompt, input } = make();
  const p = prompt.askGate(view);
  input.write('ye\u001b[Cs\n');
  assert.equal(await p, 'yes');
});

test('end of input, closed stdin and Ctrl+D never approve', async () => {
  const a = make();
  const pa = a.prompt.askGate(view);
  a.input.end();
  assert.equal(await pa, 'no');
  const b = make();
  const pb = b.prompt.askGate(view);
  b.input.write('\u0004');
  assert.equal(await pb, 'no');
});

test('text typed before the question appeared is discarded', async () => {
  const { prompt, input } = make();
  input.write('yes\n');
  const p = prompt.askGate(view);
  assert.equal((await settled(p)).done, false);
  input.write('no\n');
  assert.equal(await p, 'no');
});

test('without a terminal every gate is declined and nothing is read', async () => {
  const { prompt, input, out } = make({ isTTY: false });
  input.write('yes\n');
  assert.equal(await prompt.askGate(view), 'no');
  assert.match(out(), /no terminal to ask you on/);
});

test('the prompt lines come in a fixed order, and plain mode has no escape codes', async () => {
  for (const o of [{ plain: true }, { env: { NO_COLOR: '1' } }]) {
    const { prompt, input, text } = make(o);
    const p = prompt.askGate({ ...view, secret: true });
    input.write('no\n');
    await p;
    const screen = text.join('');
    assert.doesNotMatch(screen, /\u001b/);
    const idx = ['What happens:', 'What it affects:', 'Can it be undone:', 'contains a secret (masked)', 'Type yes to do it, or no to stop this step.']
      .map((s) => screen.indexOf(s));
    assert.ok(idx.every((i) => i >= 0), screen);
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  }
});

test('styling is used only on a terminal without NO_COLOR or --plain', async () => {
  const { prompt, input, text } = make({});
  const p = prompt.askGate(view);
  input.write('no\n');
  await p;
  assert.match(text.join(''), /\u001b\[1mWhat happens:/);
});

test('cancel closes the question as no', async () => {
  const { prompt } = make();
  const p = prompt.askGate(view);
  prompt.cancel();
  assert.equal(await p, 'no');
});

test('the continue, change or stop question accepts only those words', async () => {
  const { prompt, input, out } = make();
  const p = prompt.askChoice('You have said no 3 times.');
  input.write('maybe\n');
  input.write('Change\n');
  assert.equal(await p, 'change');
  assert.ok(out().includes(msg.DECLINE_REASK));
});
