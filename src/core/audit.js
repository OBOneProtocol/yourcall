'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { fsyncDir, mkdirPrivate } = require('./paths');
const path = require('node:path');

const GENESIS = '0'.repeat(64);

class AuditError extends Error {}
class AuditLockedError extends AuditError {}
class AuditCorruptError extends AuditError {}

/** @param {number} pid */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** @param {Buffer|string} key @param {string} prev @param {string} body */
function macOf(key, prev, body) {
  return crypto.createHmac('sha256', key).update(prev).update('\n').update(body).digest('hex');
}

/** Read the audit key. Created once, at setup. @param {string} keyFile */
function readKey(keyFile) {
  try { return Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex'); } catch (e) {
    throw new AuditError(`The audit key is missing (${keyFile}). Run \`yourcall setup\`.`);
  }
}

/** @param {string} keyFile */
function createKey(keyFile) {
  if (fs.existsSync(keyFile)) return readKey(keyFile);
  mkdirPrivate(path.dirname(keyFile));
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  if (process.platform !== 'win32') fs.chmodSync(keyFile, 0o600);
  return key;
}

/**
 * Check the whole chain.
 * @param {string} file
 * @param {Buffer} key
 * @returns {{ok: true, count: number, lastN: number, lastMac: string} | {ok: false, line: number, reason: string, count: number}}
 */
function verify(file, key) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, count: 0, lastN: 0, lastMac: GENESIS };
    throw e;
  }
  const lines = text.split('\n');
  const tail = lines.pop(); // text after the last newline
  let prev = GENESIS;
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { return { ok: false, line: i + 1, reason: 'the line is not valid JSON', count: n }; }
    if (obj.n !== n + 1) return { ok: false, line: i + 1, reason: `expected entry ${n + 1} but found ${obj.n}`, count: n };
    if (obj.prev !== prev) return { ok: false, line: i + 1, reason: 'the link to the previous entry is broken', count: n };
    const { mac, ...rest } = obj;
    if (mac !== macOf(key, prev, JSON.stringify(rest))) return { ok: false, line: i + 1, reason: 'the entry was changed (its seal does not match)', count: n };
    prev = mac;
    n = obj.n;
  }
  if (tail) return { ok: false, line: lines.length + 1, reason: 'the last line is incomplete', count: n };
  return { ok: true, count: n, lastN: n, lastMac: prev };
}

/**
 * Append-only, hash-chained audit log. Only the run process writes it, under
 * an exclusive lock. Each line is written whole, then fsynced, before the
 * caller goes on.
 */
class Audit {
  /**
   * @param {{audit: string, auditRecovered: string, auditLock: string}} l
   * @param {Buffer} key
   * @param {{knownLastN?: number, knownLastMac?: string, now?: () => Date, masker?: {maskDeep: (v: any) => any}}} [opts]
   */
  static open(l, key, opts = {}) {
    mkdirPrivate(path.dirname(l.audit));
    Audit._lock(l.auditLock);
    try {
      return new Audit(l, key, opts);
    } catch (e) {
      try { fs.unlinkSync(l.auditLock); } catch { /* ignore */ }
      throw e;
    }
  }

  /**
   * Take the lock. The pid is written to a private temp file and link()ed into
   * place, so the lock appears whole or not at all. A lock whose process is dead
   * is moved aside (a rename only one process can win) and checked: if what was
   * moved turns out to be someone else's live lock, it is put back.
   * @param {string} lockFile
   */
  static _lock(lockFile) {
    const tmp = `${lockFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 });
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.linkSync(tmp, lockFile);
          // Re-check: the lock must now name this process.
          if (Number(fs.readFileSync(lockFile, 'utf8').trim()) === process.pid) return;
          continue;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
        let pid = NaN;
        try { pid = Number(fs.readFileSync(lockFile, 'utf8').trim()); } catch { continue; /* vanished: retry */ }
        if (pidAlive(pid)) throw new AuditLockedError(`Another yourcall run is using the audit log (process ${pid}).`);
        const aside = `${lockFile}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        try { fs.renameSync(lockFile, aside); } catch { continue; /* someone else took it over first */ }
        let moved = NaN;
        try { moved = Number(fs.readFileSync(aside, 'utf8').trim()); } catch { /* ignore */ }
        try { fs.unlinkSync(aside); } catch { /* ignore */ }
        if (moved !== pid && pidAlive(moved)) {
          // We moved a live lock that someone else had just taken. Put it back and give up.
          try { fs.writeFileSync(lockFile, String(moved), { mode: 0o600, flag: 'wx' }); } catch { /* ignore */ }
          throw new AuditLockedError(`Another yourcall run is using the audit log (process ${moved}).`);
        }
      }
      throw new AuditLockedError('The audit log is locked.');
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  constructor(l, key, opts) {
    this.layout = l;
    this.key = key;
    this.now = opts.now || (() => new Date());
    this.masker = opts.masker || null;
    this.closed = false;
    /** what recovery found at open */
    this.recovery = { partialTail: false, cutOff: false, tailMismatch: false, recoveredBytes: 0 };

    const created = !fs.existsSync(l.audit);
    this.fd = fs.openSync(l.audit, 'a', 0o600);
    if (created) {
      fs.fsyncSync(this.fd);
      fsyncDir(path.dirname(l.audit));
    }
    this.n = 0;
    this.lastMac = GENESIS;
    this._recover(opts);
    if (created || this.n === 0) {
      this.append('log_created', { by: 'runner' });
    }
    if (this.recovery.partialTail) {
      this.append('recovered', { bytes: this.recovery.recoveredBytes, moved_to: path.basename(l.auditRecovered) });
    }
    if (this.recovery.cutOff) this.append('cutoff_detected', { expected_at_least: opts.knownLastN, found: this.n });
    if (this.recovery.tailMismatch) this.append('tail_mismatch', { n: this.n });
  }

