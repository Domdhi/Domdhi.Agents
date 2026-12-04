# Review cadence

One approach to reviewing planned work, run by `/run-todo` for an epic and by `/do` for a single task. `/todo` plans no reviews. This file is the single statement; the workflows point here instead of restating it.

## Purpose

A review exists to catch problems that cost more later than now: wrong behavior, a contract that later work builds on, a hole in money, data or access. The first review of a piece of work pays for itself. Every round after it finds less, and its fixes add code and tests of their own that the next round then reviews. On one project, seven re-review rounds on three finished epics took 60% of the build time, added more test lines than the original builds, and found nothing critical. A reviewer asked to find problems always finds some, so "until the reviewer is satisfied" is not a finish line. The finish line below is.

## Cadence

- **One review per epic, at the end.** "Epic" means the TODO being run. When its last wave has landed, one fresh `code-reviewer` reads the whole diff against the acceptance criteria. `security-auditor` joins in the same pass when firm line 2 applies. A later slice built after the core gets its own review of only its own diff.
- Before that, each group of stories gets Main Agent's own read of the diff, plus build, tests and acceptance checks.
- **Never** a review per story, a review per wave by default, a closure pass, a second opinion on a fix, or an outside review of a finished epic.

A single task (`/do`) is the same idea scaled down: at most one review at the end.

What deserves a real review is the kind of surface, not the story's size or label: code with logic, guards and scripts, persisted shapes and input validation, offline and data-loss paths, displayed numbers, and the first use of a contract. Prose and seed data need a read, except prose that states policy, authority, commands or numbers someone will act on.

## What counts as a finding

A finding that calls for a change carries **a failing example**: the input or sequence, what happens, what should happen, and who it hurts. "Could be safer", "consider" and "a mutant survives" with no wrong outcome are not findings.

| Finding | What happens to it |
|---|---|
| CRITICAL, or MAJOR with a failing example | Fixed in the one fix pass. Each bug gets one regression test, as a row in an existing test when one fits. |
| MAJOR with no failing example | Recorded as not shown. No change. |
| MINOR or NIT | Fixed in the same pass only when it is a small edit that needs no new test. Otherwise, one a user could run into becomes an acceptance line on the open story that uses that code; the rest are dropped, with one line in the report. |
| TEST-GAP (its only demand is another test) | Never written. |
| Belongs to a later story | One acceptance line on that story. No code now. |

A carried line that needs code goes on a story the run can build. A story that waits on the owner (a release, an account, a sign-off) gets only lines the owner checks; if no buildable story fits, add a small story to the next epic the run builds.

Severity is about harm in the shipped product, not about how wrong the code looks. CRITICAL: loses money or data, lets the wrong person in, or makes the product unusable. MAJOR: an ordinary user gets a wrong result. Everything else is MINOR or NIT.

## The fix pass

There is one. Fix the list above, then rerun **the review's own failing examples**, the affected tests and the gate. When they pass, the review is done. The reviewer already saw them fail, so nobody undoes a fix to watch one fail again. Do not dispatch a reviewer to look at the fixes, and do not look for more. A new problem met while fixing is fixed with its test if it is CRITICAL; otherwise it goes to a later story.

A fix that grows past about half an hour or spans several layers is a design change: it becomes a story of its own in the next epic that touches the code, unless the finding is CRITICAL.

## A finished epic stays finished

When the fix pass is green, the epic is closed. Its stories are never reopened, by the run, by the project manager, or because a later review found something. A later finding becomes a task on the story that will use the code; a CRITICAL one blocks that story from shipping until it is fixed there. `project-run.js` remembers which stories were recorded done and never runs them again.

## Firm lines

1. Build and tests pass before a wave (or task) is done.
2. A change to money, authentication or access gets one `security-auditor` review, in the run's review. **Access** means who can see or change what: permissions and row-level rules, credentials and secrets, untrusted input that reaches storage, auth or an external call, the shared request pipeline (middleware, route guards, cache headers), and release flags that gate who gets a feature. This is the one definition; workflows point here. A pure function that computes with money is covered by the code review; the security review is for a path an attacker or a wrong user can reach.
3. No push, deploy, publish or fleet sync without the owner's explicit go. Who approves each action and where it is enforced is in `.agents/startup-reference.md`, section Action authority.
4. The project's high-risk surface list (the paths its risk map marks HIGH, such as authentication, payments, migrations, secret handling, and the release and deploy tooling) has had one review before the next release, however the change landed. Work an epic's review already covered has had it.

## The decision log

After the review, add an entry to the plan:

```markdown
**Review**
- Reviewed: {scope, and by whom: code-reviewer / security-auditor / Main Agent read}
- Fixed now: {finding → fix, and the failing example or command that proves it}
- Moved: {finding → the later story that owns it}
- Dropped: {count, with one line each}
- Skipped or light: {what got no review or a light read, and why}
```
