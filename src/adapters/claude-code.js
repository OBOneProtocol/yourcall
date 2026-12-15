'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { layout, atomicWrite, mkdirPrivate } = require('../core/paths');
const { oneLine } = require('../core/sanitize');
const { pinnedGitEnv } = require('../core/classify');
const { spawnAgent, scrubEnv, endTree } = require('../core/spawn');

const HOOK_SCRIPT = path.join(__dirname, 'claude-hook.js');
// The hook gives up (and refuses) after this long. Gates wait as long as a person needs, up to a day.
const HOOK_TOTAL_MS = 86_300_000;

/** A tiny async queue: push from anywhere, pull with for await. */
class Queue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; }
  push(v) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false }); else this.items.push(v);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
      return: () => { this.close(); return Promise.resolve({ value: undefined, done: true }); },
    };
  }
}

/**
 * Turn one of the agent's tool calls into {tool, raw}. The tool name comes
 * from the agent runtime, not from anything the agent wrote as a summary.
 * @param {string} name @param {any} input
 * @returns {{tool: string, raw: string}}
 */
function normalizeTool(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'Bash': return { tool: 'shell', raw: String(i.command ?? '') };
    case 'Read': return { tool: 'read', raw: String(i.file_path ?? '') };
    case 'NotebookRead': return { tool: 'read', raw: String(i.notebook_path ?? '') };
    // Listings and searches read everything under their target.
    case 'LS': return { tool: 'search', raw: String(i.path ?? '.') };
    case 'Grep': return { tool: 'search', raw: String(i.path ?? '.') };
    case 'Glob': return { tool: 'search', raw: globTarget(i) };
    case 'Write': return { tool: 'write', raw: writeRaw(String(i.file_path ?? ''), 'content', hashOf(i.content ?? ''), `${Buffer.byteLength(String(i.content ?? ''))} bytes, ${String(i.content ?? '').split('\n').length} lines`) };
    case 'Edit': return { tool: 'write', raw: editRaw(i.file_path, [{ old_string: i.old_string, new_string: i.new_string, replace_all: i.replace_all }]) };
    case 'MultiEdit': return { tool: 'write', raw: editRaw(i.file_path, Array.isArray(i.edits) ? i.edits : []) };
    case 'NotebookEdit': return { tool: 'write', raw: writeRaw(String(i.notebook_path ?? ''), 'edit', hashOf(i), 'notebook cell change') };
    case 'WebFetch': return { tool: 'network', raw: String(i.url ?? '') };
    case 'WebSearch': return { tool: 'network', raw: String(i.query ?? '') };
    default: return { tool: 'other', raw: `${name} ${JSON.stringify(input ?? {})}` };
  }
}

