'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Audit, readKey, pidAlive } = require('./audit');
const { ControlServer, newAddress } = require('./control');
const { Feed } = require('./feed');
const { Gate } = require('./gate');
const { createMasker, knownSecrets } = require('./mask');
const { atomicWrite, layout, mkdirPrivate, nextRunId } = require('./paths');
const policyLib = require('./policy');
const { clean, oneLine, visibleOneLine, displayName } = require('./sanitize');
const { writePath } = require('./classify');
const { endTree } = require('./spawn');
const msg = require('../text/messages');

class RunError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A request for a password or a code. Deliberately narrow: it looks for a
// request, not just the word.
const CREDENTIAL_ASK = [
  /\b(?:enter|type|paste|provide|give|share|send|tell me|what(?:'s| is))\b[^.?!\n]{0,40}\b(?:password|passcode|passphrase|verification code|security code|one[- ]time (?:code|password)|2fa code|api[ -]?key|access token|secret key|sign-?in code)\b/i,
  /\b(?:your|the)\s+(?:password|passcode|passphrase|verification code|security code|api[ -]?key|access token|secret key)\b[^.\n]{0,40}\?/i,
];
/** @param {string} text */
function asksForCredential(text) {
  return CREDENTIAL_ASK.some((re) => re.test(text));
}

/**
 * A shallow listing of a folder: path -> "size:mtime". Used to say which files
 * a half-finished step touched.
 * @param {string} dir @param {number} [limit]
 */
function snapshot(dir, limit = 5000) {
  /** @type {Map<string,string>} */ const out = new Map();
  const stack = [[dir, 0]];
  while (stack.length && out.size < limit) {
    const [d, depth] = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 6) stack.push([full, depth + 1]); continue; }
      try {
        const st = fs.statSync(full);
        out.set(path.relative(dir, full), `${st.size}:${st.mtimeMs}`);
      } catch { /* vanished */ }
    }
  }
  return out;
}

/** @param {Map<string,string>} a @param {Map<string,string>} b */
function changedFiles(a, b) {
  const out = [];
  for (const [k, v] of b) if (a.get(k) !== v) out.push(k);
  for (const k of a.keys()) if (!b.has(k)) out.push(k);
  return out.sort();
}

/**
 * One run: one task on one agent. Test seams are injected through `hooks`:
 *   prompt  { askGate(view), askChoice(text), confirm(text), cancel?() }
 *   audit   an already open Audit-like object (append, n, lastMac)
 *   exec    async (step) called after the answer is on disk and just before
 *           the step is released to the agent
 *   out     (text) screens and messages for the person
 *   onFeed  (entry) each feed line, for live display
 */
class Run {
  /**
   * @param {object} o
   * @param {string} o.home
   * @param {any} o.adapter
   * @param {string} o.task
   * @param {string} o.workdir
   * @param {{prompt?: any, audit?: any, exec?: Function, out?: Function, onFeed?: Function}} [o.hooks]
   * @param {Record<string,string|undefined>} [o.env]
   * @param {boolean} [o.interactive]
   * @param {boolean} [o.handleSignals]
   * @param {number} [o.stopGraceMs]
   * @param {string[]} [o.namedSecrets]
   * @param {ReturnType<typeof policyLib.defaultPolicy>} [o.policy]   skips the policy file checks (tests only)
   * @param {number} [o.declineLimit]
   */
  constructor(o) {
    this.o = o;
    this.hooks = o.hooks || {};
    this.out = this.hooks.out || (() => {});
    this.env = o.env || process.env;
    this.interactive = o.interactive ?? Boolean(this.hooks.prompt);
    this.stopGraceMs = o.stopGraceMs ?? 5000;
    this.stopping = false;
    this.stepsDone = 0;
    this.status = 'starting';
    this.agentPid = 0;
    this.l = layout(o.home);
    /** @type {Map<string, Map<string,string>>} */ this.stepBaselines = new Map();
    this.driftSeen = new Set();
    this.result = null;
    let resolveStop;
    this.stopSignal = new Promise((r) => { resolveStop = r; });
    this._resolveStop = resolveStop;
  }

