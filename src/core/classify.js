'use strict';

const os = require('node:os');
const path = require('node:path');
const { isDeniedPath, containsDeniedPath, listsDeniedPath, isProtectedWritePath } = require('./paths');

const CATEGORIES = ['push', 'post', 'delete', 'payment', 'message', 'install', 'network', 'write_file', 'unknown'];
const NEVER_LOOSEN = new Set(['push', 'post', 'payment', 'message', 'install']);

// Characters that mean the shell would do something we cannot predict.
const META = new Set([';', '&', '|', '<', '>', '(', ')', '$', '`', '\\', '{', '}', '*', '?', '[', ']', '~', '#', '!']);

/**
 * Split a command line the way a simple shell would, but give up (null) on
 * anything that could mean more than the words it shows.
 * @param {string} cmd
 * @returns {string[]|null}
 */
function tokenize(cmd) {
  if (typeof cmd !== 'string' || cmd.length === 0 || cmd.length > 4000) return null;
  const tokens = [];
  let cur = '';
  let started = false;
  let quote = '';
  for (const ch of cmd) {
    const code = ch.codePointAt(0);
    if ((code < 0x20 && ch !== '\t' && ch !== ' ') || code === 0x7f) return null;
    if (quote) {
      if (ch === quote) { quote = ''; continue; }
      if (quote === '"' && (ch === '$' || ch === '`' || ch === '\\' || ch === '!')) return null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === ' ' || ch === '\t') {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      continue;
    }
    if (META.has(ch)) return null;
    cur += ch;
    started = true;
  }
  if (quote) return null;
  if (started) tokens.push(cur);
  return tokens.length ? tokens : null;
}

const LS_FLAGS = new Set(['-l', '-a', '-h', '-1', '-la', '-al', '-lh', '-lah', '-alh', '-hl']);
const GREP_LETTERS = new Set(['n', 'i', 'r', 'F', 'e']);
const GIT_EXTRA_FLAGS = new Set(['--oneline', '--short', '--stat', '--porcelain', '--name-only', '--name-status', '--cached', '--staged']);

/**
 * Environment that pins git so a repository's own config cannot run hooks or
 * a file monitor, cannot be found as an implicit bare repository, and never
 * starts a pager. Same effect as `-c core.hooksPath=<null> -c core.fsmonitor=
 * -c safe.bareRepository=explicit` with GIT_PAGER=cat.
 * @returns {Record<string,string>}
 */
function pinnedGitEnv() {
  return {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: os.devNull,
    GIT_CONFIG_KEY_1: 'core.fsmonitor',
    GIT_CONFIG_VALUE_1: '',
    // A folder that merely looks like a bare repository is not used as one,
    // so its config (unseen by git-config.js) is never read.
    GIT_CONFIG_KEY_2: 'safe.bareRepository',
    GIT_CONFIG_VALUE_2: 'explicit',
    GIT_PAGER: 'cat',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_OPTIONAL_LOCKS: '0',
  };
}

/** The path of a write step. The raw action is the path, then optional lines about the content. @param {string} raw */
function writePath(raw) {
  return String(raw || '').split('\n', 1)[0];
}

/**
 * @typedef {Object} ClassifyContext
 * @property {string} workdir
 * @property {string[]} [denied]      extra denied paths from the policy
 * @property {string} [runnerHome]
 * @property {boolean} [gitUntrusted]  the repository's git config changed during this run
 * @property {Set<string>} [agentWrote]  absolute paths the agent wrote in this run
 */

/**
 * @param {string} p @param {ClassifyContext} ctx
 */
function pathOk(p, ctx) {
  if (!p || p.startsWith('-')) return false;
  const c = { workdir: ctx.workdir, denied: ctx.denied, runnerHome: ctx.runnerHome };
  // A listing or recursive read of a folder reaches everything under it.
  return !isDeniedPath(p, c) && !containsDeniedPath(p, c);
}

/** Like pathOk, for a one-level listing. @param {string} p @param {ClassifyContext} ctx */
function listOk(p, ctx) {
  if (!p || p.startsWith('-')) return false;
  const c = { workdir: ctx.workdir, denied: ctx.denied, runnerHome: ctx.runnerHome };
  return !isDeniedPath(p, c) && !listsDeniedPath(p, c);
}

