'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKey, Audit } = require('../../src/core/audit');
const { layout, mkdirPrivate } = require('../../src/core/paths');
const policyLib = require('../../src/core/policy');
const { writeConfirmedPolicy } = require('../../src/cli/setup');

/** A temp RUNNER_HOME and workdir, with a key and the default policy confirmed. */
function sandbox(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-t-'));
  const home = path.join(root, 'home');
  const workdir = path.join(root, 'work');
  mkdirPrivate(home);
  fs.mkdirSync(workdir, { recursive: true });
  const l = layout(home);
  if (opts.setup !== false) {
    createKey(l.key);
    writeConfirmedPolicy(home, opts.policy || policyLib.defaultPolicy());
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, RUNNER_HOME: home, ...(opts.env || {}) };
  return { root, home, workdir, l, env };
}

/** A prompt whose answers a test controls. */
class StubPrompt {
  constructor(answers = []) {
    this.answers = [...answers];
    this.views = [];
    this.choices = [];
    this.confirms = [];
    this.manual = false; // when true, nothing answers until the test calls answer()
    this.resolvers = [];
    this.onAsk = null;
    this.cancelled = 0;
  }
  askGate(view) {
    this.views.push(view);
    if (this.onAsk) this.onAsk(view);
    if (this.manual) return new Promise((r) => this.resolvers.push(r));
    return Promise.resolve(this.answers.shift() ?? 'no');
  }
  askChoice(text) { this.choices.push(text); return Promise.resolve(this.nextChoice || 'stop'); }
  confirm(text) { this.confirms.push(text); return Promise.resolve(this.confirmAnswer ?? 'yes'); }
  answer(a) { const r = this.resolvers.shift(); if (r) r(a); }
  cancel() { this.cancelled++; for (const r of this.resolvers.splice(0)) r('no'); }
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function until(fn, ms = 3000, step = 10) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(step); }
  return false;
}

/** Complete audit entries, parsed. */
function auditEntries(l) { return Audit.readEntries(l.audit); }

module.exports = { sandbox, StubPrompt, wait, until, auditEntries };
