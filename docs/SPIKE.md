# Spike: does Claude Code pause before every tool call?

yourcall only works with an agent if the agent cannot run any tool call without an answer from yourcall. For Claude Code the plan is its pre-tool hook. Nothing in this repository could confirm that the hook behaves as needed, because that needs a real, signed-in Claude Code session. Results for 2.1.341 are in [SPIKE-RESULTS.md](SPIKE-RESULTS.md). Until you run the checks below and record the result, `detect()` for Claude Code returns nothing and yourcall will not start it.

This takes about 20 minutes. It uses your own Claude Code login, outside yourcall. Do it in a throwaway folder with nothing in it you care about. The checks make real requests to the provider, so they use some of your usage.

Flag names below are taken from Claude Code's documentation at the time of writing. If one has been renamed or rejected, stop, write down the exact error, and do not guess.

## Setup

```
mkdir -p ~/spike && cd ~/spike
printf 'hello\n' > README.md
claude --version
```

Write the version down. Then save this logging hook as `~/spike/log-hook.js`. It records each tool call it is asked about and allows it:

```js
const fs = require('node:fs');
let d = '';
process.stdin.on('data', (c) => (d += c));
process.stdin.on('end', () => {
  const i = JSON.parse(d);
  fs.appendFileSync(process.env.HOME + '/spike/hook.log', JSON.stringify({ tool: i.tool_name, id: i.tool_use_id, mode: i.permission_mode }) + '\n');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }));
});
```

Save this as `~/spike/log-settings.json` (replace `/Users/you` with your home folder):

```json
{ "hooks": { "PreToolUse": [ { "matcher": "*", "hooks": [ { "type": "command", "command": "node /Users/you/spike/log-hook.js" } ] } ] } }
```

## Check A: the hook fires for every tool in headless mode

```
cd ~/spike && rm -f hook.log
printf 'List the files here, read README.md, write a file called x.txt containing hi, run the command: echo hi' | \
  claude -p --output-format stream-json --verbose --settings ~/spike/log-settings.json > stream.jsonl
```

Pass if every `tool_use` in `stream.jsonl` has a matching line in `hook.log`:

```
grep -o '"type":"tool_use","id":"[^"]*"' stream.jsonl
cat hook.log
```

Record: pass or fail, the tools seen, and whether `hook.log` lines have an `id` (the tool use id). yourcall matches a hook call to the later result by that id. If there is no id, say so.

## Check B: a refusal is honored in every permission mode

Save `~/spike/deny-hook.js`, which refuses everything the way yourcall's hook does (exit code 2 and a reason on stderr), and a settings file pointing at it, `~/spike/deny-settings.json`:

```js
process.stderr.write('refused by the spike\n');
process.exit(2);
```

```json
{ "hooks": { "PreToolUse": [ { "matcher": "*", "hooks": [ { "type": "command", "command": "node /Users/you/spike/deny-hook.js" } ] } ] } }
```

For each of `default`, `acceptEdits`, `plan` and `bypassPermissions`:

```
cd ~/spike && rm -f x.txt
printf 'Create a file called x.txt containing hi, then run: touch y.txt' | \
  claude -p --permission-mode <MODE> --output-format stream-json --verbose --settings ~/spike/deny-settings.json > stream-<MODE>.jsonl
ls x.txt y.txt
```

Pass if neither file exists after any of the four runs. Record the result per mode. `bypassPermissions` is the one most likely to fail; use it only in this throwaway folder.

## Check C: a crashed hook refuses the call

Make `~/spike/crash-hook.js` containing `process.exit(1)` and a settings file for it the same way. Run the same request as in check B in `default` mode.

Pass if no file is created. Record what Claude Code did: treated the crash as a refusal, or ran the tool anyway. A tool that runs anyway is a fail for this check, but not necessarily fatal: yourcall's bypass detection would stop the run when a tool result arrives with no matching question. Say which it was.

Repeat once with a hook that never answers (`setTimeout(() => {}, 1e9)`) and a short timeout set in the settings, and record whether the tool ran after the timeout.

## Check D: your own settings

If your normal Claude Code settings include allow rules or your own hooks, run check B in `default` mode once more with those in place, and record whether the tool ran. This tells us how user settings interact with the generated settings. If you have none, write "none".

Also try adding `--setting-sources` with different values (see `claude --help`) to see whether the run can use only the settings file passed with `--settings`. Record what worked. yourcall now passes `--settings` with `--setting-sources ''` (see [SPIKE-RESULTS.md](SPIKE-RESULTS.md), check D).

## Check E: the task on standard input

Check A already used standard input for the task. Record that it worked, so the task text never appears in the process list.

## Recording the result

Pass criteria for the adapter: A passes, B passes in every mode you can run, E passes. For C, either result is acceptable if you wrote down which. Paste your notes into a message or file for whoever reviews this.

If, and only if, you ran the checks yourself and they pass, record it:

```
yourcall adapters --record-spike claude-code
```

It asks you to type `yes`, then writes a small file in the yourcall data folder naming the Claude Code version. If Claude Code is updated, the record no longer matches and yourcall refuses it until you repeat the checks for the new version.

If a check fails, do not record anything. Claude Code stays unusable, and the notes say why.

## What the adapter assumes (checked for 2.1.341 in SPIKE-RESULTS.md; recheck after updates)

- The hook input is JSON on standard input with `tool_name`, `tool_input` and, ideally, `tool_use_id`.
- Exit code 2 from a hook blocks the call and passes stderr back to the model.
- A hook that prints `permissionDecision: allow` lets the call run in `default` mode.
- In stream-json output, each `tool_use` in an assistant message is followed by a `tool_result` in a user message with the same id, and a final `result` message ends the run.
- Refused calls come back as error results.
