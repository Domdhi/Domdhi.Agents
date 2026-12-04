# Two builders, same file

Building one after the other is the default. Use worktrees only when the wait costs more than the merge.

1. `git worktree add -b {story} {path outside the repo} HEAD`, one per builder, with its dependencies installed or linked. Set-up and location: the `using-git-worktrees` skill.
2. Tell the builder its absolute path and to work only there, with no commits (`/do {story} --build-only` already says so).
3. When all have reported, commit each in its worktree, then in the main checkout `git cherry-pick --no-commit` them one at a time. Resolve conflicts by hand. Never stash, reset or discard.
4. Run the gate once, in the main checkout, and commit the group.
5. Remove only the worktrees you made, with no `--force`. One that still holds changes stays, and you say so.