  // ---- logging -----------------------------------------------------------

  /** Write an audit event (durable) and refresh state.json. */
  _log(event, fields = {}) {
    const n = this.audit.append(event, { run: this.runId, ...fields });
    this._writeState();
    return n;
  }

  _writeState() {
    if (!this.files) return;
    const state = {
      runId: this.runId, status: this.status, lastN: this.audit.n, lastMac: this.audit.lastMac,
      policyHash: this.policyHash || '', agentPid: this.agentPid || 0,
    };
    atomicWrite(this.files.state, JSON.stringify(state) + '\n');
  }

  _writeRunJson() {
    if (!this.files) return;
    const j = {
      runId: this.runId, pid: process.pid, socket: this.address || '', agentPid: this.agentPid || 0,
      status: this.status, startedAt: this.startedAt,
    };
    atomicWrite(this.files.runJson, JSON.stringify(j) + '\n');
  }

  _setStatus(status) {
    this.status = status;
    this._writeRunJson();
    this._writeState();
  }

  _feed(who, what, result, detail, echo = true) {
    this._echo = echo;
    try { return this.feed.append(who, what, result, detail); } finally { this._echo = true; }
  }

  // ---- start-up ----------------------------------------------------------

  /** Runs found "running" or "stopping" with a dead process are marked interrupted. */
  _markInterrupted() {
    let names = [];
    try { names = fs.readdirSync(this.l.runs); } catch { return; }
    for (const name of names) {
      const f = this.l.runFiles(name);
      let j;
      try { j = JSON.parse(fs.readFileSync(f.runJson, 'utf8')); } catch { continue; }
      if ((j.status === 'running' || j.status === 'stopping' || j.status === 'starting') && j.pid !== process.pid && !pidAlive(j.pid)) {
        this.audit.append('interrupted', { run: name, note: 'the run process was gone; nothing resumes without a person' });
        j.status = 'interrupted';
        atomicWrite(f.runJson, JSON.stringify(j) + '\n');
        try {
          const s = JSON.parse(fs.readFileSync(f.state, 'utf8'));
          s.status = 'interrupted';
          atomicWrite(f.state, JSON.stringify(s) + '\n');
        } catch { /* no state yet */ }
        if (j.agentPid) { try { process.kill(-j.agentPid, 'SIGKILL'); } catch { /* gone */ } }
      }
    }
  }

  /** Highest entry number any run's state.json says it wrote. */
  _knownTail() {
    let best = { n: 0, mac: '' };
    let names = [];
    try { names = fs.readdirSync(this.l.runs); } catch { return best; }
    for (const name of names) {
      try {
        const s = JSON.parse(fs.readFileSync(this.l.runFiles(name).state, 'utf8'));
        if (s.lastN > best.n) best = { n: s.lastN, mac: s.lastMac };
      } catch { /* none */ }
    }
    return best;
  }

