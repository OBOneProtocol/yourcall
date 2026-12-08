'use strict';

const fs = require('node:fs');
const tty = require('node:tty');
const msg = require('../text/messages');

/**
 * Typed-answer prompts. Nothing is selected by default and only the full word
 * submits. Arrow keys and the digits 1 and 2 move a marker at most; they never
 * answer, and they do not type anything into the answer either.
 */
class Prompt {
  /**
   * @param {{quietMs?: number, input?: NodeJS.ReadableStream|null, output: {write: (s: string) => any}, isTTY?: boolean,
   *   plain?: boolean, env?: Record<string,string|undefined>, onInterrupt?: () => void}} o
   */
  constructor(o) {
    this.input = o.input || null;
    this.output = o.output;
    this.isTTY = Boolean(o.isTTY && this.input);
    const env = o.env || process.env;
    this.color = Boolean(this.isTTY && !o.plain && !env.NO_COLOR);
    this.onInterrupt = o.onInterrupt || (() => {});
    // Input that arrives this soon after a question is drawn was typed before it was seen, and is dropped.
    this.quietMs = o.quietMs ?? 300;
    this._cancel = null;
    this.marker = null;
  }

  _bold = (s) => (this.color ? `\u001b[1m${s}\u001b[0m` : s);

  /**
   * Read one line, using the key rules above. Resolves null on end of input
   * or cancel.
   * @param {string} promptText what to print first
   * @param {(line: string) => string|null} accept returns an answer, or null to re-ask
   * @param {string} [reask]
   * @returns {Promise<string|null>}
   */
  _read(promptText, accept, reask = msg.REASK) {
    return new Promise((resolve) => {
      const input = /** @type {any} */ (this.input);
      let buffer = '';
      let esc = 0; // 0 none, 1 saw ESC, 2 in CSI, 3 in SS3
      let lastCR = false;
      let finished = false;
      const out = (s) => this.output.write(s);
      const end = (v) => {
        if (finished) return;
        finished = true;
        input.removeListener('data', onData);
        input.removeListener('end', onEnd);
        input.removeListener('close', onEnd);
        if (typeof input.pause === 'function') input.pause();
        this._cancel = null;
        resolve(v);
      };
      const onEnd = () => end(null);
      const arrow = () => {
        this.marker = this.marker === 'yes' ? 'no' : 'yes';
        out(`\n${msg.MARKER(this.marker)}\n> `);
      };
      const submit = () => {
        const line = buffer.trim();
        buffer = '';
        if (line === '') { out('> '); return; }
        const r = accept(line);
        if (r === null) { out(`${reask}\n> `); return; }
        end(r);
      };
      let drawn = Date.now();
      let quietUntil = Number.MAX_SAFE_INTEGER; // until the question is on screen, everything is type-ahead
      const onData = (chunk) => {
        const now = Date.now();
        if (now < quietUntil) {
          // Drain until quiet, but never for more than 2 seconds in all.
          quietUntil = Math.min(now + this.quietMs, drawn + 2000);
          buffer = '';
          return;
        }
        for (const ch of String(chunk)) {
          if (finished) return;
          const code = ch.codePointAt(0);
          if (esc === 1) { esc = ch === '[' ? 2 : ch === 'O' ? 3 : 0; continue; }
          if (esc === 2) {
            if (code >= 0x40 && code <= 0x7e) { esc = 0; if ('ABCD'.includes(ch)) arrow(); }
            continue;
          }
          if (esc === 3) { esc = 0; if ('ABCD'.includes(ch)) arrow(); continue; }
          if (code === 0x1b) { esc = 1; continue; }
          if (ch === '\r') { lastCR = true; submit(); continue; }
          if (ch === '\n') { if (lastCR) { lastCR = false; continue; } submit(); continue; }
          lastCR = false;
          if (code === 0x03) { this.onInterrupt(); end(null); return; }
          if (code === 0x04) { if (buffer === '') { end(null); return; } continue; }
          if (code === 0x7f || code === 0x08) { buffer = buffer.slice(0, -1); continue; }
          if (code < 0x20) continue;
          if (buffer === '' && (ch === '1' || ch === '2')) {
            this.marker = ch === '1' ? 'yes' : 'no';
            out(`\n${msg.MARKER(this.marker)}\n> `);
            continue;
          }
          buffer += ch;
        }
      };
      this._cancel = () => end(null);
      // Drop anything typed ahead before this question was on screen.
      if (typeof input.read === 'function') { while (input.read() !== null) { /* discard */ } }
      input.on('data', onData);
      input.on('end', onEnd);
      input.on('close', onEnd);
      if (typeof input.resume === 'function') input.resume();
      out(promptText + '\n> ');
      drawn = Date.now();
      quietUntil = drawn + this.quietMs;
    });
  }

  /** The approval screen. Resolves 'yes' or 'no'. No terminal or end of input means 'no'. */
  async askGate(view) {
    if (!this.isTTY) { this.output.write(msg.NO_TERMINAL + '\n'); return 'no'; }
    this.marker = null;
    const r = await this._read('\n' + msg.renderPrompt(view, this._bold), yesNo);
    return r === 'yes' ? 'yes' : 'no';
  }

  /** A yes/no question with its own text (used for policy changes). */
  async confirm(text) {
    if (!this.isTTY) { this.output.write(msg.NO_TERMINAL + '\n'); return 'no'; }
    this.marker = null;
    const r = await this._read('\n' + text + '\n\nType yes or no.', yesNo);
    return r === 'yes' ? 'yes' : 'no';
  }

  /** continue, change or stop. Anything else, or no terminal, is stop. */
  async askChoice(text) {
    if (!this.isTTY) return 'stop';
    const r = await this._read('\n' + text, (l) => {
      const w = l.toLowerCase();
      return w === 'continue' || w === 'change' || w === 'stop' ? w : null;
    }, msg.DECLINE_REASK);
    return r || 'stop';
  }

  /** Free text, for setup. Resolves null if there is no terminal. @param {string} question */
  async line(question) {
    if (!this.isTTY) return null;
    return this._read(question, (l) => l);
  }

  /** Close any open question (used when the run stops). */
  cancel() { if (this._cancel) this._cancel(); }
}

/** @param {string} line */
function yesNo(line) {
  const w = line.toLowerCase();
  return w === 'yes' || w === 'no' ? w : null;
}

/**
 * The person's own terminal, never the agent's pipes. On POSIX this is
 * /dev/tty; on Windows it is the console.
 * @returns {{input: NodeJS.ReadableStream|null, isTTY: boolean}}
 */
function controllingTerminal() {
  if (process.platform === 'win32') {
    return process.stdin.isTTY ? { input: process.stdin, isTTY: true } : { input: null, isTTY: false };
  }
  try {
    const fd = fs.openSync('/dev/tty', 'r+');
    return { input: new tty.ReadStream(fd), isTTY: true };
  } catch {
    return { input: null, isTTY: false };
  }
}

module.exports = { Prompt, controllingTerminal };
