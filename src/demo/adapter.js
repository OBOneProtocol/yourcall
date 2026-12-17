'use strict';

const path = require('node:path');
const { ClaudeCodeAdapter } = require('../adapters/claude-code');

const AGENT_SCRIPT = path.join(__dirname, 'agent.js');

/**
 * Runs the scripted demo agent through the real pre-tool hook machinery. It
 * reuses everything in the Claude Code adapter (settings file, hook command,
 * stream parsing, release and cancel) and replaces only how the program is
 * found and checked. It is never listed by `yourcall adapters`, and `run`
 * cannot select it: only the demo command creates it.
 */
class DemoAdapter extends ClaudeCodeAdapter {
  /** @param {{home: string, env?: Record<string,string|undefined>}} o */
  constructor(o) {
    super({ ...o, command: process.execPath });
    this.id = 'demo';
  }

  async detect() {
    this.exe = process.execPath;
    this.reason = '';
    return { id: 'demo', version: '0', provider: 'nobody (a scripted stand-in)', local: true, authVar: '' };
  }

  buildArgs(settingsFile) { return [AGENT_SCRIPT, '--settings', settingsFile]; }

  preflight() { return null; }
}

module.exports = { DemoAdapter, AGENT_SCRIPT };