  async _resolvePolicy() {
    if (this.o.policy) {
      this.policy = this.o.policy;
      this.policyHash = policyLib.hashPolicy(this.policy);
      return;
    }
    const inWorkdir = path.join(this.o.workdir, 'yourcall.policy.json');
    const source = fs.existsSync(inWorkdir) ? inWorkdir : fs.existsSync(this.l.policy) ? this.l.policy : null;
    this.policyFile = source;
    let candidate;
    try { candidate = source ? policyLib.loadFile(source) : policyLib.defaultPolicy(); } catch (e) {
      if (e instanceof policyLib.PolicyError) throw new RunError(`${e.message} The run did not start.`);
      throw e;
    }
    const hash = policyLib.hashPolicy(candidate);
    const confirmed = this.audit.lastConfirmedPolicyHash();
    if (hash !== confirmed) {
      let old = policyLib.defaultPolicy();
      try { old = policyLib.loadFile(this.l.policyConfirmed); } catch { /* use default */ }
      const diff = policyLib.diffPolicy(old, candidate);
      const text = [
        `The policy for this run (${visibleOneLine(source || 'built-in default')}) is not the one you last confirmed.`,
        ...(diff.length ? diff.map((d) => `  - ${visibleOneLine(d)}`) : ['  - (no visible difference in the settings)']),
        'Type yes to use it from now on.',
      ].join('\n');
      const ans = this.interactive && this.hooks.prompt ? await this.hooks.prompt.confirm(text) : 'no';
      if (ans !== 'yes') {
        this.audit.append('policy_rejected', { policy_hash: hash, source: source || 'default' });
        throw new RunError('The policy was not confirmed, so the run did not start.');
      }
      // A policy found in the project folder is input only. It is confirmed by hash
      // and used for this run; it is never copied over the policy in the data folder.
      if (source !== inWorkdir) {
        const pretty = JSON.stringify(candidate, null, 2) + '\n';
        atomicWrite(this.l.policy, pretty);
        atomicWrite(this.l.policyConfirmed, pretty);
      }
      this.audit.append('policy_confirmed', { policy_hash: hash, source: source || 'default', by: 'local-user', changes: diff });
    }
    this.policy = candidate;
    this.policyHash = hash;
  }

  /** A policy file changing on disk mid-run is ignored, but written down. */
  _checkDrift() {
    if (!this.policyFile) return;
    let h = 'unreadable';
    try { h = policyLib.hashPolicy(policyLib.loadFile(this.policyFile)); } catch { h = 'invalid'; }
    if (h !== this.policyHash && !this.driftSeen.has(h)) {
      this.driftSeen.add(h);
      this._log('policy_change_ignored', { policy_hash: h, active_hash: this.policyHash });
      this._feed('runner', 'The policy file changed during this run. The change is ignored until the next run', 'ok');
    }
  }

  // ---- the run -----------------------------------------------------------

  /** @returns {Promise<{runId: string, status: string, stepsDone: number}>} */
  async start() {
    const o = this.o;
    // Listen for Ctrl+C from the very beginning. A stop that arrives before the
    // run is ready is remembered and acted on before the agent starts.
    this._onSignal = () => { this.stop('Ctrl+C'); };
    if (o.handleSignals) {
      process.on('SIGINT', this._onSignal);
      process.on('SIGTERM', this._onSignal);
    }
    try {
      return await this._start();
    } finally {
      if (o.handleSignals) {
        process.removeListener('SIGINT', this._onSignal);
        process.removeListener('SIGTERM', this._onSignal);
      }
    }
  }

  async _start() {
    const o = this.o;
    if (!fs.existsSync(o.workdir)) throw new RunError(`The folder does not exist: ${o.workdir}`);
    let key;
    try { key = readKey(this.l.key); } catch { throw new RunError(msg.NEED_SETUP); }

    const info = await o.adapter.detect();
    if (!info) throw new RunError(msg.adapterRefused(o.adapter.id || 'agent', 'it did not pass its safety check.'));
    this.info = info;

    this.masker = createMasker(knownSecrets(this.env, { authVar: info.authVar, extra: o.namedSecrets }));
    mkdirPrivate(this.l.home);
    const tail = this._knownTail();
    this.ownsAudit = !this.hooks.audit;
    this.audit = this.hooks.audit || Audit.open(this.l, key, { knownLastN: tail.n, knownLastMac: tail.mac, masker: this.masker });
    try {
      return await this._run(info);
    } finally {
      if (this.ownsAudit) this.audit.close();
    }
  }

