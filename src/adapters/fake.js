'use strict';

const fs = require('node:fs');

/**
 * @typedef {Object} AdapterInfo
 * @property {string} id
 * @property {string} version
 * @property {string} provider  who receives the data, in plain words
 * @property {boolean} local    true if nothing leaves the computer
 * @property {string} authVar   the one env variable the agent needs, or ""
 */

/**
 * A scripted adapter for tests. It follows the real adapter contract: a step
 * is proposed, then waits for release() before it runs, then is reported done.
 *
 * Script items (one object each):
 *   { say, question? }
 *   { step: {tool, raw, summary?, id?}, expect_release?: 'approved'|'denied',
 *     run?: fn, writeFile?: path, doneRaw?, doneTool?, ok?, ignoreDecision?, skipDone? }
 *   { done_without_propose: {tool, raw, id?} }
 *   { error: {message, recoverable, what?, changed?, undo?} }
 *   { hang: true }       wait until cancel()
 *   { finish: 'done'|'gave_up', reason? }
 */
class FakeAdapter {
  /** @param {object[]} script @param {{provider?: string, local?: boolean, authVar?: string}} [opts] */
  constructor(script, opts = {}) {
    this.script = script;
    this.opts = opts;
    /** raw actions that really ran */
    this.executed = [];
    /** every release() call as [stepId, decision, reason] */
    this.releases = [];
    /** problems the script itself noticed (wrong decision, and so on) */
    this.unexpected = [];
    this.cancelled = false;
    this.cancelReason = '';
    this.startArgs = null;
    this.pending = new Map();
    this._hangs = [];
    this.agentPid = 0;
  }

  /** @returns {Promise<AdapterInfo>} */
  async detect() {
    return {
      id: 'fake', version: '0', provider: this.opts.provider || 'nobody (a scripted test adapter)',
      local: this.opts.local ?? true, authVar: this.opts.authVar || '',
    };
  }

  /** @param {{runId: string, task: string, workdir: string}} args */
  start(args) {
    this.startArgs = args;
    return this._events();
  }

  async *_events() {
    let counter = 0;
    for (const item of this.script) {
      if (this.cancelled) return;
      if (item.say !== undefined) {
        yield { type: 'say', text: item.say, question: item.question };
      } else if (item.step) {
        const stepId = item.step.id || `s-${++counter}`;
        const tool = item.step.tool || 'shell';
        const raw = item.step.raw;
        const deferred = defer();
        this.pending.set(stepId, deferred);
        yield { type: 'step_proposed', stepId, tool, raw, kind: item.step.kind, summary: item.step.summary };
        const decision = item.ignoreDecision ? 'approved' : await deferred.promise;
        this.pending.delete(stepId);
        if (this.cancelled) return;
        if (item.expect_release && decision !== item.expect_release && !item.ignoreDecision) {
          this.unexpected.push(`${stepId}: expected ${item.expect_release}, got ${decision}`);
        }
        if (decision !== 'approved' && !item.ignoreDecision) continue;
        this.executed.push(raw);
        if (typeof item.run === 'function') await item.run({ raw, workdir: this.startArgs?.workdir });
        if (item.writeFile) fs.writeFileSync(item.writeFile, item.content ?? 'ran');
        if (item.skipDone) continue;
        yield {
          type: 'step_done', stepId, tool: item.doneTool || tool, raw: item.doneRaw ?? raw, ok: item.ok ?? true,
        };
      } else if (item.done_without_propose) {
        const d = item.done_without_propose;
        yield { type: 'step_done', stepId: d.id || 's-ghost', tool: d.tool || 'shell', raw: d.raw, ok: true };
      } else if (item.error) {
        yield { type: 'error', recoverable: false, ...item.error };
      } else if (item.hang) {
        const d = defer();
        this._hangs.push(d);
        await d.promise;
        return;
      } else if (item.finish) {
        yield { type: 'finished', outcome: item.finish, reason: item.reason };
        return;
      }
    }
  }

  /** @param {string} stepId @param {'approved'|'denied'} decision @param {string} [reason] */
  async release(stepId, decision, reason) {
    this.releases.push([stepId, decision, reason]);
    const d = this.pending.get(stepId);
    if (d) d.resolve(decision);
  }

  /** @param {string} reason */
  async cancel(reason) {
    this.cancelled = true;
    this.cancelReason = reason;
    for (const d of this.pending.values()) d.resolve('denied');
    for (const d of this._hangs) d.resolve();
  }

  async snapshot() {
    return { executed: [...this.executed] };
  }
}

function defer() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

module.exports = { FakeAdapter };
