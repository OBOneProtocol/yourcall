'use strict';

const MASK = '[masked]';
const MIN_SECRET_LENGTH = 4;
const SENSITIVE_NAME = /(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

/**
 * Every form of a secret we look for: plain, base64 (padded, unpadded and
 * URL-safe) and URL-encoded (upper and lower case hex, and "+" for spaces).
 * @param {string} secret
 * @returns {string[]}
 */
function forms(secret) {
  const out = new Set([secret]);
  const b64 = Buffer.from(secret, 'utf8').toString('base64');
  out.add(b64);
  out.add(b64.replace(/=+$/, ''));
  const b64url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  out.add(b64url);
  out.add(b64url.replace(/=+$/, ''));
  const enc = encodeURIComponent(secret);
  out.add(enc);
  out.add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  out.add(enc.replace(/%20/g, '+'));
  // Percent-encode every byte as well, which some tools do.
  out.add([...Buffer.from(secret, 'utf8')].map((b) => '%' + b.toString(16).padStart(2, '0').toUpperCase()).join(''));
  return [...out].filter((f) => f.length >= MIN_SECRET_LENGTH);
}

/**
 * @param {string[]} secrets known secret values
 */
function createMasker(secrets) {
  const all = new Set();
  for (const s of secrets || []) {
    if (typeof s === 'string' && s.length >= MIN_SECRET_LENGTH) for (const f of forms(s)) all.add(f);
  }
  const list = [...all].sort((a, b) => b.length - a.length);

  /** @param {unknown} value */
  function mask(value) {
    let s = typeof value === 'string' ? value : String(value ?? '');
    for (const f of list) if (s.includes(f)) s = s.split(f).join(MASK);
    return s;
  }
  /** @param {unknown} value */
  function containsSecret(value) {
    const s = typeof value === 'string' ? value : String(value ?? '');
    return list.some((f) => s.includes(f));
  }
  /** Mask every string inside plain data, keys included. @param {any} v */
  function maskDeep(v) {
    if (typeof v === 'string') return mask(v);
    if (Array.isArray(v)) return v.map(maskDeep);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[mask(k)] = maskDeep(x);
      return o;
    }
    return v;
  }
  return { mask, maskDeep, containsSecret, count: list.length };
}

/**
 * Known secrets: values of environment variables whose names look sensitive,
 * the adapter's auth variable, and anything the person named.
 * @param {Record<string,string|undefined>} env
 * @param {{authVar?: string, extra?: string[]}} [opts]
 */
function knownSecrets(env, opts = {}) {
  const out = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (v && (SENSITIVE_NAME.test(k) || k === opts.authVar)) out.push(v);
  }
  for (const e of opts.extra || []) if (e) out.push(e);
  return out;
}

module.exports = { createMasker, knownSecrets, forms, MASK };
