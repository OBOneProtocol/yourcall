'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CATEGORIES, NEVER_LOOSEN, classify, writePath } = require('./classify');
const { oneLine, visibleOneLine } = require('./sanitize');

// Control, bidirectional and zero-width characters have no place in a policy value.
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

/** A policy error. The text may echo policy content, so it is cleaned first. */
class PolicyError extends Error {
  /** @param {string} message */
  constructor(message) { super(visibleOneLine(message)); }
}

/** @returns {{version: number, gates: Record<string,string>, paths_denied: string[], loosen: object[]}} */
function defaultPolicy() {
  const gates = {};
  for (const c of CATEGORIES) gates[c] = 'ask';
  return { version: 1, gates, paths_denied: [], loosen: [] };
}

/**
 * Validate and normalize a parsed policy. Throws PolicyError in plain words.
 * @param {any} obj
 */
function validate(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new PolicyError('The policy must be a JSON object.');
  const known = new Set(['version', 'gates', 'paths_denied', 'loosen']);
  for (const k of Object.keys(obj)) if (!known.has(k)) throw new PolicyError(`The policy has an unknown setting: "${k}".`);
  if (obj.version !== 1) throw new PolicyError('The policy "version" must be 1.');
  const out = defaultPolicy();
  if (obj.gates !== undefined) {
    if (!obj.gates || typeof obj.gates !== 'object' || Array.isArray(obj.gates)) throw new PolicyError('"gates" must be an object.');
    for (const [cat, val] of Object.entries(obj.gates)) {
      if (!CATEGORIES.includes(cat)) throw new PolicyError(`"gates" has an unknown category: "${cat}".`);
      if (val !== 'ask' && val !== 'deny') {
        throw new PolicyError(`The gate for "${cat}" must be "ask" or "deny", not ${JSON.stringify(val)}. There is no way to switch a gate off.`);
      }
      out.gates[cat] = val;
    }
  }
  if (obj.paths_denied !== undefined) {
    if (!Array.isArray(obj.paths_denied) || obj.paths_denied.some((p) => typeof p !== 'string' || !p)) {
      throw new PolicyError('"paths_denied" must be a list of paths.');
    }
    if (obj.paths_denied.some((p) => BAD_CHARS.test(p))) throw new PolicyError('"paths_denied" has a control or invisible character in it.');
    out.paths_denied = [...obj.paths_denied];
  }
  if (obj.loosen !== undefined) {
    if (!Array.isArray(obj.loosen)) throw new PolicyError('"loosen" must be a list.');
    for (const e of obj.loosen) out.loosen.push(validateLoosen(e));
  }
  return out;
}

/** @param {any} e */
function validateLoosen(e) {
  const hasCmd = e && typeof e === 'object' && typeof e.command === 'string';
  const hasPath = e && typeof e === 'object' && typeof e.path_prefix === 'string';
  if (hasCmd === hasPath || Object.keys(e).length !== 1) {
    throw new PolicyError('Each "loosen" entry needs exactly one of "command" or "path_prefix".');
  }
  const value = hasCmd ? e.command : e.path_prefix;
  if (!value.trim()) throw new PolicyError('A "loosen" entry cannot be empty.');
  if (BAD_CHARS.test(value)) throw new PolicyError('A "loosen" entry has a control or invisible character in it.');
  if (/[*?]/.test(value)) throw new PolicyError(`"loosen" entries must be exact. Wildcards are not allowed: ${value}`);
  if (hasPath) {
    if (!path.isAbsolute(value)) throw new PolicyError(`A "path_prefix" must be a full path: ${value}`);
    return { path_prefix: value };
  }
  const c = classify({ tool: 'shell', raw: value }, { workdir: process.cwd() });
  if (NEVER_LOOSEN.has(c.category)) {
    throw new PolicyError(`"${value}" is a ${c.category} step. Steps like that always ask and cannot be loosened.`);
  }
  if (c.neverLoosen) throw new PolicyError(`"${value}" cannot be loosened.`);
  return { command: value };
}

/** @param {string} text */
function parse(text) {
  let obj;
  try { obj = JSON.parse(text); } catch (e) { throw new PolicyError(`The policy file is not valid JSON (${e.message}).`); }
  return validate(obj);
}

/** A missing file means the built-in default. @param {string} file */
function loadFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return defaultPolicy();
    throw new PolicyError(`The policy file could not be read (${e.code || e.message}).`);
  }
  return parse(text);
}

/** Stable text form, so the hash does not depend on key order or spacing. @param {ReturnType<typeof defaultPolicy>} p */
function canonical(p) {
  const gates = {};
  for (const c of CATEGORIES) gates[c] = p.gates[c];
  return JSON.stringify({ version: 1, gates, paths_denied: [...p.paths_denied].sort(), loosen: [...p.loosen].map((l) => JSON.stringify(l)).sort().map((s) => JSON.parse(s)) });
}

/** @param {ReturnType<typeof defaultPolicy>} p */
function hashPolicy(p) {
  return crypto.createHash('sha256').update(canonical(p)).digest('hex');
}

/**
 * Plain-words list of what differs.
 * @param {ReturnType<typeof defaultPolicy>} a old
 * @param {ReturnType<typeof defaultPolicy>} b new
 * @returns {string[]}
 */
function diffPolicy(a, b) {
  const out = [];
  for (const c of CATEGORIES) if (a.gates[c] !== b.gates[c]) out.push(`gate "${c}": ${a.gates[c]} -> ${b.gates[c]}`);
  const sa = new Set(a.paths_denied);
  const sb = new Set(b.paths_denied);
  for (const p of sb) if (!sa.has(p)) out.push(`path now denied: ${oneLine(p)}`);
  for (const p of sa) if (!sb.has(p)) out.push(`path no longer denied: ${oneLine(p)}`);
  const la = new Set(a.loosen.map((l) => JSON.stringify(l)));
  const lb = new Set(b.loosen.map((l) => JSON.stringify(l)));
  for (const l of lb) if (!la.has(l)) out.push(`loosened (asks less): ${describeLoosen(JSON.parse(l))}`);
  for (const l of la) if (!lb.has(l)) out.push(`no longer loosened: ${describeLoosen(JSON.parse(l))}`);
  return out;
}

/** @param {{command?: string, path_prefix?: string}} l */
function describeLoosen(l) {
  return oneLine(l.command ? `command "${l.command}"` : `files under ${l.path_prefix}`);
}

/** The action a gate takes, or the loosening that lifts it. */
function matchLoosen(policy, step, classification) {
  if (classification.neverLoosen || NEVER_LOOSEN.has(classification.category)) return null;
  for (const l of policy.loosen) {
    if (l.command !== undefined && step.tool === 'shell' && step.raw === l.command) return l;
    if (l.path_prefix !== undefined && (step.tool === 'write' || step.tool === 'read')) {
      const abs = path.resolve(step.workdir || '.', writePath(step.raw));
      if (abs === l.path_prefix || abs.startsWith(l.path_prefix.endsWith(path.sep) ? l.path_prefix : l.path_prefix + path.sep)) return l;
    }
  }
  return null;
}

module.exports = { PolicyError, defaultPolicy, validate, parse, loadFile, hashPolicy, canonical, diffPolicy, describeLoosen, matchLoosen };
