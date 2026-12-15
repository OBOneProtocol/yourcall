# yourcall

yourcall runs one task on one coding agent and keeps you in charge. The agent does the work. yourcall sits between you and the agent, and it is the part that can say "wait".

Every step the agent wants to take is checked first. Reading files is allowed. Anything that could change something, send something, or cost something stops and waits for you to type `yes`. Everything that happens is written down in a log you can read afterwards.

This is stage 1 of a larger plan. It is a command-line tool and a small library for Node.js, with no runtime dependencies.

## What it never does without asking

It will not push, post, delete, pay, send a message or install anything until you type the word `yes`. The same goes for any command it does not recognize as read-only, for changes to files, and for any connection to the internet (including `git clone`).

How the asking works:

- Nothing is selected when a question appears. Pressing Enter alone does nothing.
- Only the full word `yes` (or `no`) followed by Enter answers. Arrow keys and the digits 1 and 2 never answer.
- There is no countdown, no "approve all" and no timeout. If you walk away, the run waits.
- With no terminal to ask on, every question is answered `no`.
- An approval covers one step, once. It is tied to the exact command that was shown.

It also never asks for a password or code inside the chat. If an agent asks for one, yourcall drops the message and tells you to sign in through the provider's own tool.

## How to stop it

- Press Ctrl+C, or run `yourcall stop` from another terminal.
- Anything waiting for your answer is closed as declined, and that step does not run.
- The agent's whole process tree is ended within 5 seconds, or killed.
- At the end it tells you how many steps finished and lists any files a half-finished step touched.

## Install

You need Node.js 22 or newer.

```
git clone https://github.com/OBOneProtocol/yourcall.git
cd yourcall
npm link
```

`npm link` puts `yourcall` on your path. You can also run `node bin/yourcall.js` directly. Nothing else gets installed, because there are no dependencies.

## Quick start

```
yourcall setup
yourcall run "help me understand this repo" --dir /path/to/folder
```

`setup` asks three questions: which agent, which folder, and whether to keep the safe defaults. For a repository you do not have yet, use `--repo https://github.com/someone/project` and it makes a new folder for it. The first walkthrough is in [docs/FIRST-RUN.md](docs/FIRST-RUN.md).

Other commands:

| Command | What it does |
|---|---|
| `yourcall feed [run]` | one line per thing that happened; `--detail 14` shows entry 14 in full |
| `yourcall audit verify` | checks the approval record and reports the first bad line |
| `yourcall policy check [file]` | checks a policy file |
| `yourcall about` | the three-sentence summary; `about --data` says what data goes where |
| `yourcall adapters` | which agents can be used, and why not if one cannot |

Add `--plain` (or set `NO_COLOR`) for output with no styling.

## What gets written down, and where

Your run record stays on this computer, in the user data folder (`~/Library/Application Support/yourcall` on macOS, `$XDG_DATA_HOME/yourcall` on Linux, `%APPDATA%\yourcall` on Windows). Set `YOURCALL_HOME` to use another folder. The record lives outside the folder the agent works in.

- `feed.jsonl` for each run: what happened, in plain words.
- `audit.jsonl`: every question shown and every answer, chained with an HMAC so edits and deletions are detected. Only the running process writes it.
- The policy and the key used to seal the audit log.

yourcall sends nothing anywhere and has no telemetry. The agent you choose sends your task, the files it reads and the results of commands to its provider. Before the first run, the screen names that provider.

## The policy file

`yourcall.policy.json` lists which kinds of step ask (`ask`) or are refused outright (`deny`). With no file, everything asks. Anything other than `ask` or `deny` is an error, so a gate cannot be switched off. A policy file found in the project folder is only a proposal: the next run shows you the differences and needs a typed `yes` before it is used.

## Limits

Please read these.

- **Stage 1 has no OS sandbox.** yourcall cannot keep the agent inside one folder. Path rules are checked by yourcall before it asks, not enforced by the operating system. A command you approve can touch anything your account can touch. That is why every command outside a short read-only list asks first.
- The audit log's seal key is stored on the same computer. It catches accidents and casual edits. A hostile process running as you could read the key. The sandbox in a later stage is what addresses that.
- The Claude Code adapter has been checked against Claude Code 2.1.341 with the manual check in [docs/SPIKE.md](docs/SPIKE.md); results are in [docs/SPIKE-RESULTS.md](docs/SPIKE-RESULTS.md). The record is tied to that version: after a Claude Code update, `yourcall adapters` reports the adapter as not usable until you run the check again and record it with `yourcall adapters --record-spike claude-code`.
- Windows paths (named pipes, `taskkill`, the fsync fallback) are written but have not been run on Windows.
- No hand off, resume or undo yet. Edits are asked about as file changes and the prompt says plainly that they cannot be undone by yourcall.
- One run at a time.
- Masking covers the plain, base64 and URL-encoded forms of known secrets, as whole values. It cannot catch a secret that has been split up, encrypted or re-encoded some other way.

## Development

```
npm test
```

Tests use `node:test`, run offline, and use a scripted fake agent plus a stand-in program for the Claude Code process. They never use a real login or key.

## License

Apache-2.0. See [LICENSE](LICENSE). Copyright 2026 Jesse Obymako.