  _recover(opts) {
    const l = this.layout;
    let buf = fs.readFileSync(l.audit);
    const lastNl = buf.lastIndexOf(0x0a);
    const tail = buf.subarray(lastNl + 1);
    if (tail.length > 0) {
      fs.appendFileSync(l.auditRecovered, Buffer.concat([tail, Buffer.from('\n')]), { mode: 0o600 });
      fs.truncateSync(l.audit, lastNl + 1);
      fs.fsyncSync(this.fd);
      this.recovery.partialTail = true;
      this.recovery.recoveredBytes = tail.length;
      buf = buf.subarray(0, lastNl + 1);
    }
    const v = verify(l.audit, this.key);
    if (!v.ok) {
      throw new AuditCorruptError(`The audit log has a problem at line ${v.line}: ${v.reason}. Run \`yourcall audit verify\` and look at it before starting again.`);
    }
    this.n = v.lastN;
    this.lastMac = v.lastMac;
    if (typeof opts.knownLastN === 'number' && opts.knownLastN > this.n) this.recovery.cutOff = true;
    if (typeof opts.knownLastN === 'number' && opts.knownLastN === this.n && opts.knownLastMac && opts.knownLastMac !== this.lastMac) {
      this.recovery.tailMismatch = true;
    }
  }

  /**
   * Write one event and make it durable before returning.
   * @param {string} event
   * @param {Record<string, unknown>} [fields]
   * @returns {number} the entry number
   */
  append(event, fields = {}) {
    if (this.closed) throw new AuditError('The audit log is closed.');
    // Taking a dead run's lock is a move aside that can, in a narrow race, also
    // move a live run's lock. Each write checks that the lock still names this
    // process, so two runs never append to the same log: the one that lost the
    // lock stops here instead.
    let holder = NaN;
    try { holder = Number(fs.readFileSync(this.layout.auditLock, 'utf8').trim()); } catch { /* missing: not ours */ }
    if (holder !== process.pid) {
      throw new AuditLockedError(Number.isFinite(holder) && holder > 0
        ? `Another yourcall run took over the audit log (process ${holder}).`
        : 'The audit log lock is gone, so this run stopped writing to it.');
    }
    const safe = this.masker ? this.masker.maskDeep(fields) : fields;
    const entry = { n: this.n + 1, t: this.now().toISOString(), event, ...safe, prev: this.lastMac };
    const body = JSON.stringify(entry);
    const mac = macOf(this.key, this.lastMac, body);
    const line = JSON.stringify({ ...entry, mac }) + '\n';
    fs.writeSync(this.fd, line);
    fs.fsyncSync(this.fd);
    this.n = entry.n;
    this.lastMac = mac;
    return entry.n;
  }

  /** Last confirmed policy hash, read from the chain. */
  lastConfirmedPolicyHash() {
    return Audit.lastConfirmedPolicyHash(this.layout.audit);
  }

  /** @param {string} file @returns {string|null} */
  static lastConfirmedPolicyHash(file) {
    let last = null;
    for (const e of Audit.readEntries(file)) if (e.event === 'policy_confirmed') last = e.policy_hash;
    return last;
  }

  /** Complete lines only; bad lines are skipped. @param {string} file */
  static readEntries(file) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const out = [];
    const lines = text.split('\n');
    lines.pop();
    for (const ln of lines) { try { out.push(JSON.parse(ln)); } catch { /* skip */ } }
    return out;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { fs.closeSync(this.fd); } catch { /* ignore */ }
    try {
      const pid = Number(fs.readFileSync(this.layout.auditLock, 'utf8').trim());
      if (pid === process.pid) fs.unlinkSync(this.layout.auditLock);
    } catch { /* already gone */ }
  }
}

module.exports = { Audit, AuditError, AuditLockedError, AuditCorruptError, verify, createKey, readKey, pidAlive, GENESIS };
