'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { classify, writePath } = require('./classify');
const { gitConfigState } = require('./git-config');
const { matchLoosen } = require('./policy');
const { oneLine, visible, visibleOneLine } = require('./sanitize');
const msg = require('../text/messages');

/** @param {string} tool @param {string} raw */
function actionHash(tool, raw) {
  return crypto.createHash('sha256').update(String(tool)).update('\n').update(String(raw)).digest('hex');
}

/**
 * Decides, for each proposed step, whether it may be released. A step that
 * needs a person is not released until a person answers. An approval is tied
 * to the step id and the hash of the exact action, and is used once.
 */
class Gate {
  /**
   * @param {object} o
   * @param {ReturnType<import('./policy').defaultPolicy>} o.policy
   * @param {{workdir: string, runnerHome?: string}} o.where
   * @param {(event: string, fields?: object) => void} o.log          durable audit write
   * @param {(who: string, what: string, result: string, detail?: object) => void} o.feed
   * @param {(view: object) => Promise<string>} o.ask                 resolves 'yes' or 'no'
   * @param {(text: string) => Promise<string>} o.askChoice           resolves continue, change or stop
   * @param {{mask: (s: string) => string, containsSecret: (s: string) => boolean}} o.masker
   * @param {boolean} o.interactive
   * @param {Promise<void>} o.stopSignal                               resolves when the run is stopping
   * @param {string} o.task
   * @param {number} [o.declineLimit]
   */
  constructor(o) {
    this.o = o;
    this.declineLimit = o.declineLimit ?? 3;
    this.declines = 0;
    /** @type {Set<string>} */ this.seen = new Set();
    /** @type {Map<string, {hash: string, tool: string, raw: string, category: string}>} */ this.released = new Map();
    /** @type {Set<string>} absolute paths the agent wrote during this run */ this.agentWrote = new Set();
    this.pendingCount = 0;
    const git = gitConfigState(o.where.workdir);
    this.gitConfigHash = git.hash;
    // A repository whose own config can start a program (a filter driver, an
    // include, submodules) never gets git as read-only in this run.
    this.gitUntrusted = !git.safe;
    if (!git.safe) o.log('git_config_untrusted', { note: git.reason });
  }

  /** Once the repository's git config changes during a run, git is no longer treated as read-only. */
  _checkGitConfig() {
    if (this.gitUntrusted) return;
    const git = gitConfigState(this.o.where.workdir);
    if (git.hash !== this.gitConfigHash || !git.safe) {
      this.gitUntrusted = true;
      this.o.log('git_config_changed', { note: 'git commands are no longer treated as read-only for the rest of this run' });
      this.o.feed('runner', 'The repository git settings changed during this run, so git commands now ask first', 'ok');
    }
  }

  /** @param {string} tool @param {string} raw */
  _outside(tool, raw) {
    if (!['write', 'read', 'search'].includes(tool)) return false;
    const rel = path.relative(this.o.where.workdir, path.resolve(this.o.where.workdir, writePath(raw)));
    return rel.startsWith('..') || path.isAbsolute(rel);
  }

