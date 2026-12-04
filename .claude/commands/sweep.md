---
description: Autonomous post-work maintenance sweep — code review → retro (+ doc-drift check) → implement recommendations → promote → optimize agents → defrag → health (memory + .claude/ templates audit) → timeline refresh. One command, auto-approved, report at end.
argument-hint: "[PR range / epic names — e.g. '109-128' or 'Auth,Billing,Search'] [--review-scope high-risk|systemic|all] [--gated] [--skip 1,4]"
---

<!-- Generated from .agents/skills/sweep/references/workflow.md; edit the canonical source, then run node .claude/core/render-shared-agents.js. -->

# /sweep

Learn from finished work and make this project easier to build next time. It does no code review; `/run-todo` already did one.

```bash
node .claude/core/telemetry-log.js sweep   # best effort; continue if it fails
```

**Arguments:** `$ARGUMENTS`. An epic (`/sweep 9`) runs the epic sweep, and `/run-todo` calls it that way. Blank runs the full sweep, for the end of a phase. Everything is auto-approved; nothing is pushed.

## Epic sweep

### 1. What slowed it down

Read what actually happened: the epic's plan and commits, the agent issue log (`docs/.output/evolution/agents/`), the failure ledger (`docs/.output/.state/telemetry/gate-failures.jsonl`), and the owner's corrections. Look for the same error twice, work done again, instructions that were wrong or ignored, steps that cost time and caught nothing, and docs that no longer match the code (`/review:check-sync` when the epic changed what they describe).

Write down four numbers in the epic's plan: hours, reviews run, test lines per source line (`node .claude/core/test-cost.js --range {first}^..{last}`), and gate failures. Compare them with the last epics. If an earlier sweep's change made them worse, undo that change.

### 2. The waiting lessons

Run `node .claude/core/memory-capture.js list` and go through all of them:
- A fact worth knowing later: `memory-capture.js promote {id}`.
- A better way to do something: put it in the skill that covers it (step 3), then `discard`.
- A bug rule: it belongs in the code or on the story that needs it. Put it there, then `discard`.
- Wrong, already known, only about that session, or private and not about building: `discard`.

Process the older inbox the same way: `node .claude/core/memory-manager.js inbox-list`, then `inbox-promote` or `inbox-discard`.

### 3. Fix what the epic showed needs fixing

Fix this project's skills, roles and scripts, as many as the epic calls for. Each fix points at something that really happened, never at "might be nice". If nothing went wrong, nothing changes.

Edit or remove before adding. Turn a step a person or agent keeps repeating into a script. In a project, edit its own skills directly, and put changes to a toolkit skill or role in a project-additions section so an update keeps them: `<!-- @@project-additions -->` at the end of the file, or a `<!-- @@project-additions:start -->` / `:end` fence inside it. A project may also say there which toolkit step it skips. Render after editing: `node .claude/core/render-shared-agents.js`. A problem in the toolkit itself also gets one `/intake` note.

Leave alone: the safety stops for secrets, deletes, pushes and deploys, the gate, and anything that would make a failing check pass.

### 4. Check and commit

Run `node .claude/core/skill-conformance.js` when a skill changed, and `node .claude/core/gate.js test` when code or a script changed. Undo a fix that breaks either. Commit exact paths with `node .claude/core/commit.js`: `chore: sweep epic {N}`, one line per change with the reason. Report what changed in a few lines.

## Full sweep

The epic sweep over everything since the last sweep, then:
1. **Promote:** `node .claude/core/memory-promoter.js scan --top 15`. Move the ones with score at least 0.9 and confidence at least 0.7 into the skill or project file they belong in, then `memory-promoter.js mark {slug} {target}`.
2. **Agents:** compare each role's Project Context with the real codebase and fix what drifted (`/review:optimize-agents --fix`, without its reviewer).
3. **Defrag:** merge duplicate memories and link related ones, as `/review:memory-defrag` does. Never lose an evidence link.
4. **Health:** `memory-manager.js lint`, `memory-manager.js decay-report` and `/review:check-templates`. Fix what the sweep broke.
5. **Timeline:** `node .claude/core/gen-timeline.js`.

Commit each with its exact paths. End with what changed and only the decisions that are really the owner's.
