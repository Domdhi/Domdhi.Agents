# The whole project

The session that starts this is the project manager. It picks each epic, starts it, waits, and records it. It writes no product code.

1. **Next.** `node .claude/core/project-run.js next`
   - `create-checklist`: run `/create-project-epics-todo` for that epic, commit it, and go to 1.
   - `run`: start the epic (below).
   - `complete`: go to **The end**.
2. **Run it** in its own session on the deep tier, one epic at a time in a shared checkout:
   - **T3:** `delegate_task` (call `orchestrator_capabilities` once first), in the same checkout, with the current provider's deep-tier model.
   - **Claude Code:** `claude -p "/run-todo {checklist} --only --no-ask"` with the deep-tier model.
   - **Codex:** a child task on the deep role.
   - None available: run it here.

   ```
   You are the epic agent for Epic {N} ({title}). Run `/run-todo {checklist} --only --no-ask` to completion in this
   checkout. Start builder subagents that run `/do` on the stories, as that workflow says: you are told to use subagents. Skip
   owner-gated stories. Never stop to ask. Do not push or deploy. Add no reviews beyond the one the workflow names.
   End with: stories done/total, the last commit, hours, review findings by severity and what became of each,
   tests added, anything done differently from the workflows and why, any toolkit instruction that was wrong or
   missing (quote it), and the owner's steps.
   ```
3. **Record.** When it reports, run `node .claude/core/project-run.js record --epic {N}`, commit the master index, and show one line. An epic that made no progress is marked stalled and skipped.
4. **Improve the toolkit.** Check each fault the report names against the toolkit's text and the run's own commits. Send a real toolkit fault to whoever maintains the toolkit: its own session or thread if one is watching this run, otherwise one `/intake` capture. Install a toolkit fix between epics, never during one. A fault only this project has goes in its next `/sweep` if installed. Then go to 1.

Do not order another review of a finished epic, and do not reopen its stories. `next` never runs a recorded story again.

**Resume:** run `/run-todo --project` again. The checklists and `docs/.output/.state/project-run.json` hold the position.

## The end

Run `node .claude/core/project-run.js gated`. Write one report to `docs/.output/plans/{YYMMDD-HHMM}-run-project-{project}.md`: what was built, the owner's steps and what each unblocks, what waits on them, anything stalled, manual checks, the toolkit faults found and what became of each, and the last gate result. Commit it, show it, and stop.
