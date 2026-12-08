'use strict';

const { ClaudeCodeAdapter } = require('./claude-code');
const { FakeAdapter } = require('./fake');

/** Ids a person can choose. The scripted test adapter is only listed when allowed. */
function listIds(env = process.env) {
  return env.YOURCALL_ALLOW_FAKE === '1' ? ['claude-code', 'fake'] : ['claude-code'];
}

/**
 * @param {string} id
 * @param {{home: string, env?: Record<string,string|undefined>, script?: object[], command?: string}} o
 */
function create(id, o) {
  if (id === 'claude-code') return new ClaudeCodeAdapter(o);
  if (id === 'fake') {
    const a = new FakeAdapter(o.script || []);
    a.id = 'fake';
    return a;
  }
  throw new Error(`Unknown agent: ${id}`);
}

/**
 * Detect every listed adapter. Each result carries the plain-words reason
 * when the adapter cannot be used.
 * @param {{home: string, env?: Record<string,string|undefined>, command?: string}} o
 */
async function detectAll(o) {
  const out = [];
  for (const id of listIds(o.env || process.env)) {
    const a = create(id, o);
    const info = await a.detect();
    out.push({ id, info, reason: info ? '' : a.reason || 'not available' });
  }
  return out;
}

module.exports = { listIds, create, detectAll };
