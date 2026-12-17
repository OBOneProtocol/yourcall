'use strict';

const fs = require('node:fs');
const path = require('node:path');
const adapters = require('../adapters');
const { Audit, readKey, verify, pidAlive } = require('../core/audit');
const { sendMessage } = require('../core/control');
const { Feed } = require('../core/feed');
const { layout, userDataDir } = require('../core/paths');
const policyLib = require('../core/policy');
const { Run, RunError } = require('../core/run');
const { killTree } = require('../core/spawn');
const msg = require('../text/messages');
const { Prompt, controllingTerminal } = require('./prompt');
const { runSetup } = require('./setup');
const { runDemo } = require('../demo');

const HELP = [
  'Usage: yourcall <command>',
  '',
  '  demo                          see the approval step work in 30 seconds, nothing installed',
  '  setup                         three questions, then you are ready',
  '  run "<task>" [--dir <folder>] [--repo <address>] [--adapter <name>]',
  '  stop [<run>]                  stop a run now',
  '  feed [<run>] [--detail <n>]   what happened, one line each',
  '  policy check [<file>]         check a policy file',
  '  audit verify                  check the approval record',
  '  about [--data]                what this does, and what data goes where',
  '  adapters                      which agents can be used',
  '',
  'Add --plain for output with no styling.',
].join('\n');

/** @param {string[]} argv */
function parseArgs(argv) {
  const flags = {};
  const pos = [];
  const valued = new Set(['dir', 'repo', 'adapter', 'detail', 'record-spike']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (valued.has(k)) flags[k] = argv[++i]; else flags[k] = true;
    } else pos.push(a);
  }
  return { cmd: pos[0], pos: pos.slice(1), flags };
}

/**
 * @typedef {Object} IO
 * @property {{write: (s: string) => any}} stdout
 * @property {{write: (s: string) => any}} stderr
 * @property {Record<string,string|undefined>} env
 * @property {string} cwd
 * @property {() => {input: any, isTTY: boolean}} [terminal]
 * @property {boolean} [handleSignals]
 * @property {number} [stopTimeoutMs]
 */

/**
 * Run the command line. Returns the exit code.
 * @param {string[]} argv
 * @param {Partial<IO>} [ioIn]
 */
async function main(argv, ioIn = {}) {
  /** @type {IO} */
  const io = {
    stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd(),
    terminal: controllingTerminal, handleSignals: true, ...ioIn,
  };
  const out = (s = '') => io.stdout.write(s + '\n');
  const err = (s = '') => io.stderr.write(s + '\n');
  const { cmd, pos, flags } = parseArgs(argv);
  const home = userDataDir(io.env);
  const l = layout(home);

  try {
    switch (cmd) {
      case undefined:
      case 'help':
      case '--help':
        out(HELP);
        return cmd === undefined ? 1 : 0;
      case 'about':
        if (flags.data) out(msg.dataStatement(home));
        else { out(msg.FIRST_RUN); out(msg.ISOLATION_LINE); out(); out(`Data: run \`yourcall about --data\`.`); }
        return 0;
      case 'adapters':
        return await cmdAdapters(io, l, flags, out, err);
      case 'demo':
        return await runDemo({ makePrompt: () => makePrompt(io, flags), out, err, handleSignals: io.handleSignals, tmpParent: io.demoTmp });
      case 'setup':
        return await cmdSetup(io, home, flags, out, err);
      case 'run':
        return await cmdRun(io, l, home, pos, flags, out, err);
      case 'stop':
        return await cmdStop(io, l, pos, out, err);
      case 'feed':
        return cmdFeed(l, pos, flags, out, err);
      case 'policy':
        if (pos[0] !== 'check') { err('Usage: yourcall policy check [<file>]'); return 1; }
        return cmdPolicyCheck(io, l, pos[1], out, err);
      case 'audit':
        if (pos[0] !== 'verify') { err('Usage: yourcall audit verify'); return 1; }
        return cmdAuditVerify(l, out, err);
      default:
        err(`Unknown command: ${cmd}`);
        err(HELP);
        return 1;
    }
  } catch (e) {
    if (e instanceof RunError || (e && e.name === 'AuditCorruptError') || (e && e.name === 'AuditLockedError') || e instanceof policyLib.PolicyError) {
      err(e.message);
      return 1;
    }
    err(`yourcall hit a problem it did not expect: ${e && e.message ? e.message : e}`);
    return 1;
  }
}

