'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { layout, atomicWrite, mkdirPrivate } = require('../core/paths');
const { pinnedGitEnv } = require('../core/classify');
const { spawnAgent, scrubEnv, endTree } = require('../core/spawn');

const HOOK_SCRIPT = path.join(__dirname, 'claude-hook.js');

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
    case 'LS': return { tool: 'read', raw: String(i.path ?? '') };
    case 'Glob':
    case 'Grep': return { tool: 'read', raw: String(i.path ?? '.') };
    case 'Write':
    case 'Edit':
    case 'MultiEdit': return { tool: 'write', raw: String(i.file_path ?? '') };
    case 'NotebookEdit': return { tool: 'write', raw: String(i.notebook_path ?? '') };
    case 'WebFetch': return { tool: 'network', raw: String(i.url ?? '') };
    case 'WebSearch': return { tool: 'network', raw: String(i.query ?? '') };
    default: return { tool: 'other', raw: `${name} ${JSON.stringify(input ?? {})}` };
  }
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
      this.reason = 'runner-core cannot yet make sure Claude Code stops before every action, so it will not start it. The check is described in docs/SPIKE.md.';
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

  /** The settings file for one run: only the pre-tool hook, nothing else. */
  buildSettings(address, tokenFile) {
    const q = (s) => `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
    return {
      hooks: {
        PreToolUse: [{
          matcher: '*',
          hooks: [{ type: 'command', command: [q(process.execPath), q(HOOK_SCRIPT), q(address), q(tokenFile)].join(' '), timeout: 86400 }],
        }],
      },
      env: pinnedGitEnv(),
    };
  }

  /** Explicit flags, not provider defaults. */
  buildArgs(settingsFile) {
    return ['-p', '--output-format', 'stream-json', '--verbose', '--settings', settingsFile, '--permission-mode', 'default'];
  }

  /** @param {{runId: string, task: string, workdir: string, control: {address: string, tokenFile: string}, runDir: string}} a */
  start(a) {
    const files = layout(this.home).runFiles(a.runId);
    mkdirPrivate(files.dir);
    atomicWrite(files.settings, JSON.stringify(this.buildSettings(a.control.address, a.control.tokenFile), null, 2) + '\n');
    const env = scrubEnv(this.env, { authVar: 'ANTHROPIC_API_KEY', extra: pinnedGitEnv() });
    const token = fs.readFileSync(a.control.tokenFile, 'utf8').trim();
    this.child = spawnAgent({
      command: this.exe || this.command, args: this.buildArgs(files.settings), cwd: a.workdir, env,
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

module.exports = { ClaudeCodeAdapter, normalizeTool, Queue, HOOK_SCRIPT };
