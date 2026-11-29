# Box start scripts

These are the versioned copies of the start scripts used on the Grok Bot box.
The live copies that actually run at boot live in `/workspace/agent-board-ops/`
(on the persistent disk, outside this checkout), so a branch change cannot
break startup.

On this box, `start-desktop.sh` is not a full session manager, systemd is
offline, and cron is not installed. The boot hook is a `PATH` wrapper at
`/home/box/.local/bin/xfce4-panel` (plus a non-blocking `~/.bashrc` fallback).
See `/workspace/agent-board-ops/README.md` for paths and box-replacement notes.

`start-box.sh` starts Tailscale in userspace networking if needed, restores
`tailscale serve --bg 8787` (never funnel), and runs the board in tmux session
`agent-board` under a crash-restart loop. It is idempotent.

## Box restore (GB-66)

"Update Bot's computer" keeps `/workspace` and `/home/box` but removes installed packages, `/usr/local`, and most of `/etc` and `/var`.
`/workspace/box-restore/restore.sh` puts back everything the board and the bots need: Docker (docker-ce from Docker's repo, data-root
`/workspace/docker-data`), the shared Sail stack (`/workspace/sail-shared`), tailscale (state backup, userspace tailscaled, serve 443 -> 8787,
never funnel), node, gh, ffmpeg/git/jq/curl/tmux, and Claude Code if missing. Then it runs `start.sh` and checks that the board returns 200.

- **Auto-run:** `start.sh` / `start-box.sh` (from the xfce4-panel boot hook) and the `~/.bashrc` block both run `restore.sh --auto` first. That is a
  read-only check (<2s). If anything is missing, it starts a full restore in the background (flock, 10 min backoff).
- **Hourly:** `backup-board-loop.sh` runs `restore.sh --backup`: package lists and versions, the Tailscale state backup (only when it changed),
  and daily Sail Postgres dumps in `/workspace/box-restore/pgdump/` (dir 700, files 600).
- **By hand:** `restore.sh --check` (lists present/missing, changes nothing), `restore.sh` (restore), `restore.sh --backup [--force-pg]`.
- **Log:** `/workspace/box-restore/restore.log`.