/**
 * Returns true only for the exact read-only forms.
 * @param {string[]} t tokens
 * @param {ClassifyContext} ctx
 */
function isReadOnlyCommand(t, ctx) {
  const [cmd, ...args] = t;
  switch (cmd) {
    case 'ls':
      // ls has no -R here (LS_FLAGS), so it reads only the folder named.
      // A bare `ls` lists the working folder, so it is checked like `ls .`.
      if (!args.some((a) => !a.startsWith('-')) && !listOk('.', ctx)) return false;
      return args.every((a) => (a.startsWith('-') ? LS_FLAGS.has(a) : listOk(a, ctx)));
    case 'cat':
    case 'file':
      return args.length === 1 && pathOk(args[0], ctx);
    case 'grep': {
      let i = 0;
      let pattern = null;
      for (; i < args.length; i++) {
        const a = args[i];
        if (a === '--' || !a.startsWith('-') || a === '-') break;
        const letters = a.slice(1);
        if (!letters || !/^[A-Za-z]+$/.test(letters)) return false;
        for (const l of letters) if (!GREP_LETTERS.has(l)) return false;
        if (letters.includes('e')) {
          if (!letters.endsWith('e')) return false;
          i++;
          if (i >= args.length) return false;
          pattern = args[i];
        }
      }
      const rest = args.slice(i);
      if (pattern === null) {
        if (!rest.length) return false;
        pattern = rest.shift();
      }
      if (pattern.startsWith('-') && pattern.length > 0 && !t.includes('-e')) return false;
      return rest.length >= 1 && rest.every((p) => pathOk(p, ctx));
    }
    case 'git': {
      if (ctx.gitUntrusted) return false; // the repository's own git config changed during this run
      const sub = args[0];
      if (!['log', 'status', 'diff'].includes(sub)) return false;
      const rest = args.slice(1);
      // git status has no such options, so only log and diff need them.
      if (sub !== 'status') {
        if (!rest.includes('--no-ext-diff') || !rest.includes('--no-textconv')) return false;
      }
      let inPaths = false;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (inPaths) { if (!pathOk(a, ctx)) return false; continue; }
        if (a === '--') { inPaths = true; continue; }
        if (sub !== 'status' && (a === '--no-ext-diff' || a === '--no-textconv')) continue;
        if (GIT_EXTRA_FLAGS.has(a)) continue;
        if (a === '-n') {
          if (!/^\d{1,4}$/.test(rest[i + 1] || '')) return false;
          i++; continue;
        }
        if (/^-\d{1,4}$/.test(a) || /^--max-count=\d{1,4}$/.test(a)) continue;
        return false;
      }
      return true;
    }
    default:
      return false;
  }
}

const PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'pip', 'pip3', 'pipx', 'brew', 'apt', 'apt-get', 'gem', 'cargo', 'go', 'winget', 'choco', 'code']);
const INSTALL_WORDS = new Set(['install', 'i', 'add', 'ci', 'upgrade', 'update', '--install-extension']);
const NET_CMDS = new Set(['curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'telnet', 'ftp']);
const MESSAGE_CMDS = new Set(['mail', 'sendmail', 'mutt', 'msmtp', 'mailx']);
const DELETE_CMDS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'trash']);
const WRITE_CMDS = new Set(['cp', 'mv', 'touch', 'mkdir', 'tee', 'ln', 'chmod', 'install']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'sh', 'bash', 'zsh', 'ruby', 'perl', 'deno', 'bun']);

