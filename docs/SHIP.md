# Shipping the Action Board

Production is `origin/main`, served from `/workspace/agent-board`.

`/workspace/agent-board` is the only checkout: the server and every bot run from it, so it stays on `main` = `origin/main`. Never edit, commit or check out another branch there; build in a worktree. A push that is not pulled there is not live.

## Do this

1. `git fetch origin` and create a worktree from `origin/main`, not from a dirty local `main`.
2. Rebase onto `origin/main`, run the focused tests, then push with eric-skills `hooks/bin/push -- origin HEAD:main` (after `hooks/bin/ci` and `write-approval`). No force-push.
3. In `/workspace/agent-board`: `git pull --ff-only`. Build the UI (`cd ui && npm run -s build`). That writes `ui/dist/build-stamp.json`.
4. Restart **only** the node pid listening on :8787. The supervisor in tmux session `agent-board` will start it again from `/workspace/agent-board`. Never kill the tmux server or the `agent-board` session to pick up a new build.
5. Confirm by process cwd and cmdline that the server is `/workspace/agent-board`, that `/api/version` names the new UI asset, and that `build-stamp.json` matches the current `ui` source.

## Do not

- Make a second checkout for serving or for bots to run.
- Restart or kill tmux to pick up a board change.
- Print `.env` values. Check key names only.
