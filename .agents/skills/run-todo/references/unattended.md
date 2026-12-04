# Unattended (`--no-ask`)

Nobody can answer, so nothing waits.

- **An owner decision or missing access:** use the TODO's recommended option when it has one. A task that says the owner confirms or approves it is never ticked as written: reword it to `chosen: {X}, owner not asked`, then tick it, and list the choice in the plan's owner's steps. Otherwise mark the story `[!]` with what the owner must do, and build the rest.
- **Changes in the tree that are not yours:** stop before touching them and report the paths.
- **The baseline build or tests fail and you cannot fix it:** stop and report it.
- **Nothing left that can be built:** finish steps 6 to 8 for what was built, and report.

Leave the tree committed or say exactly which files are not. Never guess a credential, push, deploy or spend money.
