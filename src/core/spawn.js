'use strict';

const { spawn, execFileSync } = require('node:child_process');

// Only these variables pass from the person's environment to the agent.
const PASS_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SHELL', 'NO_COLOR',
  'SystemRoot', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
]);
const SECRET_SUFFIX = /(_TOKEN|_KEY|_SECRET)$/i;

/**
 * Build the agent's environment from scratch: named variables only, and
 * nothing ending in _TOKEN, _KEY or _SECRET except the adapter's one authVar.
 * @param {Record<string,string|undefined>} parent
 * @param {{authVar?: string, extra?: Record<string,string>}} [opts]
 * @returns {Record<string,string>}
 */
function scrubEnv(parent, opts = {}) {
  const out = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    if (!(PASS_NAMES.has(k) || k.startsWith('LC_'))) continue;
    if (SECRET_SUFFIX.test(k)) continue;
    out[k] = v;
  }
  if (opts.authVar && parent[opts.authVar] !== undefined) out[opts.authVar] = /** @type {string} */ (parent[opts.authVar]);
  for (const [k, v] of Object.entries(opts.extra || {})) {
    if (SECRET_SUFFIX.test(k) && k !== opts.authVar) throw new Error(`The variable ${k} cannot be passed to the agent.`);
    out[k] = v;
  }
  return out;
}

/**
 * Refuse to start if a forbidden string (a socket path or token) is in the
 * arguments or the environment.
 * @param {string[]} args @param {Record<string,string>} env @param {string[]} forbidden
 */
function assertClean(args, env, forbidden) {
  for (const f of forbidden) {
    if (!f) continue;
    if (args.some((a) => a.includes(f))) throw new Error('A private value was about to be passed to the agent in its arguments.');
    for (const [k, v] of Object.entries(env)) {
      if (k.includes(f) || v.includes(f)) throw new Error('A private value was about to be passed to the agent in its environment.');
    }
  }
}

/**
 * Start an agent in its own session with piped stdio, so it has no controlling
 * terminal and cannot read or write the person's screen.
 * @param {{command: string, args?: string[], cwd: string, env: Record<string,string>, forbid?: string[]}} o
 */
function spawnAgent(o) {
  const args = o.args || [];
  assertClean(args, o.env, o.forbid || []);
  return spawn(o.command, args, {
    cwd: o.cwd,
    env: o.env,
    detached: true, // setsid on macOS and Linux, a new process group on Windows
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** Is anything in this agent's process group still running? @param {number} pid */
function treeAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Signal the whole process tree. @param {number} pid @param {NodeJS.Signals} [sig] */
function killTree(pid, sig = 'SIGKILL') {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
    return;
  }
  try { process.kill(-pid, sig); } catch {
    try { process.kill(pid, sig); } catch { /* already gone */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * End the agent's whole tree: ask, then after graceMs kill. Resolves when it
 * is gone (or after a last short wait).
 * @param {number} pid
 * @param {{graceMs?: number, pollMs?: number}} [o]
 * @returns {Promise<{forced: boolean, gone: boolean}>}
 */
async function endTree(pid, o = {}) {
  const graceMs = o.graceMs ?? 5000;
  const pollMs = o.pollMs ?? 25;
  if (!treeAlive(pid)) return { forced: false, gone: true };
  killTree(pid, 'SIGTERM');
  const until = Date.now() + graceMs;
  while (Date.now() < until && treeAlive(pid)) await sleep(pollMs);
  let forced = false;
  if (treeAlive(pid)) {
    forced = true;
    killTree(pid, 'SIGKILL');
    const more = Date.now() + 2000;
    while (Date.now() < more && treeAlive(pid)) await sleep(pollMs);
  }
  return { forced, gone: !treeAlive(pid) };
}

module.exports = { scrubEnv, assertClean, spawnAgent, treeAlive, killTree, endTree, PASS_NAMES };
