'use strict';

const fs = require('node:fs');
const { clean, oneLine } = require('./sanitize');

/**
 * The run feed: one JSON line per event, written for people to read.
 * Every string is stripped of control characters and masked first.
 */
class Feed {
  /**
   * @param {string} file
   * @param {{mask: (s: string) => string, maskDeep: (v: any) => any}} masker
   * @param {{now?: () => Date, onEntry?: (e: object) => void}} [opts]
   */
  constructor(file, masker, opts = {}) {
    this.file = file;
    this.masker = masker;
    this.now = opts.now || (() => new Date());
    this.onEntry = opts.onEntry || (() => {});
    this.n = Feed.readAll(file).length;
  }

  /**
   * @param {'person'|'agent'|'runner'} who
   * @param {string} what plain past tense
   * @param {'ok'|'failed'|'waiting'|'declined'|'stopped'} result
   * @param {object} [detail]
   */
  append(who, what, result, detail) {
    const entry = {
      n: ++this.n,
      t: this.now().toISOString(),
      who,
      what: this.masker.mask(oneLine(what)),
      result,
    };
    if (detail !== undefined) entry.detail = this.masker.maskDeep(cleanDeep(detail));
    fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    this.onEntry(entry);
    return entry;
  }

  /** @param {string} file */
  static readAll(file) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const out = [];
    for (const ln of text.split('\n')) {
      if (!ln) continue;
      try { out.push(JSON.parse(ln)); } catch { /* a cut-off last line */ }
    }
    return out;
  }

  /** One plain line. @param {{n: number, t: string, who: string, what: string, result: string}} e */
  static formatLine(e) {
    const who = e.who === 'person' ? 'You' : e.who === 'agent' ? 'Agent' : 'runner-core';
    return `${String(e.n).padStart(3)}  ${e.t.slice(11, 19)}  ${who}: ${e.what} (${e.result})`;
  }

  /** The full entry. @param {object} e */
  static formatDetail(e) {
    return JSON.stringify(e, null, 2);
  }
}

/** @param {any} v */
function cleanDeep(v) {
  if (typeof v === 'string') return clean(v);
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[clean(k)] = cleanDeep(x);
    return o;
  }
  return v;
}

module.exports = { Feed };
