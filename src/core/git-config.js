'use strict';

// Whether the repository around a folder may run its own programs when git
// reads it. pinnedGitEnv (classify.js) turns off hooks and the file monitor,
// but a repository's config can name other programs that read-only commands
// still start: a clean filter runs during `git status`, gpg runs for a log that
// shows signatures, and an include can pull in any of these from another file.
// Those names are the repository's own (filter.<name>.clean), so they cannot be
// pinned off ahead of time. This reads the repository's config files without
// running git and reports whether any such setting is present.
//
// Only the repository's own files are read: its config, the worktree's
// config.worktree, and .gitmodules (a submodule is another repository with its
// own config, which `git status` also visits). The user's global config is
// theirs, not the agent's or the repository's, and stays trusted.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Settings that make a read-only git command start a program, as
 * section[.subsection].key, lower-cased (subsection names are ignored).
 */
// A line this parser cannot read the way git would counts as unsafe.
const UNPARSED = '!unparsed';

const RUNS_A_PROGRAM = [
  /^!unparsed$/,
  /^filter\./,
  /^include\./, /^includeif\./,
  /^diff\.(.+\.)?(command|textconv)$/, /^diff\.external$/,
  /^merge\..+\.driver$/,
  /^core\.(pager|editor|sshcommand|askpass|gitproxy|alternaterefscommand|worktree)$/,
  /^gpg\./, /^log\.showsignature$/,
  /^status\.submodulesummary$/, /^submodule\./,
];

/**
 * The .git entry that governs `dir`: the nearest one at or above it.
 * @param {string} dir
 * @returns {{top: string, gitDir: string, commonDir: string} | null}
 */
function findRepository(dir) {
  let d = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(d, '.git');
    let st = null;
    try { st = fs.statSync(dotGit); } catch { /* keep looking */ }
    if (st && st.isDirectory()) return { top: d, gitDir: dotGit, commonDir: dotGit };
    if (st && st.isFile()) {
      // A worktree or submodule: ".git" is a file naming the real git folder.
      let text = '';
      try { text = fs.readFileSync(dotGit, 'utf8'); } catch { return { top: d, gitDir: '', commonDir: '' }; }
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
      if (!m) return { top: d, gitDir: '', commonDir: '' };
      const gitDir = path.resolve(d, m[1]);
      let commonDir = gitDir;
      try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); } catch { /* not a linked worktree */ }
      return { top: d, gitDir, commonDir };
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/**
 * The keys a git config file sets, as section[.subsection].key, lower-cased.
 * @param {string} text
 * @returns {string[]}
 */
function configKeys(text) {
  const keys = [];
  let section = '';
  const header = /^\[\s*([^\]\s"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/;
  // git continues a value line that ends in an unescaped backslash, but not a
  // comment or an escaped backslash. Telling those apart here is where a
  // header can hide, so any line that ends in a backslash fails closed;
  // real configs almost never use one.
  if (/\\(\r\n|\r|\n|$)/.test(text)) keys.push(UNPARSED);
  // git ends a line only at LF or CRLF; a lone CR stays inside the line, so a
  // comment or value runs on past it. Splitting there would read a different
  // section than git does, so a lone CR fails closed too.
  if (/\r(?!\n)/.test(text)) keys.push(UNPARSED);
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    let rest = line.trim();
    // git reads any number of section headers on one line, each followed by
    // at most one key. Read them all; anything else fails closed.
    while (rest.startsWith('[')) {
      const head = header.exec(rest);
      if (!head) { keys.push(UNPARSED); rest = ''; break; }
      section = head[1].toLowerCase() + (head[2] !== undefined ? '.' + head[2].toLowerCase() : '');
      rest = rest.slice(head[0].length).trim();
    }
    if (!rest || rest.startsWith('#') || rest.startsWith(';')) continue;
    const k = /^([A-Za-z][A-Za-z0-9-]*)\s*(=|$)/.exec(rest);
    if (k && section) keys.push(`${section}.${k[1].toLowerCase()}`);
    else keys.push(UNPARSED);
  }
  return keys;
}

/**
 * @param {string} workdir
 * @returns {{hash: string, safe: boolean, reason: string}}
 *   hash changes whenever any of the files read changes; safe is false when a
 *   setting there can make a read-only git command start a program
 */
function gitConfigState(workdir) {
  const repo = findRepository(workdir);
  if (!repo) return { hash: '', safe: true, reason: '' };
  if (!repo.gitDir) return { hash: 'unreadable', safe: false, reason: 'the .git file could not be read' };
  const files = [...new Set([
    path.join(repo.commonDir, 'config'),
    path.join(repo.gitDir, 'config.worktree'),
    path.join(repo.top, '.gitmodules'),
  ])];
  const h = crypto.createHash('sha256');
  let safe = true;
  let reason = '';
  for (const f of files) {
    let text = null;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) {
      if (!(e && e.code === 'ENOENT')) { safe = false; reason = reason || `${path.basename(f)} could not be read`; }
    }
    h.update(f + '\0' + (text === null ? '\u0001missing' : text) + '\0');
    if (text === null) continue;
    if (path.basename(f) === '.gitmodules') {
      if (safe) { safe = false; reason = 'the repository has submodules'; }
      continue;
    }
    const bad = configKeys(text).find((k) => RUNS_A_PROGRAM.some((re) => re.test(k)));
    if (bad && safe) { safe = false; reason = `the repository config sets ${bad}`; }
  }
  return { hash: h.digest('hex'), safe, reason };
}

module.exports = { gitConfigState, configKeys, findRepository };