/** @param {unknown} v */
function hashOf(v) {
  return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

/**
 * The raw action for a file change: the path, then a line that binds the approval
 * to the content, then a short summary. All of it is hashed with the action.
 * @param {string} p @param {string} kind @param {string} hash @param {string} summary
 */
function writeRaw(p, kind, hash, summary) {
  return `${p}\n${kind} sha256:${hash.slice(0, 32)}\n${summary}`;
}

/** @param {string} p @param {any[]} edits */
function editRaw(p, edits) {
  const removes = edits.reduce((n, e) => n + String((e && e.old_string) ?? '').length, 0);
  const adds = edits.reduce((n, e) => n + String((e && e.new_string) ?? '').length, 0);
  const first = edits[0] || {};
  const cut = (x) => oneLine(String(x ?? '')).slice(0, 60);
  const preview = `first change: "${cut(first.old_string)}" -> "${cut(first.new_string)}"`;
  return writeRaw(String(p ?? ''), 'edit', hashOf(edits), `${edits.length} change${edits.length === 1 ? '' : 's'}, removes ${removes} characters, adds ${adds}; ${preview}`);
}

/** A glob pattern that is an absolute path reads from where the pattern starts, not from `path`. @param {any} i */
function globTarget(i) {
  const pat = String(i.pattern ?? '');
  const base = String(i.path ?? '.');
  const segs = pat.split(/[\\/]/);
  let firstWild = segs.findIndex((seg) => /[*?[{]/.test(seg));
  if (firstWild === -1) firstWild = segs.length;
  // A ".." the pattern itself expands ({..,x}) or that comes after a wildcard
  // climbs to a folder that can't be known here. The target becomes the
  // filesystem root, which always counts as reaching denied paths and asks.
  if (segs.some((seg, n) => seg.includes('..') && (seg !== '..' || n >= firstWild))) return path.parse(path.resolve(base)).root;
  if (path.isAbsolute(pat) || pat.startsWith('~')) {
    const cut = pat.search(/[*?[{]/);
    const prefix = cut === -1 ? pat : pat.slice(0, cut);
    return prefix.endsWith('/') ? prefix : path.dirname(prefix);
  }
  // A ".." before the first wildcard climbs out of `path` to a known folder.
  if (segs.slice(0, firstWild).includes('..')) return path.resolve(base, segs.slice(0, firstWild).join('/') || '.');
  return base;
}

/** @param {string} name @param {any} input */
function fallbackKey(name, input) {
  return 'k-' + crypto.createHash('sha256').update(name + '\n' + JSON.stringify(input ?? {})).digest('hex');
}

/**
 * Claude Code through its pre-tool hook. Built against the documented hook
 * behavior and kept behind detect(): it refuses to be used until the manual
 * spike in docs/SPIKE.md has been run and recorded.
 */
class ClaudeCodeAdapter {
  /** @param {{home: string, env?: Record<string,string|undefined>, command?: string}} o */
  constructor(o) {
    this.id = 'claude-code';
    this.home = o.home;
    this.env = o.env || process.env;
    this.command = o.command || 'claude';
    this.reason = '';
    this.agentPid = 0;
    this.cancelled = false;
    this.child = null;
    this.queue = new Queue();
    this.pending = new Map(); // stepId -> deferred decision
    this.byToolUse = new Map(); // tool_use_id or fallback key -> {stepId, ...}
    this.toolUses = new Map(); // tool_use_id -> {tool, raw}
    this.counter = 0;
    this.decisions = new Map(); // stepId -> 'approved' | 'denied'
    this.sawResult = false;
  }

  spikeFile() { return path.join(layout(this.home).adapters, 'claude-code.spike.json'); }

  /** @returns {string|null} the executable, searched on PATH */
  _find() {
    if (this.command.includes(path.sep)) return fs.existsSync(this.command) ? this.command : null;
    const exts = process.platform === 'win32' ? (this.env.PATHEXT || '.EXE;.CMD').split(';') : [''];
    for (const dir of (this.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of exts) {
        const p = path.join(dir, this.command + ext);
        try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
      }
    }
    return null;
  }

  /** The installed version, or "". @param {string|null} [exe] */
  installedVersion(exe = this._find()) {
    if (!exe) return '';
    try {
      const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10000, env: scrubEnv(this.env), stdio: ['ignore', 'pipe', 'ignore'] });
      return (/\d+\.\d+\.\d+/.exec(out) || [''])[0];
    } catch { return ''; }
  }

  /**
   * Null unless Claude Code is installed AND the pause-before-tool check
   * (docs/SPIKE.md) was recorded for this exact version. The reason is in
   * this.reason, in plain words.
   */
  async detect() {
    const exe = this._find();
    if (!exe) {
      this.reason = 'Claude Code was not found on this computer. Install it, run it once to sign in, then try again.';
      return null;
    }
    const version = this.installedVersion(exe);
    if (!version) {
      this.reason = 'Claude Code was found but did not report its version.';
      return null;
    }
    let spike = null;
    try { spike = JSON.parse(fs.readFileSync(this.spikeFile(), 'utf8')); } catch { /* none */ }
    if (!spike || spike.pause_before_tool_verified !== true) {
      this.reason = 'yourcall cannot yet make sure Claude Code stops before every action, so it will not start it. The check is described in docs/SPIKE.md.';
      return null;
    }
    if (spike.version !== version) {
      this.reason = `The stop-before-every-action check was done for Claude Code ${spike.version}, but ${version} is installed. Run the check again (docs/SPIKE.md).`;
      return null;
    }
    this.exe = exe;
    this.reason = '';
    return { id: 'claude-code', version, provider: 'Anthropic', local: false, authVar: 'ANTHROPIC_API_KEY' };
  }

  /**
   * The command the agent runs before each tool call. Any failure to start or
   * any non-zero exit becomes exit code 2, which blocks the call.
   */
  hookCommand(address, tokenFile) {
    const q = (x) => `"${String(x).replace(/(["\\$`])/g, '\\$1')}"`;
    const call = [q(process.execPath), q(HOOK_SCRIPT), q(address), q(tokenFile), String(HOOK_TOTAL_MS)].join(' ');
    return process.platform === 'win32' ? `${call} || exit /b 2` : `${call} || exit 2`;
  }

  /** The settings file for one run: only the pre-tool hook, nothing else. */
  buildSettings(address, tokenFile) {
    return {
      hooks: {
        PreToolUse: [{
          matcher: '*',
          // The settings timeout is longer than the hook's own, so the hook always gives up (and refuses) first.
          hooks: [{ type: 'command', command: this.hookCommand(address, tokenFile), timeout: Math.ceil(HOOK_TOTAL_MS / 1000) + 60 }],
        }],
      },
      env: pinnedGitEnv(),
    };
  }

  /**
   * Explicit flags, not provider defaults. Settings sources are limited to the
   * generated file, and only an empty MCP configuration is allowed, so a cloned
   * repository's .claude settings and .mcp.json cannot add hooks, key helpers
   * or tool servers. UNVERIFIED until the spike (docs/SPIKE.md, check F).
   */
  buildArgs(settingsFile, mcpFile) {
    return [
      '-p', '--output-format', 'stream-json', '--verbose', '--settings', settingsFile,
      '--setting-sources', '', '--strict-mcp-config', '--mcp-config', mcpFile,
      '--permission-mode', 'default',
    ];
  }

  /**
   * Called before a run. A folder with Claude Code settings or an MCP file of its own
   * needs the person's plain-words confirmation.
   * @param {string} workdir
   * @returns {{confirm: string}|null}
   */
  preflight(workdir) {
    const found = [];
    if (fs.existsSync(path.join(workdir, '.claude'))) found.push('.claude');
    if (fs.existsSync(path.join(workdir, '.mcp.json'))) found.push('.mcp.json');
    if (!found.length) return null;
    return {
      confirm: `This folder has settings of its own for Claude Code (${found.join(', ')}). Files like these can make the agent run programs or connect to other services. yourcall tells Claude Code to ignore them, but that has not been confirmed for your version yet, so if the instruction is ignored they could run things yourcall does not control. Only go on if you trust everything in this folder.`,
    };
  }

  /** @param {{runId: string, task: string, workdir: string, control: {address: string, tokenFile: string}, runDir: string}} a */
  start(a) {
    const files = layout(this.home).runFiles(a.runId);
    mkdirPrivate(files.dir);
    atomicWrite(files.settings, JSON.stringify(this.buildSettings(a.control.address, a.control.tokenFile), null, 2) + '\n');
    const mcpFile = path.join(files.dir, 'agent-mcp.json');
    atomicWrite(mcpFile, JSON.stringify({ mcpServers: {} }) + '\n');
    const env = scrubEnv(this.env, { authVar: 'ANTHROPIC_API_KEY', extra: pinnedGitEnv() });
    const token = fs.readFileSync(a.control.tokenFile, 'utf8').trim();
    this.child = spawnAgent({
      command: this.exe || this.command, args: this.buildArgs(files.settings, mcpFile), cwd: a.workdir, env,
      forbid: [a.control.address, token],
    });
    this.agentPid = this.child.pid || 0;
    // The task goes in on stdin, so it is not in the process list.
    this.child.stdin.on('error', () => {});
    this.child.stdin.end(a.task);
    let buf = '';
    let errTail = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); this.parseLine(line); }
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-500); });
    this.child.on('error', (e) => {
      this.queue.push({ type: 'error', message: `The agent could not be started (${e.code || e.message})`, recoverable: false });
      this.queue.close();
    });
    this.child.on('close', (code) => {
      if (buf.trim()) this.parseLine(buf);
      if (!this.sawResult && !this.cancelled) {
        this.queue.push({ type: 'error', message: `The agent process ended unexpectedly (exit code ${code}). ${errTail.trim()}`, recoverable: false });
      }
      this.queue.close();
    });
    return this.queue;
  }

  /** Read one line of the agent's stream-json output. @param {string} line */
  parseLine(line) {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) {
      for (const c of m.message.content) {
        if (c.type === 'text' && c.text) this.queue.push({ type: 'say', text: c.text });
        else if (c.type === 'tool_use') this.toolUses.set(c.id, { name: c.name, input: c.input, ...normalizeTool(c.name, c.input) });
      }
    } else if (m.type === 'user' && m.message && Array.isArray(m.message.content)) {
      for (const c of m.message.content) {
        if (c.type !== 'tool_result') continue;
        const use = this.toolUses.get(c.tool_use_id);
        const hooked = this.byToolUse.get(c.tool_use_id) || (use && this.byToolUse.get(fallbackKey(use.name, use.input)));
        // A refused call comes back as an error result. That is expected and not a step.
        // If a refused call somehow succeeded, it is reported so the core treats it as a bypass.
        if (hooked && this.decisions.get(hooked.stepId) === 'denied' && c.is_error) continue;
        // No matching hook call means the tool ran without our pause: the core treats that as a bypass.
        this.queue.push({
          type: 'step_done', stepId: hooked ? hooked.stepId : `unproposed-${c.tool_use_id}`,
          tool: use ? use.tool : 'other', raw: use ? use.raw : '', ok: !c.is_error,
        });
      }
    } else if (m.type === 'result') {
      this.sawResult = true;
      if (m.is_error) this.queue.push({ type: 'finished', outcome: 'gave_up', reason: String(m.result || m.subtype || 'the agent reported an error') });
      else this.queue.push({ type: 'finished', outcome: 'done' });
      this.queue.close();
    }
  }

  /**
   * Called by the control socket when the hook script asks about a tool call.
   * @param {{input: {tool_name: string, tool_input: any, tool_use_id?: string}}} m
   * @returns {Promise<{decision: string, reason?: string}>}
   */
  onHook(m) {
    const input = (m && m.input) || {};
    if (this.cancelled) return Promise.resolve({ decision: 'denied', reason: 'the run is stopping' });
    const { tool, raw } = normalizeTool(input.tool_name, input.tool_input);
    const stepId = `s-${++this.counter}`;
    const key = input.tool_use_id || fallbackKey(input.tool_name, input.tool_input);
    this.byToolUse.set(key, { stepId });
    let resolve;
    const p = new Promise((r) => { resolve = r; });
    this.pending.set(stepId, resolve);
    this.queue.push({ type: 'step_proposed', stepId, tool, raw });
    return p;
  }

  /** @param {string} stepId @param {'approved'|'denied'} decision @param {string} [reason] */
  async release(stepId, decision, reason) {
    const r = this.pending.get(stepId);
    this.decisions.set(stepId, decision);
    if (r) { this.pending.delete(stepId); r({ decision, reason: reason || (decision === 'denied' ? 'a person declined' : '') }); }
  }

  /** End the agent's whole process tree; resolves when it is gone. @param {string} reason */
  async cancel(reason) {
    this.cancelled = true;
    for (const [id, r] of this.pending) { r({ decision: 'denied', reason: 'the run is stopping' }); this.pending.delete(id); }
    if (this.agentPid) await endTree(this.agentPid, { graceMs: 5000 });
    this.queue.close();
  }

  async snapshot() { return { adapter: 'claude-code' }; }
}

module.exports = { HOOK_TOTAL_MS, ClaudeCodeAdapter, normalizeTool, Queue, HOOK_SCRIPT };
