'use strict';
// A run in its own process, for stop and signal tests.
// argv: <home> <workdir> <mode>   mode: gate | agent
const fs = require('node:fs');
const path = require('node:path');
const { Run } = require('../../src/core/run');
const { FakeAdapter } = require('../../src/adapters/fake');
const { spawnAgent, scrubEnv, endTree } = require('../../src/core/spawn');

const [home, workdir, mode] = process.argv.slice(2);
const say = (s) => process.stdout.write(s + '\n');

class SleeperAdapter {
  constructor() { this.agentPid = 0; this.stopped = new Promise((r) => { this.resolve = r; }); }
  async detect() { return { id: 'sleeper', version: '1', provider: 'nobody', local: true, authVar: '' }; }
  async *start(a) {
    const child = spawnAgent({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: a.workdir, env: scrubEnv(process.env) });
    this.agentPid = child.pid;
    say(`READY ${child.pid}`);
    await this.stopped;
  }
  async release() {}
  async cancel() { await endTree(this.agentPid, { graceMs: 1000 }); this.resolve(); }
}

let adapter;
let prompt;
if (mode === 'gate') {
  adapter = new FakeAdapter([{ step: { tool: 'shell', raw: 'git push origin main' }, writeFile: path.join(workdir, 'gated-step-ran') }, { finish: 'done' }]);
  prompt = {
    askGate: () => { say('READY gate'); return new Promise(() => {}); },
    askChoice: async () => 'stop', confirm: async () => 'yes', cancel() {},
  };
} else {
  adapter = new SleeperAdapter();
  prompt = { askGate: async () => 'no', askChoice: async () => 'stop', confirm: async () => 'yes' };
}

const run = new Run({
  home, adapter, task: 'child task', workdir, env: { PATH: process.env.PATH, RUNNER_HOME: home },
  interactive: true, handleSignals: true, stopGraceMs: 1000,
  hooks: { prompt, out: (s) => say(`OUT ${s}`) },
});
run.start().then((r) => { say('RESULT ' + JSON.stringify(r)); process.exit(0); }, (e) => { say('ERROR ' + e.message); process.exit(1); });
