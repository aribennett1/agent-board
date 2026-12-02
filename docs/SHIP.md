# Shipping the Action Board

Production is `origin/main`, served from `/workspace/agent-board-live`.

`/workspace/agent-board` is a working checkout (other worktrees hang off it). It is not the live server. Committing there without pushing to `origin/main` and deploying the live tree is how fixes go missing.

## Do this

1. `git fetch origin` and create a worktree from `origin/main`, not from a dirty local `main`.
2. Rebase onto `origin/main`, run the focused tests, then `/usr/bin/git push --no-verify origin HEAD:main`. No force-push.
3. In `/workspace/agent-board-live` only: `git pull --ff-only` or, when it is detached, `git fetch && git checkout --detach origin/main`. Build the UI (`cd ui && npm run -s build`). That writes `ui/dist/build-stamp.json`.
4. Restart **only** the node pid listening on :8787. The supervisor in tmux session `agent-board` will start it again from `/workspace/agent-board-live`. Never kill the tmux server or the `agent-board` session to pick up a new build.
5. Confirm by process cwd and cmdline that the server is `/workspace/agent-board-live`, that `/api/version` names the new UI asset, and that `build-stamp.json` matches the current `ui` source.

## Do not

- Treat `/workspace/agent-board` as the deploy directory.
- Restart or kill tmux to pick up a board change.
- Print `.env` values. Check key names only.
