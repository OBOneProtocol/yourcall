'use strict';

// Every user-facing string lives here. Plain words, no jargon.

const { oneLine, clean, visibleOneLine, displayName } = require('../core/sanitize');

const FIRST_RUN =
  'yourcall runs a task with an AI agent on this computer; it reads files without asking and writes down everything it does. ' +
  'It will not push, post, delete, pay, send a message or install anything until you type "yes". ' +
  'To stop it at any time, press Ctrl+C or run `yourcall stop`.';

const ISOLATION_LINE =
  'This version cannot keep the agent inside one folder, so it asks you before any command that might change something.';

/** @param {string} provider */
const providerLine = (provider) =>
  `This will send your task and the files the agent reads to ${provider}.`;

const LOCAL_PROVIDER_LINE = 'This agent runs on this computer, so nothing is sent off it.';

/** @param {string} folder */
const dataStatement = (folder) =>
  'yourcall itself sends nothing anywhere and has no telemetry. ' +
  'The chosen agent sends your task, the files it reads and the results of commands it runs to its provider. ' +
  'A local model sends nothing off the computer. ' +
  'yourcall does not train on anything and keeps no data outside the run folder. ' +
  `Your run record stays on this computer, in ${folder}.`;

const REASK = 'Please type yes or no, then press Enter.';
const PROMPT_TAIL = 'Type yes to do it, or no to stop this step.';
const NO_TERMINAL = 'There is no terminal to ask you on, so this step was declined.';
const MARKER = (word) => `Marker is on "${word}". It does not answer for you: type the word and press Enter.`;

/** @param {string} task */
const declineLimit = (task) =>
  `You have said no 3 times. You asked: "${oneLine(task)}". Type continue, change or stop.`;
const DECLINE_REASK = 'Please type continue, change or stop, then press Enter.';

const DETACHED_NOTE =
  'yourcall ends everything the agent started directly. If a command you approved started something in the background on its own, it may still be running.';
const STOPPING = 'Stopping. Nothing new will start. This takes up to 5 seconds.';
/** @param {number} n @param {string[]} files */
const stopped = (n, files) =>
  `Stopped. ${n} steps done. Half done, check these: ${files.length ? files.join(', ') : 'none'}.`;
/** @param {string[]} files */
const interruptedStep = (files) =>
  `A step was running when you stopped. It was interrupted and may be half done. Files it touched: ${files.length ? files.join(', ') : 'none found'}.`;

/** @param {string} what @param {string[]} changed @param {string} undo */
const errorLine = (what, changed, undo) =>
  `Something went wrong: ${oneLine(what)}. ` +
  `What changed: ${changed && changed.length ? changed.join(', ') : 'nothing'}. ` +
  `To undo: ${undo || 'yourcall cannot undo this yet; the changed files are listed above'}.`;

const CREDENTIAL_WARNING =
  'An agent asked for a password or code. yourcall blocked it. Sign in through the provider\'s own tool instead.';

/** @param {string} text */
const agentSays = (text) => `Agent says: ${clean(text)}`;
/** @param {string} task @param {string} question */
const unclearTask = (task, question) => `You asked: "${oneLine(task)}". ${oneLine(question).replace(/\?*$/, '')}?`;
/** @param {string} reason */
const gaveUp = (reason) => `The agent stopped without finishing: ${oneLine(reason || 'no reason given')}. Nothing else ran.`;
const FINISHED = 'The agent says it is finished.';
const ENDED_EARLY = 'The agent ended without saying it was finished.';

/** @param {string} reason */
const gateBypass = (reason) =>
  `yourcall stopped the run: ${reason}. This should never happen, so nothing else was allowed to run. The details are in the audit log.`;

const NEED_SETUP = 'yourcall has not been set up on this computer yet. Run `yourcall setup` first.';

const adapterRefused = (id, why) => `The agent "${id}" cannot be used: ${why}`;

