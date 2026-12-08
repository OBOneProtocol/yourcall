'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { mkdirPrivate } = require('./paths');

/**
 * Where the control socket lives. On POSIX it is inside a fresh 0700 folder
 * (kept short, because socket paths have a small length limit). On Windows
 * it is a named pipe.
 * @param {string} runId
 * @returns {{address: string, dir: string|null}}
 */
function newAddress(runId) {
  if (process.platform === 'win32') {
    return { address: `\\\\.\\pipe\\runner-core-${runId}-${crypto.randomBytes(6).toString('hex')}`, dir: null };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  fs.chmodSync(dir, 0o700);
  return { address: path.join(dir, 'c.sock'), dir };
}

/** @param {string} a @param {string} b */
function sameToken(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Newline-delimited JSON over a local socket. Used for stop requests and for
 * the agent's pre-tool hook. Never shared with the agent.
 */
class ControlServer {
  /**
   * @param {{address: string, dir: string|null, token: string,
   *   onStop: () => void|Promise<void>, onHook: (msg: any) => Promise<{decision: string, reason?: string}>}} o
   */
  constructor(o) {
    this.o = o;
    this.server = net.createServer((sock) => this._conn(sock));
    this.sockets = new Set();
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.o.address, () => {
        if (process.platform !== 'win32') { try { fs.chmodSync(this.o.address, 0o600); } catch { /* ignore */ } }
        resolve(this.o.address);
      });
    });
  }

  _conn(sock) {
    this.sockets.add(sock);
    sock.on('close', () => this.sockets.delete(sock));
    sock.on('error', () => {});
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      if (buf.length > 1_000_000) { sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this._message(sock, line);
      }
    });
  }

  async _message(sock, line) {
    const reply = (obj) => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };
    let msg;
    try { msg = JSON.parse(line); } catch { return reply({ ok: false, decision: 'denied', reason: 'bad message' }); }
    if (!msg || !sameToken(msg.token, this.o.token)) return reply({ ok: false, decision: 'denied', reason: 'bad token' });
    try {
      if (msg.type === 'stop') {
        reply({ ok: true });
        await this.o.onStop();
      } else if (msg.type === 'hook') {
        const r = await this.o.onHook(msg);
        reply({ ok: true, ...r });
      } else {
        reply({ ok: false, decision: 'denied', reason: 'unknown message' });
      }
    } catch {
      reply({ ok: false, decision: 'denied', reason: 'internal error' });
    }
  }

  close() {
    for (const s of this.sockets) s.destroy();
    this.server.close();
    if (this.o.dir) { try { fs.rmSync(this.o.dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

/**
 * Send one message and wait for one reply line.
 * @param {string} address @param {object} msg @param {{timeoutMs?: number}} [o]
 * @returns {Promise<any>} rejects on timeout or connection failure
 */
function sendMessage(address, msg, o = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(address);
    let buf = '';
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); fn(v); } };
    const timer = o.timeoutMs ? setTimeout(() => finish(reject, new Error('timeout')), o.timeoutMs) : null;
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify(msg) + '\n'));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { try { finish(resolve, JSON.parse(buf.slice(0, i))); } catch (e) { finish(reject, e); } }
    });
    sock.on('error', (e) => finish(reject, e));
    sock.on('close', () => finish(reject, new Error('closed without a reply')));
  });
}

module.exports = { newAddress, ControlServer, sendMessage, sameToken, mkdirPrivate };