function makePrompt(io, flags) {
  const t = io.terminal ? io.terminal() : { input: null, isTTY: false };
  return new Prompt({ input: t.input, output: io.stdout, isTTY: t.isTTY, plain: Boolean(flags.plain), env: io.env, quietMs: io.quietMs });
}

async function cmdAdapters(io, l, flags, out, err) {
  if (flags['record-spike']) {
    const id = flags['record-spike'];
    if (id !== 'claude-code') { err('Only claude-code has a check to record.'); return 1; }
    const a = adapters.create('claude-code', { home: l.home, env: io.env });
    const version = a.installedVersion();
    if (!version) { err('Claude Code was not found, so there is nothing to record.'); return 1; }
    const prompt = makePrompt(io, flags);
    const ans = await prompt.confirm(`Did every check in docs/SPIKE.md pass for Claude Code ${version}? Only answer yes if you ran them yourself.`);
    if (ans !== 'yes') { out('Nothing was recorded.'); return 1; }
    fs.mkdirSync(l.adapters, { recursive: true, mode: 0o700 });
    fs.writeFileSync(a.spikeFile(), JSON.stringify({ pause_before_tool_verified: true, version, recorded: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    out(`Recorded the check for Claude Code ${version}.`);
    return 0;
  }
  const rows = await adapters.detectAll({ home: l.home, env: io.env });
  for (const r of rows) {
    out(r.info ? `${r.id}: ready (version ${r.info.version}, sends data to ${r.info.local ? 'nobody' : r.info.provider})` : `${r.id}: not usable. ${r.reason}`);
  }
  return 0;
}

async function cmdSetup(io, home, flags, out, err) {
  const prompt = makePrompt(io, flags);
  const res = await runSetup({ home, prompt, out, agents: adapters.listIds(io.env), cwd: io.cwd });
  if (res.ok) out('Next: run `yourcall run "help me understand this folder"`.');
  return res.ok ? 0 : 1;
}

/** @param {string} url */
function repoName(url) {
  const m = /([^/:]+?)(?:\.git)?\/?$/.exec(url);
  return m ? m[1].replace(/[^\w.-]/g, '') || 'repo' : 'repo';
}

async function cmdRun(io, l, home, pos, flags, out, err) {
  const task = pos.join(' ').trim();
  if (!task) { err('Tell me the task: yourcall run "help me understand this folder"'); return 1; }
  if (!fs.existsSync(l.key)) { err(msg.NEED_SETUP); return 1; }
  let config = {};
  try { config = JSON.parse(fs.readFileSync(l.config, 'utf8')); } catch { /* none */ }

  const id = flags.adapter || config.adapter || 'claude-code';
  if (!adapters.listIds(io.env).includes(id)) { err(`"${id}" is not an agent yourcall knows. Run \`yourcall adapters\`.`); return 1; }
  let script;
  if (id === 'fake') {
    try { script = JSON.parse(fs.readFileSync(io.env.YOURCALL_FAKE_SCRIPT || '', 'utf8')); } catch { err('The scripted adapter needs YOURCALL_FAKE_SCRIPT.'); return 1; }
  }
  const adapter = adapters.create(id, { home, env: io.env, script });

  let workdir = path.resolve(io.cwd, flags.dir || config.workdir || '.');
  let fullTask = task;
  if (flags.repo) {
    const url = String(flags.repo);
    if (!/^(https:\/\/|git@)[\w.@:/~-]+$/.test(url)) { err('That repository address does not look right. Use an https:// address.'); return 1; }
    workdir = path.join(io.cwd, `yourcall-${repoName(url)}`);
    if (fs.existsSync(workdir) && fs.readdirSync(workdir).length) { err(`${workdir} already has files in it. Pick another folder with --dir, or move it away.`); return 1; }
    fs.mkdirSync(workdir, { recursive: true });
    fullTask = `${task}\n\nThe repository is at ${url}. Clone it into the current folder first.`;
  }

  const prompt = makePrompt(io, flags);
  const interactive = prompt.isTTY;
  if (!interactive) out('There is no terminal to ask you on, so every step that needs your approval will be declined.');
  const secrets = (io.env.YOURCALL_NAMED_SECRETS || '').split('\n').filter(Boolean);

  const run = new Run({
    home, adapter, task: fullTask, workdir, env: io.env, interactive, handleSignals: io.handleSignals,
    namedSecrets: secrets,
    hooks: { prompt, out, onFeed: (e) => out(Feed.formatLine(e)) },
  });
  prompt.onInterrupt = () => { run.stop('Ctrl+C'); };

  let info;
  try { info = await adapter.detect(); } catch { info = null; }
  if (!info) { err(msg.adapterRefused(id, adapter.reason || 'it is not available.')); return 1; }

  const r = await run.start();
  switch (r.status) {
    case 'done': return 0;
    case 'stopped': return 130;
    default: return 1;
  }
}

function latestRun(l, onlyActive) {
  let names = [];
  try { names = fs.readdirSync(l.runs).filter((n) => /^r-\d+$/.test(n)).sort(); } catch { return null; }
  for (const n of names.reverse()) {
    if (!onlyActive) return n;
    try {
      const j = JSON.parse(fs.readFileSync(l.runFiles(n).runJson, 'utf8'));
      if (j.status === 'running' || j.status === 'stopping' || j.status === 'starting') return n;
    } catch { /* skip */ }
  }
  return null;
}

/** stop only signals the run process (or, if it does not answer, the agent). It never writes the audit log. */
async function cmdStop(io, l, pos, out, err) {
  const id = pos[0] || latestRun(l, true);
  if (!id) { out('No run is going right now.'); return 0; }
  const f = l.runFiles(id);
  let j;
  try { j = JSON.parse(fs.readFileSync(f.runJson, 'utf8')); } catch { err(`There is no run called ${id}.`); return 1; }
  if (j.status !== 'running' && j.status !== 'stopping' && j.status !== 'starting') { out(`${id} is not running (it is ${j.status}).`); return 0; }
  let token = '';
  try { token = fs.readFileSync(f.token, 'utf8').trim(); } catch { /* handled by the unresponsive path */ }
  const timeoutMs = io.stopTimeoutMs ?? 5000;
  if (pidAlive(j.pid)) {
    try {
      await sendMessage(j.socket, { type: 'stop', token }, { timeoutMs });
      out(msg.STOPPING);
      const until = Date.now() + (io.stopTimeoutMs ?? 15000) + 10000;
      while (Date.now() < until) {
        try {
          const now = JSON.parse(fs.readFileSync(f.runJson, 'utf8'));
          if (now.status !== 'running' && now.status !== 'stopping') { out(`${id} is ${now.status}. See \`yourcall feed ${id}\`.`); return 0; }
        } catch { /* keep waiting */ }
        if (!pidAlive(j.pid)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      out(`${id} was asked to stop.`);
      return 0;
    } catch { /* unresponsive: fall through */ }
  }
  if (j.agentPid) killTree(j.agentPid, 'SIGKILL');
  out('The run did not answer, so its agent was stopped directly. The next start will mark the run as interrupted.');
  return 0;
}

function cmdFeed(l, pos, flags, out, err) {
  const id = pos[0] || latestRun(l, false);
  if (!id) { out('There are no runs yet.'); return 0; }
  const entries = Feed.readAll(l.runFiles(id).feed);
  if (flags.detail !== undefined) {
    const e = entries.find((x) => x.n === Number(flags.detail));
    if (!e) { err(`Entry ${flags.detail} was not found in ${id}.`); return 1; }
    out(Feed.formatDetail(e));
    return 0;
  }
  for (const e of entries) out(Feed.formatLine(e));
  return 0;
}

function cmdPolicyCheck(io, l, file, out, err) {
  const target = file ? path.resolve(io.cwd, file) : fs.existsSync(path.join(io.cwd, 'yourcall.policy.json')) ? path.join(io.cwd, 'yourcall.policy.json') : l.policy;
  if (!fs.existsSync(target)) { out(`No policy file at ${target}. The built-in default applies: every kind of risky step asks first.`); return 0; }
  try {
    const p = policyLib.loadFile(target);
    out(`The policy at ${target} is valid.`);
    out(`Hash: ${policyLib.hashPolicy(p)}`);
    for (const lo of p.loosen) out(`Asks less about: ${policyLib.describeLoosen(lo)}`);
    return 0;
  } catch (e) {
    if (e instanceof policyLib.PolicyError) { err(`${target}: ${e.message}`); return 1; }
    throw e;
  }
}

function cmdAuditVerify(l, out, err) {
  let key;
  try { key = readKey(l.key); } catch (e) { err(e.message); return 1; }
  const v = verify(l.audit, key);
  if (v.ok) { out(`The audit log is intact: ${v.count} entries.`); return 0; }
  err(`The audit log has a problem at line ${v.line}: ${v.reason}.`);
  return 1;
}

module.exports = { main, parseArgs, Audit };
