'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * The user data folder. YOURCALL_HOME overrides it (tests, portable use).
 * @param {Record<string,string|undefined>} [env]
 * @param {string} [platform]
 */
function userDataDir(env = process.env, platform = process.platform) {
  if (env.YOURCALL_HOME) return path.resolve(env.YOURCALL_HOME);
  const home = os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'yourcall');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'yourcall');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'yourcall');
}

/** @param {string} home */
function layout(home) {
  const runs = path.join(home, 'runs');
  return {
    home,
    key: path.join(home, 'audit.key'),
    audit: path.join(home, 'audit.jsonl'),
    auditRecovered: path.join(home, 'audit.recovered'),
    auditLock: path.join(home, 'audit.lock'),
    policy: path.join(home, 'policy.json'),
    policyConfirmed: path.join(home, 'policy.confirmed.json'),
    config: path.join(home, 'config.json'),
    firstRunDone: path.join(home, 'first-run.done'),
    adapters: path.join(home, 'adapters'),
    runs,
    /** @param {string} id */
    runFiles(id) {
      const dir = path.join(runs, id);
      return {
        dir,
        feed: path.join(dir, 'feed.jsonl'),
        state: path.join(dir, 'state.json'),
        runJson: path.join(dir, 'run.json'),
        token: path.join(dir, 'control.token'),
        settings: path.join(dir, 'agent-settings.json'),
      };
    },
  };
}

/** @param {string} dir */
function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch { /* not ours to change */ }
  }
}

/** fsync a directory so a new file in it survives a crash. POSIX only. @param {string} dir */
function fsyncDir(dir) {
  if (process.platform === 'win32') return; // Node cannot open a directory there.
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/**
 * Write a file so readers see either the old or the new content, never half.
 * @param {string} file
 * @param {string|Buffer} data
 * @param {number} [mode]
 */
function atomicWrite(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try { fsyncDir(path.dirname(file)); } catch { /* best effort */ }
}

/** @param {string} p @param {string} [home] */
function expandHome(p, home = os.homedir()) {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

/** @param {string} child @param {string} parent */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Paths that are always off limits for the agent's file steps. @param {string} [home] */
function defaultDeniedPaths(home = os.homedir()) {
  const j = (...a) => path.join(home, ...a);
  return [
    j('.ssh'), j('.gnupg'), j('.config', 'gh'), j('.netrc'), j('.npmrc'), j('.docker'), j('.kube'), j('.aws'),
    j('Library', 'Keychains'),
    j('Library', 'Application Support', 'Google', 'Chrome'),
    j('Library', 'Application Support', 'Firefox'),
    j('Library', 'Application Support', 'Microsoft Edge'),
    j('Library', 'Safari'),
    j('.config', 'google-chrome'), j('.config', 'chromium'), j('.mozilla'),
    j('AppData', 'Local', 'Google', 'Chrome'), j('AppData', 'Roaming', 'Mozilla'),
    j('.git-credentials'), j('.config', 'gcloud'), j('.azure'), j('.pypirc'),
    j('.cargo', 'credentials'), j('.cargo', 'credentials.toml'),
    j('.zsh_history'), j('.bash_history'), j('.sh_history'), j('.history'), j('.python_history'),
    j('.node_repl_history'), j('.psql_history'), j('.mysql_history'), j('.lesshst'),
    j('.local', 'share', 'fish', 'fish_history'),
    j('AppData', 'Roaming', 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine'),
  ];
}

/** @param {string} p */
function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch {
    // The file may not exist yet: resolve the nearest existing parent instead.
    const parent = path.dirname(p);
    if (parent === p) return p;
    return path.join(realOrResolved(parent), path.basename(p));
  }
}

/** Every folder or file that is always off limits, resolved. @param {{workdir: string, denied?: string[], runnerHome?: string}} ctx */
function deniedList(ctx) {
  const list = [...defaultDeniedPaths(), ...(ctx.denied || []), userDataDir()];
  if (ctx.runnerHome) list.push(ctx.runnerHome);
  return list.map((d) => realOrResolved(path.resolve(ctx.workdir, expandHome(d))));
}

/** @param {string} base */
const deniedName = (base) => base === '.env' || base.startsWith('.env.') || base === 'yourcall.policy.json';

/**
 * True when a path must not be touched by an agent step.
 * @param {string} p
 * @param {{workdir: string, denied?: string[], runnerHome?: string}} ctx
 */
function isDeniedPath(p, ctx) {
  const abs = realOrResolved(path.resolve(ctx.workdir, expandHome(p)));
  if (deniedName(path.basename(abs))) return true;
  return deniedList(ctx).some((dd) => isInside(abs, dd));
}

const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_ENTRIES = 20000;

/**
 * True when reading or listing this path, and everything under it, would reach
 * a denied path. Used for recursive and listing reads, where the target is a
 * folder that contains the denied thing (for example the home folder).
 * @param {string} p
 * @param {{workdir: string, denied?: string[], runnerHome?: string}} ctx
 */
function containsDeniedPath(p, ctx) {
  const abs = realOrResolved(path.resolve(ctx.workdir, expandHome(p)));
  if (deniedList(ctx).some((dd) => isInside(dd, abs))) return true;
  // A bounded look for .env files and the policy file under the target. The
  // look is bounded, so a tree it could not finish (deeper than MAX_SCAN_DEPTH
  // folders, or more than MAX_SCAN_ENTRIES entries) counts as reaching a denied
  // path: an unfinished look is not proof that nothing is there, and the step
  // asks instead of running unchecked.
  let seen = 0;
  const stack = [[abs, 0]];
  while (stack.length) {
    const [d, depth] = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > MAX_SCAN_ENTRIES) return true;
      if (deniedName(e.name)) return true;
      if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
      if (depth >= MAX_SCAN_DEPTH) return true;
      stack.push([path.join(d, e.name), depth + 1]);
    }
  }
  return false;
}

/**
 * True when listing this one folder (not what is under it) would show a
 * denied path: the folder is or holds a denied folder, or one of its entries
 * is a denied name. `ls` without -R reads no deeper than this.
 * @param {string} p
 * @param {{workdir: string, denied?: string[], runnerHome?: string}} ctx
 */
function listsDeniedPath(p, ctx) {
  const abs = realOrResolved(path.resolve(ctx.workdir, expandHome(p)));
  if (deniedList(ctx).some((dd) => isInside(dd, abs))) return true;
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return false; }
  return entries.length > MAX_SCAN_ENTRIES || entries.some((e) => deniedName(e.name));
}

/**
 * Paths an agent may never write: anything inside a .git folder, anything
 * inside a .claude folder, and .mcp.json. These can run code later.
 * @param {string} p @param {{workdir: string}} ctx
 */
function isProtectedWritePath(p, ctx) {
  const abs = realOrResolved(path.resolve(ctx.workdir, expandHome(p)));
  const parts = abs.split(path.sep);
  if (parts.includes('.git') || parts.includes('.claude')) return true;
  const base = parts[parts.length - 1];
  return base === '.mcp.json';
}

/** Next run id such as r-0004. @param {ReturnType<typeof layout>} l */
function nextRunId(l) {
  let max = 0;
  try {
    for (const name of fs.readdirSync(l.runs)) {
      const m = /^r-(\d+)$/.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* no runs yet */ }
  return 'r-' + String(max + 1).padStart(4, '0');
}

module.exports = {
  userDataDir, layout, mkdirPrivate, fsyncDir, atomicWrite, expandHome, isInside,
  defaultDeniedPaths, isDeniedPath, containsDeniedPath, listsDeniedPath, isProtectedWritePath, nextRunId,
};
