'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Audit, createKey } = require('../core/audit');
const { layout, mkdirPrivate, atomicWrite } = require('../core/paths');
const policyLib = require('../core/policy');

/**
 * Write a policy to the user data folder and record it as person-confirmed.
 * @param {string} home
 * @param {ReturnType<typeof policyLib.defaultPolicy>} policy
 * @param {string} [by]
 */
function writeConfirmedPolicy(home, policy, by = 'local-user') {
  const l = layout(home);
  const key = createKey(l.key);
  const pretty = JSON.stringify(policy, null, 2) + '\n';
  atomicWrite(l.policy, pretty);
  atomicWrite(l.policyConfirmed, pretty);
  const audit = Audit.open(l, key);
  try {
    audit.append('policy_confirmed', { policy_hash: policyLib.hashPolicy(policy), source: 'setup', by });
  } finally {
    audit.close();
  }
}

/**
 * The three setup questions: which agent, which folder, keep the safe defaults.
 * @param {{home: string, prompt: {line: (q: string) => Promise<string|null>}, out: (s: string) => void,
 *   agents: string[], cwd: string}} o
 * @returns {Promise<{ok: boolean, config?: object}>}
 */
async function runSetup(o) {
  const l = layout(o.home);
  mkdirPrivate(l.home);

  let agent = null;
  for (let i = 0; i < 3 && !agent; i++) {
    const a = await o.prompt.line(`1 of 3. Which agent should do your tasks? Type one of: ${o.agents.join(', ')}`);
    if (a === null) { o.out('Setup needs a terminal to ask you. Nothing was changed.'); return { ok: false }; }
    if (o.agents.includes(a.trim())) agent = a.trim(); else o.out(`"${a}" is not one of the choices.`);
  }
  if (!agent) { o.out('Setup stopped. Nothing was changed.'); return { ok: false }; }

  let folder = null;
  for (let i = 0; i < 3 && !folder; i++) {
    const f = await o.prompt.line('2 of 3. Which folder should it work in? Type the full path, or type . for the folder you are in now.');
    if (f === null) { o.out('Setup stopped. Nothing was changed.'); return { ok: false }; }
    const p = path.resolve(o.cwd, f.trim());
    try { if (fs.statSync(p).isDirectory()) folder = p; else o.out(`${p} is not a folder.`); } catch { o.out(`${p} does not exist.`); }
  }
  if (!folder) { o.out('Setup stopped. Nothing was changed.'); return { ok: false }; }

  let keep = null;
  for (let i = 0; i < 3 && keep === null; i++) {
    const k = await o.prompt.line('3 of 3. Keep the safe defaults? With them, every risky kind of step asks you first. Type yes or no.');
    if (k === null) { o.out('Setup stopped. Nothing was changed.'); return { ok: false }; }
    const w = k.trim().toLowerCase();
    if (w === 'yes') keep = true; else if (w === 'no') keep = false; else o.out(msg2());
  }
  if (keep === null) { o.out('Setup stopped. Nothing was changed.'); return { ok: false }; }

  createKey(l.key);
  writeConfirmedPolicy(o.home, policyLib.defaultPolicy());
  const config = { adapter: agent, workdir: folder };
  atomicWrite(l.config, JSON.stringify(config, null, 2) + '\n');
  o.out(`Saved. Your settings are in ${l.home}.`);
  if (!keep) {
    o.out(`The safe defaults stay on for now. To change them, edit ${l.policy} and run \`runner-core policy check\`. The next run will show you the change and ask you to confirm it.`);
  }
  return { ok: true, config };
}

const msg2 = () => 'Please type yes or no, then press Enter.';

module.exports = { runSetup, writeConfirmedPolicy };