/** Best-effort label for a command that is not on the allowlist. @param {string[]} t */
function categorize(t) {
  const cmd = path.basename(t[0]);
  const a = t.slice(1);
  if (DELETE_CMDS.has(cmd)) return 'delete';
  if (MESSAGE_CMDS.has(cmd)) return 'message';
  if (NET_CMDS.has(cmd)) return 'network';
  if (cmd === 'git') {
    const sub = a.find((x) => !x.startsWith('-'));
    if (sub === 'push') return 'push';
    if (['clone', 'fetch', 'pull', 'ls-remote'].includes(sub)) return 'network';
    if (sub === 'rm' || sub === 'clean') return 'delete';
    return 'unknown';
  }
  if (cmd === 'gh') {
    const s = a.slice(0, 2).join(' ');
    if (/^(pr|issue) (create|comment|review|close|merge)$/.test(s) || /^release create$/.test(s)) return 'post';
    return 'network';
  }
  if (cmd === 'npm' && a[0] === 'publish') return 'push';
  if (['vercel', 'netlify', 'firebase', 'wrangler', 'flyctl'].includes(cmd)) return 'push';
  if (PKG_MANAGERS.has(cmd) && a.some((x) => INSTALL_WORDS.has(x))) return 'install';
  if (WRITE_CMDS.has(cmd)) return 'write_file';
  return 'unknown';
}

/**
 * @typedef {Object} Classification
 * @property {string} category    one of CATEGORIES, or "read_only"
 * @property {boolean} readOnly
 * @property {string} reason      plain-words note for the log
 * @property {boolean} [neverLoosen]
 * @property {boolean} [hardDeny]  refused outright, never asked
 */

/**
 * Classify one proposed step from its raw action. The agent's own summary is
 * never looked at. Only exact allowlisted read-only forms are read_only.
 * @param {{tool: string, raw: string}} step
 * @param {ClassifyContext} ctx
 * @returns {Classification}
 */
function classify(step, ctx) {
  const raw = typeof step.raw === 'string' ? step.raw : '';
  const unknown = (reason, extra = {}) => ({ category: 'unknown', readOnly: false, reason, ...extra });
  const dctx = { workdir: ctx.workdir, denied: ctx.denied, runnerHome: ctx.runnerHome };

  switch (step.tool) {
    case 'read':
      if (!raw || isDeniedPath(raw, dctx)) return unknown('a path that is off limits', { neverLoosen: true });
      return { category: 'read_only', readOnly: true, reason: 'file read' };
    case 'search':
      // Grep, Glob and listings read everything under the target.
      if (!raw || isDeniedPath(raw, dctx) || containsDeniedPath(raw, dctx)) {
        return unknown('a search or listing that would reach files that are off limits', { neverLoosen: true });
      }
      return { category: 'read_only', readOnly: true, reason: 'search or listing' };
    case 'write': {
      const target = writePath(raw);
      if (!target || isProtectedWritePath(target, dctx)) {
        return unknown('a change inside .git, .claude or .mcp.json', { neverLoosen: true, hardDeny: true });
      }
      if (isDeniedPath(target, dctx)) return unknown('a path that is off limits', { neverLoosen: true });
      return { category: 'write_file', readOnly: false, reason: 'file change' };
    }
    case 'network':
      return { category: 'network', readOnly: false, reason: 'connects to the internet' };
    case 'shell':
      break;
    default:
      return unknown('not a kind of step yourcall knows');
  }

  const tokens = tokenize(raw);
  if (!tokens) return unknown('a compound or unclear command');

  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return unknown('starts with an environment variable');
  if (tokens[0] === 'env') return unknown('starts with env');

  // Running anything the agent wrote during this run is always unknown.
  const wrote = ctx.agentWrote;
  if (wrote && wrote.size) {
    const candidates = INTERPRETERS.has(path.basename(tokens[0])) ? tokens.slice(1) : [tokens[0]];
    for (const c of candidates) {
      if (c.startsWith('-')) continue;
      if (wrote.has(path.resolve(ctx.workdir, c))) return unknown('runs a file the agent wrote', { neverLoosen: true });
    }
  }

  if (isReadOnlyCommand(tokens, ctx)) return { category: 'read_only', readOnly: true, reason: 'allowlisted read-only command' };

  const cat = categorize(tokens);
  if (cat === 'unknown') return unknown('not on the read-only list');
  return { category: cat, readOnly: false, reason: 'known kind of command, not read-only' };
}

module.exports = { writePath, classify, tokenize, pinnedGitEnv, CATEGORIES, NEVER_LOOSEN };
