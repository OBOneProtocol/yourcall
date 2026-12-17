#!/usr/bin/env node
'use strict';

// A scripted stand-in for an AI agent. It is NOT an AI and it is not Claude: it
// does the same three things every time. It speaks the same shape as Claude
// Code (a settings file with a pre-tool hook, and stream-json lines on stdout),
// so yourcall's real run, gate, hook and audit code handle it unchanged.
// It never opens a network connection and only touches the folder it runs in.
// Usage: agent.js --settings <file>   (the task arrives on stdin)

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const settingsFile = args[args.indexOf('--settings') + 1];
const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
const hookCommand = settings.hooks.PreToolUse[0].hooks[0].command;
fs.readFileSync(0, 'utf8'); // the task; the script does not depend on it

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const say = (text) => emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

/** Ask the pre-tool hook first, exactly as Claude Code does. Returns true if allowed. */
function useTool(id, name, input) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const r = spawnSync('/bin/sh', ['-c', hookCommand], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: id }),
    encoding: 'utf8',
  });
  return r.status === 0 && r.stdout.includes('"allow"');
}

function toolResult(id, ok) {
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !ok, content: ok ? 'ok' : 'refused' }] } });
}

const folder = process.cwd();
const notes = path.join(folder, 'notes.txt');
const todo = path.join(folder, 'todo.txt');
const OLD = '- [ ] water the plants';
const NEW = '- [x] water the plants';

say('Hello. I am a scripted demo, not a real AI. First I will read notes.txt.');
const readOk = useTool('toolu_1', 'Read', { file_path: notes });
if (readOk) fs.readFileSync(notes, 'utf8');
toolResult('toolu_1', readOk);

say('The notes say to tick off the plants. I want to change one line in todo.txt.');
const editOk = useTool('toolu_2', 'Edit', { file_path: todo, old_string: OLD, new_string: NEW });
if (editOk) fs.writeFileSync(todo, fs.readFileSync(todo, 'utf8').replace(OLD, NEW));
toolResult('toolu_2', editOk);

say(editOk ? 'The change was made. That is everything I wanted to do.' : 'The change was refused, so I left todo.txt alone. That is everything I wanted to do.');
emit({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
