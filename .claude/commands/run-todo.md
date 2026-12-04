---
description: Run /do on every story of a TODO, in parallel where it can, then gate, commit, review once and sweep
argument-hint: "[epic | TODO path] [--project] [--only] [--no-ask]"
---

<!-- Generated from .agents/skills/run-todo/references/workflow.md; edit the canonical source, then run node .claude/core/render-shared-agents.js. -->

# /run-todo

Build the next work from the TODO, sweep it, and go on to the next until only the owner's steps are left.

```bash
node .claude/core/telemetry-log.js run-todo   # best effort; continue if it fails
```

**Arguments:** `$ARGUMENTS` is an epic number, a TODO path, or blank.
- Blank, or `--project`, in a project with a master index (`docs/TODO_*.md`): run the whole project. Follow `.claude/skills/run-todo/references/project-mode.md`.
- An epic number or a path: run that one, then go on to the rest of the project. `--only` stops after it.
- `--no-ask`: nobody is watching. Follow `.claude/skills/run-todo/references/unattended.md` wherever a step says to ask.

## 1. Pick

Read the epic's checklist. Build every open story that is not owner-gated and whose dependencies are done. `node .claude/core/plan-check.js "{TODO}" --waves --open` prints them in order, in groups that can be built together. Stories in a `later` release slice wait for the owner's go.

Read `git status`. Never touch changes that are not yours. When `node .claude/core/gate.js verify-receipt --code` passes, the last gate covers this code and no new one is needed. Otherwise run `gate.js test`, and write nothing, the plan included, until it ends. If it fails, fix that first. If the TODO has open owner decisions, ask them all once, now.

## 2. Plan

Read the code the epic touches and recall any project memory about it. Write a short plan to `docs/.output/plans/{YYMMDD-HHMM}-run-todo-{slug}.md`: the groups, who builds what, and anything the TODO got wrong. Each story owns every file it must change. When two stories need the same file, order them; never keep one off a file it needs. A new screen, route or command also needs the edit that connects it to its parent, and the plan names the story that makes it. Resuming: the ticked boxes and `git log` say what is done.

## 3. Build a group

Start one builder agent per story, all at once, in one message (`general-purpose`, the standard tier). This run is told to use subagents, even when it is itself a child task. Wait for builders and checks in the foreground, in the same turn: never end a turn to wait for background work, because an unattended run has nobody to wake it. Every builder gets the same instructions: **`/do`**.

> Run `/do {story ID} --build-only` from `{TODO}` (the Skill tool, or read and follow `.claude/skills/do/references/workflow.md`). You own: {files}. Builders working now own {their files}: leave those alone. Any other file the story needs is yours too; name it in your report. {Names other stories rely on, and anything in the plan that corrects the story.} Do not edit working code to see a test fail, and run no git command that changes files.

Keep the brief to a few lines. Do not restate how to build or design the story's inside: the builder reads the code and decides. A name or rule that several stories share goes in the plan, and a correction goes on the story. If builders keep getting something wrong, fix `/do` or the story, not the brief. The brief's last sentence stays word for word. A single story you can build yourself, as well as one whose files subagents may not edit, with the same `/do` steps. Two stories that change the same file go one after the other, or see `.claude/skills/run-todo/references/worktrees.md`.

Read what comes back against the acceptance criteria. Fix mismatches.

## 4. Check

```bash
node .claude/core/gate.js test
```

Nobody edits files while it runs. If it fails, find the cause before changing anything. The same failure three times on one story: set the story aside as `[!]` with one line saying why, undo only that story's edits, and go on. A `[manual]` criterion nobody in the run can check does not hold the story back: move it, still open, to the owner or release story that will check it.

## 5. Commit the group

Tick a criterion only when you have seen it work. Hold the builder's report against every line on the story, carried lines included: a line it does not name is not done. Tick the story with `[x]` on its `## Story` heading, which is what the project run counts. Stage exact paths, write the message to `docs/.output/.state/.commit-msg`, and run `node .claude/core/commit.js`. Never push or deploy. Then build the next group.

## 6. Review once

When the epic's last group is in and it changed something a person opens or runs, start it once locally and use it, and fix what is broken. Then one fresh `code-reviewer` reads the whole epic's diff against its acceptance criteria. Add `security-auditor` in the same pass when the review cadence's firm line 2 applies: money, login or access on a path a wrong user or an attacker can reach. This is the only review the epic gets. Follow `.claude/skills/code-review/references/review-cadence.md`: a finding needs a failing example.

Fix the critical and serious ones once, rerun those examples and the gate, and commit. The reviewer already saw each example fail: never undo a fix to see it fail again. Quick small fixes that need no new test are fine. A remaining finding a user could run into becomes an acceptance line on the open story that uses that code; drop the rest. Nobody reviews the fixes.

## 7. Close

Run `node .claude/core/status.js --regen-master` when there is a master index. Add to the plan: what was built, the review result, and the owner's steps. A finished epic does not reopen. Something found later becomes a line on the story that uses that code, and a line that needs code goes on a story the run can build, never one that waits on the owner (see the review cadence).

## 8. Sweep

Run `/sweep {epic}` if installed. Then, unless `--only` was passed, run the next epic. Never ask "continue?" and never end by naming the next epic.
