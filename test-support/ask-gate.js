'use strict';
// Draws one approval question on the real controlling terminal after a delay, then prints the answer.
const { Prompt, controllingTerminal } = require('../src/cli/prompt');
const delay = Number(process.argv[2] || 0);
const t = controllingTerminal();
const prompt = new Prompt({ input: t.input, output: process.stdout, isTTY: t.isTTY, plain: true });
setTimeout(async () => {
  const a = await prompt.askGate({ what: 'Send your saved changes to GitHub (command: git push)', affects: 'The public copy.', undo: 'No.' });
  process.stdout.write(`\nANSWER ${a}\n`);
  process.exit(0);
}, delay);
