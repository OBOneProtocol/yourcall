'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readKey, verify } = require('../core/audit');
const { Feed } = require('../core/feed');
const { layout, mkdirPrivate } = require('../core/paths');
const policyLib = require('../core/policy');
const { Run } = require('../core/run');
const { createKey } = require('../core/audit');
const { writeConfirmedPolicy } = require('../cli/setup');
const { DemoAdapter } = require('./adapter');

const INTRO = 'This is a demo. The agent is a scripted stand-in, not a real AI, and nothing leaves this computer.';
const TODO_BEFORE = 'groceries\n- [ ] water the plants\n- [ ] call the plumber\n';
const TODO_AFTER = TODO_BEFORE.replace('- [ ] water the plants', '- [x] water the plants');

/**
 * Show the approval gate working, with no setup, account or network.
 * Everything happens in a temporary folder that is removed at the end,
 * including after Ctrl+C. Returns the exit code.
 * @param {{makePrompt: () => any, out: (s?: string) => void, err: (s?: string) => void, handleSignals?: boolean, tmpParent?: string}} o
 */
async function runDemo(o) {
  const { out, err } = o;
  const base = fs.realpathSync(o.tmpParent || os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'yourcall-demo-'));
  const home = path.join(root, 'data');
  const workdir = path.join(root, 'work');
  let running = false;
  const cleanup = () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* nothing more to do */ } };
  // Ctrl+C before the run takes over (the run handles it itself after that).
  const early = () => { if (!running) { cleanup(); process.exit(130); } };
  const exitHook = () => cleanup();
  // Closing the terminal window: end the agent if it is running, then clean up.
  let current = null;
  const hangup = () => {
    const leave = () => { cleanup(); process.exit(129); };
    if (!current) { leave(); return; }
    Promise.resolve(current.stop('the terminal was closed')).then(leave, leave);
  };
  if (o.handleSignals !== false) { process.on('SIGINT', early); process.on('SIGTERM', early); process.on('SIGHUP', hangup); }
  process.on('exit', exitHook);
  try {
    mkdirPrivate(home);
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(workdir, 'notes.txt'), 'Things to do today: tick off the plants.\n');
    const todo = path.join(workdir, 'todo.txt');
    fs.writeFileSync(todo, TODO_BEFORE);

    const l = layout(home);
    createKey(l.key);
    writeConfirmedPolicy(home, policyLib.defaultPolicy());
    // The first-run text mentions `yourcall stop`, which looks in the real data
    // folder and so cannot reach the demo. The demo prints its own line instead.
    fs.writeFileSync(l.firstRunDone, new Date().toISOString() + '\n', { mode: 0o600 });

    out(INTRO);
    out(`It works in a temporary folder, ${workdir}, and removes it when it ends.`);
    out('The agent will read a file (no question), then ask to change one line in another file (you decide), then finish.');
    out('To stop it at any time, press Ctrl+C.');
    out();

    const env = { PATH: process.env.PATH, HOME: process.env.HOME, YOURCALL_HOME: home };
    const prompt = o.makePrompt();
    const interactive = prompt.isTTY;
    if (!interactive) out('There is no terminal to ask you on, so every step that needs your approval will be declined.');
    const run = new Run({
      home, adapter: new DemoAdapter({ home, env }), task: 'Tick off the plants in todo.txt.', workdir, env, interactive,
      handleSignals: o.handleSignals !== false,
      hooks: { prompt, out, onFeed: (e) => out(Feed.formatLine(e)) },
    });
    prompt.onInterrupt = () => { run.stop('Ctrl+C'); };
    running = true;
    current = run;
    const r = await run.start();
    if (r.status === 'stopped') { out('Stopped. The demo folder is removed.'); return 130; }
    if (r.status !== 'done') { err('The demo did not finish. The demo folder is removed.'); return 1; }

    out();
    const after = fs.readFileSync(todo, 'utf8');
    if (after === TODO_AFTER) out('Result: you said yes, so the change really happened. todo.txt now has "- [x] water the plants".');
    else if (after === TODO_BEFORE) out(`Result: ${interactive ? 'you said no' : 'the step was declined'}, so nothing changed. todo.txt still has "- [ ] water the plants".`);
    else { err('Result: todo.txt is in an unexpected state.'); return 1; }

    const v = verify(l.audit, readKey(l.key));
    if (!v.ok) { err(`The demo's own audit log has a problem at line ${v.line}: ${v.reason}.`); return 1; }
    out(`The demo's own audit log is intact: ${v.count} entries. It recorded your answer, and it is removed with the demo folder.`);
    out('To use yourcall for real: yourcall setup');
    return 0;
  } finally {
    cleanup();
    process.removeListener('SIGINT', early);
    process.removeListener('SIGTERM', early);
    process.removeListener('SIGHUP', hangup);
    process.removeListener('exit', exitHook);
  }
}

module.exports = { runDemo, INTRO, TODO_BEFORE, TODO_AFTER };
