# First run: "help me understand this GitHub repo"

This is the stage 1 exit scenario. Someone who has not seen the tool should be able to finish it from the first-run text alone. Try it on macOS, Linux and Windows. Windows has not been tried yet.

You need Node.js 22 or newer, and an agent that `runner-core adapters` lists as ready. Right now that means completing [SPIKE.md](SPIKE.md) for Claude Code first.

## Steps

1. Run `runner-core setup`. Answer the three questions: the agent, the folder, and whether to keep the safe defaults. Keeping them is the right choice for a first run.

2. Run one of these:

   - A repository you already have: `runner-core run "help me understand this repo" --dir /path/to/repo`
   - A repository address: `runner-core run "help me understand this repo" --repo https://github.com/someone/project`

   With `--repo`, runner-core makes a new empty folder named `runner-core-<project>` next to where you are and tells the agent to clone into it.

3. Before anything starts you see the first-run text (once), the line naming who receives your task and files, and the line saying this version cannot keep the agent inside one folder. Read them. Nothing has happened yet.

4. For an address, the clone appears as a question:

   ```
   What happens:     Connect to the internet (command: git clone https://github.com/someone/project .)
   What it affects:  It downloads or sends data. Nothing is changed online by a plain download.
   Can it be undone: Yes, easily, for a download: delete the new files.

   Type yes to do it, or no to stop this step.
   >
   ```

   Type `yes` and press Enter. Pressing Enter alone, an arrow key, or the digits 1 and 2 do nothing.

5. After that the agent only reads: listing files, reading files, `git log`. Those appear in the feed as lines such as `Read README.md (ok)` without a question. Anything else, including any command runner-core does not recognize, asks first.

6. The run ends with the agent's own summary of what the project does, how it is laid out and which files matter. Lines from the agent always start with `Agent says:`, so they are not mistaken for runner-core's own record.

7. Look back at what happened:

   ```
   runner-core feed
   runner-core audit verify
   ```

## Stop test

Do the run a second time and press Ctrl+C at the clone question, and again later while the agent is working. You should see:

```
Stopping. Nothing new will start. This takes up to 5 seconds.
Stopped. <n> steps done. Half done, check these: <files, or none>.
```

Anything that was running when you stopped is listed by name.

## What to check

- The clone question appeared once, and the reads did not ask.
- Typing anything other than the full word did not approve.
- Ctrl+C ended the run, and the step that was waiting never ran.
- `runner-core audit verify` reports an intact log.
- Nothing was written inside the project folder by runner-core itself.