/** @param {{category: string, raw: string, tool: string}} s */
function describe(s) {
  const raw = oneLine(s.raw);
  switch (s.category) {
    case 'push':
      return /^git\s+push\b/.test(raw)
        ? { what: `Send your saved changes to GitHub (command: ${raw})`, affects: 'The public copy of your work. Anyone can see it.', undo: 'No. Others may already have a copy.' }
        : { what: `Publish or deploy (command: ${raw})`, affects: 'Something other people can see or use.', undo: 'No. Others may already have a copy.' };
    case 'post':
      return { what: `Post something public (command: ${raw})`, affects: 'A public page or account. Anyone can see it.', undo: 'No. Others may already have seen it.' };
    case 'delete':
      return { what: `Delete: ${raw}`, affects: 'Files or data on this computer.', undo: 'Partly. Deleted files may not come back unless you have a backup.' };
    case 'payment':
      return { what: `Make a payment (command: ${raw})`, affects: 'Your money or an account that charges you.', undo: 'No. A payment may not be refundable.' };
    case 'message':
      return { what: `Send a message (command: ${raw})`, affects: 'Someone else, who will receive it.', undo: 'No. The person may already have read it.' };
    case 'install':
      return { what: `Install software (command: ${raw})`, affects: 'Programs on this computer. It can run code from the internet.', undo: 'Partly. You can usually uninstall it, but it may have changed other things.' };
    case 'network':
      return { what: `Connect to the internet (command: ${raw})`, affects: 'It downloads or sends data. Nothing is changed online by a plain download.', undo: 'Yes, easily, for a download: delete the new files.' };
    case 'write_file': {
      const lines = String(s.raw).split('\n').map((l) => visibleOneLine(l));
      const outside = s.outside ? ' (outside your folder)' : '';
      const detail = lines.slice(1).filter(Boolean).join('; ');
      return { what: `Change a file: ${lines[0]}${outside}${detail ? ` [${detail}]` : ''}`, affects: s.outside ? 'A file outside the folder you chose.' : 'A file in your folder.', undo: 'Partly. yourcall cannot undo this yet; keep your own copy if the file matters.' };
    }
    default:
      return { what: `Run a command yourcall does not recognize: ${raw}`, affects: 'Unknown. It could change files or send data.', undo: 'Unknown. Treat it as not easily undone.' };
  }
}

/**
 * The approval screen. The line order is fixed.
 * @param {{what: string, affects: string, undo: string, secret?: boolean}} v
 * @param {(s: string) => string} [bold]
 */
function renderPrompt(v, bold = (s) => s) {
  const lines = [
    `${bold('What happens:')}     ${v.what}`,
    `${bold('What it affects:')}  ${v.affects}`,
    `${bold('Can it be undone:')} ${v.undo}`,
  ];
  if (v.secret) lines.push('Note: contains a secret (masked)');
  lines.push('', PROMPT_TAIL);
  return lines.join('\n');
}

/** Plain past-tense feed text for a step, built from the raw action only. @param {{category: string, raw: string, tool: string}} s */
function stepDone(s) {
  const raw = oneLine(s.raw);
  if (s.tool === 'read') return `Read ${raw}`;
  if (s.tool === 'search') return `Searched ${raw}`;
  if (s.tool === 'write') return `Changed ${raw}`;
  return `Ran ${raw}`;
}
/** @param {string} file */
const targetChanged = (file) => `Not done: ${oneLine(file)} changed while you were deciding, so your yes no longer matches it. The agent has to look again and ask again`;
/** @param {{raw: string, tool?: string}} s */
const askedTo = (s) => `Asked to ${s.tool === 'write' ? 'change' : 'run'} ${oneLine(s.raw)}`;

module.exports = {
  FIRST_RUN, ISOLATION_LINE, providerLine, LOCAL_PROVIDER_LINE, dataStatement, REASK, PROMPT_TAIL, NO_TERMINAL, MARKER,
  declineLimit, DECLINE_REASK, DETACHED_NOTE, STOPPING, stopped, interruptedStep, errorLine, CREDENTIAL_WARNING, agentSays,
  unclearTask, gaveUp, FINISHED, ENDED_EARLY, gateBypass, NEED_SETUP, adapterRefused, describe, renderPrompt,
  stepDone, askedTo, targetChanged,
};