  async _run(info) {
    const o = this.o;
    const rec = this.audit.recovery || {};
    if (rec.partialTail) this.out('Note: the audit log ended in a half-written line. It was set aside and the log was repaired.');
    if (rec.cutOff) this.out('Warning: the audit log is shorter than a previous run recorded. Part of its end may be missing.');
    if (rec.tailMismatch) this.out('Warning: the end of the audit log does not match what a previous run recorded.');
    this._markInterrupted();
    await this._resolvePolicy();

    if (typeof o.adapter.preflight === 'function') {
      const pre = o.adapter.preflight(o.workdir);
      if (pre) {
        const ans = this.interactive && this.hooks.prompt ? await this.hooks.prompt.confirm(`${pre.confirm}\nType yes to go on.`) : 'no';
        this.audit.append('workdir_settings_' + (ans === 'yes' ? 'confirmed' : 'refused'), { note: oneLine(pre.confirm).slice(0, 200) });
        if (ans !== 'yes') throw new RunError('This folder has settings for the agent that were not confirmed, so the run did not start.');
      }
    }

    // The first-run text, the provider and the isolation line come before any run.
    if (!fs.existsSync(this.l.firstRunDone)) {
      this.out(msg.FIRST_RUN);
      try { fs.writeFileSync(this.l.firstRunDone, new Date().toISOString() + '\n', { mode: 0o600 }); } catch { /* not critical */ }
    }
    this.out(info.local ? msg.LOCAL_PROVIDER_LINE : msg.providerLine(info.provider));
    this.out(msg.ISOLATION_LINE);
    for (const l of this.policy.loosen) this.out(`Your policy asks less about: ${policyLib.describeLoosen(l)}`);
    this.audit.append('provider_shown', { provider: info.provider, local: Boolean(info.local), adapter: info.id });

    this.runId = nextRunId(this.l);
    this.files = this.l.runFiles(this.runId);
    mkdirPrivate(this.files.dir);
    this.startedAt = new Date().toISOString();
    this.feed = new Feed(this.files.feed, this.masker, { onEntry: (e) => { if (this._echo !== false && this.hooks.onFeed) this.hooks.onFeed(e); } });

    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(this.files.token, token + '\n', { mode: 0o600 });
    const addr = newAddress(this.runId);
    this.address = addr.address;
    this.control = new ControlServer({
      address: addr.address, dir: addr.dir, token,
      onStop: () => this.stop('a stop request'),
      onHook: (m) => (o.adapter.onHook ? o.adapter.onHook(m) : Promise.resolve({ decision: 'denied', reason: 'no hook handler' })),
    });
    await this.control.listen();

    this._setStatus('running');
    this._log('run_started', { adapter: info.id, workdir: o.workdir, task: oneLine(o.task).slice(0, 500), policy_hash: this.policyHash });
    this._feed('runner', 'Started the run', 'ok');

    this.gate = new Gate({
      policy: this.policy,
      where: { workdir: o.workdir, runnerHome: this.l.home },
      log: (e, f) => this._log(e, f),
      feed: (w, t, r, d) => this._feed(w, t, r, d),
      ask: (v) => this.hooks.prompt.askGate(v),
      askChoice: (t) => this.hooks.prompt.askChoice(t),
      masker: this.masker,
      interactive: this.interactive && Boolean(this.hooks.prompt),
      stopSignal: this.stopSignal,
      task: o.task,
      declineLimit: o.declineLimit,
    });

    // An adapter may start its agent only when the first event is pulled, so watch for the pid.
    this._pidTimer = setInterval(() => this._syncPid(), 50);
    this._pidTimer.unref();
    try {
      this.loopPromise = this._loop();
      await this.loopPromise;
      if (this.stopPromise) await this.stopPromise;
    } finally {
      clearInterval(this._pidTimer);
      this.control.close();
      this._writeRunJson();
    }
    return { runId: this.runId, status: this.status, stepsDone: this.stepsDone };
  }

  _syncPid() {
    const pid = this.o.adapter.agentPid || 0;
    if (pid && pid !== this.agentPid) { this.agentPid = pid; this._writeRunJson(); this._writeState(); }
  }

