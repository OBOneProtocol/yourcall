'use strict';
const { PassThrough } = require('node:stream');

/**
 * Drive the command line with typed answers. Each answer is typed only after
 * the next question has been printed (anything typed earlier is discarded by design).
 */
function drive(env, answers = [], extra = {}) {
  const input = new PassThrough();
  const chunks = [];
  const queue = [...answers];
  const stdout = {
    write: (s) => {
      chunks.push(s);
      if (typeof s === 'string' && s.endsWith('> ') && queue.length) {
        const a = queue.shift();
        setImmediate(() => input.write(a + '\n'));
      }
    },
  };
  const io = {
    env, cwd: extra.cwd || process.cwd(), stdout, stderr: { write: (s) => chunks.push(s) },
    terminal: () => ({ input, isTTY: extra.isTTY ?? true }), handleSignals: false, quietMs: 0, ...extra.io,
  };
  return { io, text: () => chunks.join(''), input, remaining: () => queue.length };
}

module.exports = { drive };