  /**
   * What a file step's target holds right now, so an answer can be checked
   * against the file the person was shown. Null for steps with no single file.
   * @param {string} tool @param {string} raw
   */
  _targetState(tool, raw) {
    if (tool !== 'write') return null;
    const file = path.resolve(this.o.where.workdir, writePath(raw));
    try {
      return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch (e) {
      return e && e.code === 'ENOENT' ? 'absent' : 'unreadable';
    }
  }

  _ctx() {
    return {
      workdir: this.o.where.workdir,
      denied: this.o.policy.paths_denied,
      runnerHome: this.o.where.runnerHome,
      agentWrote: this.agentWrote,
      gitUntrusted: this.gitUntrusted,
    };
  }

  /**
   * @param {{stepId: string, tool: string, raw: string}} step
   * @returns {Promise<{decision: 'approved'|'denied', category: string, by: string, limit?: string, bypass?: string}>}
   */
  async handle(step) {
    const { log, feed, masker } = this.o;
    const stepId = String(step.stepId);
    const tool = String(step.tool || 'shell');
    const raw = typeof step.raw === 'string' ? step.raw : String(step.raw ?? '');
    if (this.seen.has(stepId)) return { decision: 'denied', category: 'unknown', by: 'runner', bypass: `step ${stepId} was proposed twice` };
    this.seen.add(stepId);

    const hash = actionHash(tool, raw);
    this._checkGitConfig();
    const cls = classify({ tool, raw }, this._ctx());
    const shownRaw = masker.mask(visible(raw));
    const flatRaw = visibleOneLine(shownRaw);
    const base = { step: stepId, action_hash: hash, category: cls.category, action: flatRaw.slice(0, 500) };

    const release = (by) => {
      this.released.set(stepId, { hash, tool, raw, category: cls.category });
      return { decision: /** @type {const} */ ('approved'), category: cls.category, by };
    };

    if (cls.hardDeny) {
      log('gate_policy_denied', { ...base, note: 'protected path' });
      feed('runner', `Refused: the agent tried to change a protected file (${visibleOneLine(writePath(shownRaw))})`, 'declined');
      return { decision: 'denied', category: cls.category, by: 'protected-path' };
    }

    if (cls.readOnly) return release('allowlist');

    const loose = matchLoosen(this.o.policy, { tool, raw, workdir: this.o.where.workdir }, cls);
    if (loose) {
      log('gate_loosened', { ...base, loosened_by: loose });
      return release('policy-loosen');
    }

    if (this.o.policy.gates[cls.category] === 'deny') {
      log('gate_policy_denied', base);
      feed('runner', `Blocked by your policy: ${flatRaw}`, 'declined');
      return { decision: 'denied', category: cls.category, by: 'policy' };
    }

    // The gate is shown (and durable) before anything is asked.
    log('gate_shown', base);
    const targetBefore = this._targetState(tool, raw);
    feed('person', msg.askedTo({ raw: tool === 'write' ? writePath(shownRaw) : flatRaw, tool }), 'waiting');
    const d = msg.describe({ category: cls.category, raw: shownRaw, tool, outside: this._outside(tool, raw) });
    const view = { ...d, category: cls.category, raw: flatRaw, secret: masker.containsSecret(raw), stepId };

    let answer = 'no';
    let by = 'local-user';
    if (!this.o.interactive) {
      by = 'no-terminal';
    } else {
      this.pendingCount++;
      try {
        const r = await Promise.race([
          this.o.ask(view).then((a) => (a === 'yes' ? 'yes' : 'no')),
          this.o.stopSignal.then(() => 'stop'),
        ]);
        if (r === 'stop') by = 'stop';
        else answer = r;
      } finally {
        this.pendingCount--;
      }
    }
    log('gate_answered', { ...base, answer, by });

    if (answer === 'yes') {
      // A yes covers the file as it was when the question was shown. If it
      // changed while the question waited, the person never saw what the step
      // would now change, so the step is refused and the agent has to look again.
      const targetAfter = this._targetState(tool, raw);
      if (targetBefore !== targetAfter || targetAfter === 'unreadable') {
        log('gate_target_changed', { ...base, note: 'the file changed while the question was waiting' });
        feed('runner', msg.targetChanged(visibleOneLine(writePath(shownRaw))), 'declined');
        return { decision: 'denied', category: cls.category, by: 'target-changed' };
      }
      feed('person', 'You said yes', 'ok');
      return release(by);
    }
    feed('person', by === 'stop' ? 'Closed this question because you stopped the run' : by === 'no-terminal' ? 'No terminal to ask on, so this step was declined' : 'You said no', 'declined');
    const result = { decision: /** @type {const} */ ('denied'), category: cls.category, by };
    if (by === 'stop') return result;
    this.declines++;
    if (this.declines >= this.declineLimit) {
      const choice = this.o.interactive ? await this.o.askChoice(msg.declineLimit(this.o.task)) : 'stop';
      log('decline_limit', { declines: this.declines, choice });
      if (choice === 'continue') this.declines = 0;
      else return { ...result, limit: choice === 'change' ? 'change' : 'stop' };
    }
    return result;
  }

  /**
   * Check a finished step against what was released. Single use.
   * @param {{stepId: string, tool?: string, raw: string}} step
   * @returns {{ok: true, rec: {tool: string, raw: string, category: string}} | {ok: false, reason: string}}
   */
  verifyDone(step) {
    const stepId = String(step.stepId);
    const rec = this.released.get(stepId);
    if (!rec) {
      return { ok: false, reason: this.seen.has(stepId) ? `step ${stepId} finished but was never released` : `step ${stepId} finished but was never proposed` };
    }
    this.released.delete(stepId); // used once
    const h = actionHash(step.tool || rec.tool, typeof step.raw === 'string' ? step.raw : String(step.raw ?? ''));
    if (h !== rec.hash) return { ok: false, reason: `step ${stepId} ran an action that differs from the one that was approved` };
    if (rec.tool === 'write') this.agentWrote.add(path.resolve(this.o.where.workdir, writePath(rec.raw)));
    return { ok: true, rec };
  }

  /** Steps released and not yet reported done. */
  inFlight() {
    return [...this.released.entries()].map(([stepId, r]) => ({ stepId, ...r }));
  }
}

module.exports = { Gate, actionHash };
