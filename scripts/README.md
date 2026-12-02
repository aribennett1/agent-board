# Box start scripts

These are the versioned copies of the start scripts used on the Grok Bot box.
The live copies that actually run at boot live in `/workspace/agent-board-ops/`
(on the persistent disk, outside this checkout), so a branch change cannot
break startup.

On this box, `start-desktop.sh` is not a full session manager, systemd is
offline, and cron is not installed. The boot hook is a `PATH` wrapper at
`/home/box/.local/bin/xfce4-panel` (plus a non-blocking `~/.bashrc` fallback).
See `/workspace/agent-board-ops/README.md` for paths and box-replacement notes.

The process that serves port 8787 runs from `/workspace/agent-board-live` (origin/main). See [docs/SHIP.md](../docs/SHIP.md). `/workspace/agent-board` is a working checkout, not production.

`start-box.sh` starts Tailscale in userspace networking if needed, restores
`tailscale serve --bg 8787` (never funnel), and runs the board in tmux session
`agent-board` under a crash-restart loop. It is idempotent.

## Restoring the box

"Update Bot's computer" can remove installed packages and most of `/etc` and `/var`, and `/workspace` may come back from an older snapshot.
`restore-box.sh` puts back what the board needs, each step idempotent:

1. Tailscale from its official apt repo, and Docker (`docker.io`, compose, buildx) with data-root `/workspace/docker-data`; dockerd is started by hand (no systemd).
2. Tailscale state: copied back from `/workspace/box-restore/tailscale-state` (root, 700, outside the repo, never committed), then userspace `tailscaled`,
   `tailscale up` without `--reset`, and `tailscale serve --bg --https=443 http://127.0.0.1:8787` (tailnet only, never funnel). If a sign-in is needed, the login URL goes to the log.
3. `npm ci` (root and `ui/`) when deps are missing or stale, and `npm run build` when `ui/dist` is missing or older than `ui/src`.
4. Private extras: every executable `*.sh` in `/workspace/agent-board-ops/restore.d/` (for example a Sail stack for another project).
5. The board under its tmux supervisor, then a health check that `/__ab/board` returns 200.

- **Auto-run:** `start-box.sh` and the `~/.bashrc` block run `restore-box.sh --auto` first: a local check (<2s, no network) that starts the full restore in the background only when something is missing.
- **By hand:** `scripts/restore-box.sh`.
- **Log:** `/workspace/agent-board-data/restore.log` (ends with `restore: OK` or `restore: FAILED steps=...`).
