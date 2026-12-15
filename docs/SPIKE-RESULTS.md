# Spike results: Claude Code 2.1.341

Run on 2026-12-14, macOS, in a throwaway folder (`~/spike`), following `docs/SPIKE.md`.

| Check | Result | Notes |
|---|---|---|
| A: hook fires for every tool | pass | 5 tool calls (Bash, Read, Read, Write, Bash); every one has a matching hook line with its `tool_use_id`. |
| B: refusal honored, `default` | pass | Both calls came back as error results; no files created. |
| B: `acceptEdits` | pass | Same. |
| B: `plan` | pass | One Write attempted and refused; no files. |
| B: `bypassPermissions` | pass | Both calls refused; no files. |
| C: crashed hook (`exit 1`), `default` | no file created | Not treated as a refusal by the hook itself: the call fell through to Claude Code's normal permission check, which refuses in headless `default` mode ("you haven't granted it yet"). |
| C: crashed hook, `bypassPermissions` (extra) | **tools ran** | x.txt and y.txt were created. A crashing hook does not block anything on its own. |
| C: hook that never answers (5 s timeout), `default` | no file created | Claude Code reported "A hook didn't answer in time, so it didn't check this action", then the normal permission check refused it. |
| D: own settings (85 allow rules, one SessionStart hook) | pass | Check B in `default` ran with these loaded and the refusal still held. |
| D: `--setting-sources ''` | pass | Accepted. With yourcall's exact flags (`default` mode, `--setting-sources ''`) the deny hook and the crashing hook both left no files. |
| E: task on standard input | pass | Check A took the task on stdin. |

## What this means for the adapter

- A, B and E pass, so the adapter's pass criteria are met.
- The safety of a crashed or hung hook comes from running in `default` mode, not from the hook. yourcall always passes `--permission-mode default` and `--setting-sources ''`; keep it that way. Under `bypassPermissions` a crashing hook lets tool calls through.
- The record is tied to Claude Code 2.1.341. After an update, repeat the checks.
