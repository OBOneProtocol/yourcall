#!/usr/bin/env node
'use strict';

// The pre-tool hook that Claude Code runs before every tool call. It asks the
// run process (over a local socket) whether the call may go ahead, and waits.
// It fails closed: any problem at all ends in a refusal (exit code 2).
// Plain Node, built-ins only. Usage: claude-hook.js <socket-address> <token-file>

const fs = require('node:fs');
const net = require('node:net');

const CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_TOTAL_MS = 86_300_000;
const STDIN_TIMEOUT_MS = 10000;
const MAX_INPUT = 5 * 1024 * 1024;

function refuse(reason) {
  process.stderr.write(`yourcall refused this tool call: ${reason}\n`);
  process.exit(2);
}

process.on('uncaughtException', (e) => refuse(`internal error (${e && e.code ? e.code : 'unexpected'})`));
process.on('unhandledRejection', () => refuse('internal error'));

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => reject(new Error('no input')), STDIN_TIMEOUT_MS);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      data += d;
      if (data.length > MAX_INPUT) reject(new Error('input too large'));
    });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(data); });
    process.stdin.on('error', reject);
  });
}

function ask(address, message) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(address);
    let buf = '';
    let connected = false;
    const timer = setTimeout(() => { if (!connected) { sock.destroy(); reject(new Error('could not reach yourcall')); } }, CONNECT_TIMEOUT_MS);
    sock.setEncoding('utf8');
    sock.on('connect', () => { connected = true; clearTimeout(timer); sock.write(JSON.stringify(message) + '\n'); });
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { try { resolve(JSON.parse(buf.slice(0, i))); } catch (e) { reject(e); } sock.destroy(); }
    });
    sock.on('error', reject);
    sock.on('close', () => reject(new Error('yourcall closed the connection without an answer')));
  });
}

async function main() {
  const [address, tokenFile, totalArg] = process.argv.slice(2);
  // An overall limit, shorter than the one in the settings, so this script refuses before Claude Code gives up on it.
  const total = Number(totalArg) > 0 ? Number(totalArg) : DEFAULT_TOTAL_MS;
  setTimeout(() => refuse('no answer in time'), total);
  if (!address || !tokenFile) return refuse('the hook was started without its settings');
  let input;
  try { input = JSON.parse(await readStdin()); } catch { return refuse('the tool call could not be read'); }
  let token;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { return refuse('the run token is missing'); }
  if (!token) return refuse('the run token is empty');
  let reply;
  try { reply = await ask(address, { type: 'hook', token, input }); } catch (e) { return refuse(e.message); }
  if (reply && reply.ok === true && reply.decision === 'approved') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'A person approved this step in yourcall.' },
    }) + '\n');
    process.exit(0);
  }
  return refuse(reply && reply.reason ? String(reply.reason) : 'a person declined');
}

main();
