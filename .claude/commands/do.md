---
description: Execute a single task — from conversation context, a TODO story, or ad-hoc request
argument-hint: "[story ID | task description] [--build-only] [--e2e] [--no-ask]"
---

<!-- Generated from .agents/skills/do/references/workflow.md; edit the canonical source, then run node .claude/core/render-shared-agents.js. -->

# /do

Build one item. `/todo` writes the list, `/do` builds one line of it, `/run-todo` runs `/do` on every line, in parallel where it can.

```bash
node .claude/core/telemetry-log.js do   # best effort; continue if it fails
```

**Arguments:** `$ARGUMENTS` is a story ID, a description, or blank. Blank: the thing just discussed, else the next open story in the checklist.
- `--build-only`: you are a builder for `/run-todo`. Do steps 1 to 4, then report. It runs the full gate, ticks the list and commits.
- `--e2e`: the full gate also runs `gate.js e2e`.
- `--no-ask`: nobody is watching. Where a step says to ask, stop and say what is needed.
- `--run-id`: a scheduler's label. Ignore it.

One item only. If it turns out to be several, say so and use `/todo`. A story that is already `[x]` has nothing to do.

## 1. Read

The story with its acceptance criteria and research notes, the real files it touches, the code that calls them, and one similar thing already in the project. Recall memory: `node .claude/core/memory-manager.js search "{keywords}"`. Check the story's claims against the code; the code wins.

Not `--build-only`: read `git status`, never touch changes that are not yours, follow the project's branch rule, and mark the story `[>]`.

## 2. Test

Write one test per acceptance criterion. Money, locks, login and data loss also get their failure cases. Test behavior, not wording or tuning values. A fake refuses whatever the real thing would refuse. Never break working code to watch a test fail: flipping a comparison or deleting a line to see a test go red, then restoring it (a "mutation check"), is exactly that. A test reaches the state a criterion starts from the way the product does, not by writing that state directly, and checks "shown" through what the screen reads. Docs and settings need none, and a fix to something an existing test covers uses that test.

## 3. Build

The smallest change that meets the criteria, in the project's own style. Use what exists before writing something new. Fix what your change breaks next to it. Decide the small things yourself and mention them; ask only when a choice changes what the owner gets.

## 4. Check

Run the story's own tests and every `verify:` command on it, in the foreground. Read the change once against each criterion: is it really met, including the empty, wrong and failing cases it implies? Never say something is covered that you did not check. When a check fails, find the cause before changing anything.

**`--build-only` ends here.** Commit nothing, run no git command that changes files (stash, checkout, restore, reset, clean), and leave the list and the full gate alone. The last line is DONE, DONE_WITH_CONCERNS, BLOCKED or NEEDS_CONTEXT, after: each criterion with the test or command that shows it, the files changed, and anything another story needs to know.

## 5. Gate

```bash
node .claude/core/gate.js test
```

The same failure three times: stop, undo nothing, mark the story `[!]` with one line saying why, and report.

A change to login, permissions, secrets, payments or untrusted input gets one `security-auditor` pass now. Fix what comes with a failing example, rerun the gate, and stop there. Nothing else gets a review. See `.claude/skills/code-review/references/review-cadence.md`.

## 6. Commit

Tick only the criteria you saw work, then the story on its heading; list `[manual]` ones for the owner. Run `node .claude/core/status.js --regen-master` when there is a master index. Stage exact paths, write the message to `docs/.output/.state/.commit-msg`, and run `node .claude/core/commit.js`. Never push or deploy.

Say what changed, how you know it works, and what is next.