  async _loop() {
    const o = this.o;
    if (this.pendingStop) { await this.stop(this.pendingStop, { fromLoop: true }); return; }
    const iterator = o.adapter.start({
      runId: this.runId, task: o.task, workdir: o.workdir,
      control: { address: this.address, tokenFile: this.files.token }, allowedTools: [],
      home: this.l.home, runDir: this.files.dir, masker: this.masker,
    })[Symbol.asyncIterator]();
    this._syncPid();
    let finishedNormally = false;
    try {
      while (true) {
        const { value: ev, done } = await iterator.next();
        this._syncPid();
        if (done) break;
        if (this.stopping) break;
        const stop = await this._handle(ev);
        if (stop === 'end') { finishedNormally = true; break; }
        if (stop === 'halt') break;
      }
    } finally {
      if (typeof iterator.return === 'function') { try { await iterator.return(); } catch { /* ignore */ } }
    }
    if (!finishedNormally && !this.stopping && this.status === 'running') {
      this.out(msg.ENDED_EARLY);
      this._feed('runner', msg.ENDED_EARLY, 'failed', undefined, false);
      this._log('run_finished', { outcome: 'ended_early' });
      this._setStatus('failed');
    }
  }

  /** @returns {Promise<'end'|'halt'|undefined>} */
  async _handle(ev) {
    switch (ev && ev.type) {
      case 'say': return this._say(ev);
      case 'step_proposed': return this._proposed(ev);
      case 'step_done': return this._done(ev);
      case 'error': return this._error(ev);
      case 'finished': return this._finished(ev);
      default:
        this._feed('runner', 'The agent sent something yourcall does not understand. It was ignored', 'failed');
        return undefined;
    }
  }

  _say(ev) {
    const text = clean(ev.text);
    if (asksForCredential(text)) {
      this.out(msg.CREDENTIAL_WARNING);
      this._log('credential_request_blocked', { note: 'an agent message asked for a password or code and was dropped' });
      this._feed('runner', 'Blocked an agent request for a password or code', 'declined', undefined, false);
      return undefined;
    }
    const shown = this.masker.mask(text);
    if (ev.question) this.out(msg.unclearTask(this.o.task, this.masker.mask(clean(ev.question))));
    else this.out(msg.agentSays(shown));
    this._feed('agent', `Said: ${shown.slice(0, 200)}`, 'ok', { text: shown }, false);
    return undefined;
  }

  async _proposed(ev) {
    this._checkDrift();
    const step = { stepId: String(ev.stepId), tool: String(ev.tool || 'shell'), raw: typeof ev.raw === 'string' ? ev.raw : String(ev.raw ?? '') };
    const r = await this.gate.handle(step);
    if (r.bypass) return this._bypass(r.bypass);
    if (this.stopping) return 'halt';
    if (r.decision === 'approved') {
      if (r.category !== 'read_only') this.stepBaselines.set(step.stepId, snapshot(this.o.workdir));
      if (this.hooks.exec) await this.hooks.exec({ ...step, category: r.category });
      if (this.stopping) return 'halt';
      await this.o.adapter.release(step.stepId, 'approved');
      return undefined;
    }
    const why = r.by === 'policy' ? 'your policy does not allow this'
      : r.by === 'target-changed' ? 'the file changed while the person was deciding; read it again before proposing a change, and the person will be asked again'
        : 'a person declined';
    await this.o.adapter.release(step.stepId, 'denied', why);
    if (r.limit) {
      if (r.limit === 'change') this.out('Run stopped so you can start again with a new task.');
      await this.stop('declined 3 times: ' + r.limit, { fromLoop: true });
      return 'halt';
    }
    return undefined;
  }

  async _done(ev) {
    const v = this.gate.verifyDone({ stepId: String(ev.stepId), tool: ev.tool, raw: typeof ev.raw === 'string' ? ev.raw : String(ev.raw ?? '') });
    if (!v.ok) return this._bypass(v.reason);
    this.stepsDone++;
    this.stepBaselines.delete(String(ev.stepId));
    const shown = this.masker.mask(visibleOneLine(v.rec.tool === 'write' ? writePath(v.rec.raw) : v.rec.raw));
    this._feed('agent', msg.stepDone({ category: v.rec.category, raw: shown, tool: v.rec.tool }), ev.ok === false ? 'failed' : 'ok', { step: String(ev.stepId) });
    return undefined;
  }

