'use strict';
// Stands in for the Claude Code program in tests. It is NOT Claude: it only
// speaks the same shape (settings file, pre-tool hook, stream-json lines).
// argv: <script.json> then the flags the adapter passes.
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const [scriptFile, ...args] = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.0.1 (Claude Code)'); process.exit(0); }

const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
const hookCommand = settings.hooks.PreToolUse[0].hooks[0].command;
const script = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
const task = fs.readFileSync(0, 'utf8');
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
fs.writeFileSync(script.reportFile, JSON.stringify({ args, task, cwdIsTTY: process.stdin.isTTY || false, env: process.env }));

emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Starting.' }] } });
script.steps.forEach((s, i) => {
  const id = `toolu_${i}`;
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: s.name, input: s.input }] } });
  let allowed = false;
  if (!s.skipHook) {
    const r = spawnSync('/bin/sh', ['-c', hookCommand], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: s.name, tool_input: s.input, tool_use_id: id }),
      encoding: 'utf8',
    });
    allowed = r.status === 0 && r.stdout.includes('"allow"');
  } else {
    allowed = true; // a tool that ran without asking
  }
  if (allowed && s.marker) fs.writeFileSync(s.marker, 'ran');
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !allowed, content: allowed ? 'ok' : 'refused' }] } });
});
emit({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