  async _error(ev) {
    const what = this.masker.mask(clean(ev.what || ev.message || 'unknown problem'));
    const changed = (Array.isArray(ev.changed) ? ev.changed : []).map((c) => this.masker.mask(clean(c)));
    this.out(msg.errorLine(what, changed, ev.undo ? this.masker.mask(clean(ev.undo)) : ''));
    this._log('agent_error', { what: oneLine(what).slice(0, 300), recoverable: Boolean(ev.recoverable) });
    this._feed('runner', `Something went wrong: ${what}`, 'failed', { changed }, false);
    if (ev.recoverable) return undefined;
    this._setStatus('failed');
    this._log('run_finished', { outcome: 'error' });
    try { await this.o.adapter.cancel('error'); } catch { /* ignore */ }
    return 'halt';
  }

  _finished(ev) {
    const outcome = ev.outcome === 'gave_up' ? 'gave_up' : 'done';
    this.out(outcome === 'gave_up' ? msg.gaveUp(this.masker.mask(clean(ev.reason || ''))) : msg.FINISHED);
    this._feed('agent', outcome === 'gave_up' ? 'Stopped without finishing' : 'Finished', outcome === 'gave_up' ? 'failed' : 'ok', undefined, false);
    this._log('run_finished', { outcome });
    this._setStatus(outcome);
    return 'end';
  }

  async _bypass(reason) {
    this._log('gate_bypass', { reason });
    this.out(msg.gateBypass(reason));
    this._feed('runner', `Stopped: ${reason}`, 'stopped', undefined, false);
    await this.stop('gate bypass', { fromLoop: true, bypass: true });
    return 'halt';
  }

  // ---- stop --------------------------------------------------------------

  /**
   * The stop sequence: log stopping, cancel the agent, kill its tree if it is
   * still alive after the grace time, log stopped. Pending gates close as
   * declined and the gated step never runs.
   * @param {string} reason
   * @param {{fromLoop?: boolean, bypass?: boolean}} [opts]
   */
  stop(reason, opts = {}) {
    if (this.stopPromise) return this.stopPromise;
    if (!this.audit || !this.gate) { this.pendingStop = this.pendingStop || reason; return Promise.resolve(); } // not ready yet: remembered, acted on before the agent starts
    this.stopPromise = (async () => {
      this.stopping = true;
      this._setStatus('stopping');
      this._log('stopping', { reason });
      this.out(msg.STOPPING);
      this._resolveStop();
      if (this.hooks.prompt && this.hooks.prompt.cancel) this.hooks.prompt.cancel();
      this._syncPid();
      try { await Promise.race([this.o.adapter.cancel(reason), sleep(this.stopGraceMs)]); } catch { /* ignore */ }
      if (this.agentPid) await endTree(this.agentPid, { graceMs: this.stopGraceMs });
      if (!opts.fromLoop && this.loopPromise) await Promise.race([this.loopPromise, sleep(2000)]);

      const inFlight = this.gate.inFlight();
      const files = new Set();
      if (inFlight.length) {
        const now = snapshot(this.o.workdir);
        for (const s of inFlight) {
          if (s.tool === 'write') files.add(writePath(s.raw));
          const base = this.stepBaselines.get(s.stepId);
          if (base) for (const f of changedFiles(base, now)) files.add(f);
        }
        const list = [...files].map((f) => displayName(this.masker.mask(f))).sort();
        this.out(msg.interruptedStep(list));
        this._feed('runner', 'A step was interrupted and may be half done', 'stopped', { files: list }, false);
      }
      const list = [...files].map((f) => displayName(this.masker.mask(f))).sort();
      this._log('stopped', { steps_done: this.stepsDone, half_done: list, reason: opts.bypass ? 'gate_bypass' : reason });
      this._setStatus('stopped');
      this.out(msg.stopped(this.stepsDone, list));
      this.out(msg.DETACHED_NOTE);
      this._feed('runner', `Stopped after ${this.stepsDone} steps`, 'stopped', undefined, false);
    })();
    return this.stopPromise;
  }
}

module.exports = { Run, RunError, asksForCredential, snapshot };
