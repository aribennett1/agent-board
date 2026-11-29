#!/usr/bin/env bash
# Rebuild what a box reset wipes: Tailscale, Docker, node deps, private extras, then the board.
# Idempotent. Usage: restore-box.sh [--auto]
#   --auto  quick local check (<2s, no network); if anything is missing, run the full restore in the background.
# Log: /workspace/agent-board-data/restore.log. Tailscale state is kept outside the repo (root 700) and never committed.
set -uo pipefail

REPO=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
SELF="${REPO}/scripts/restore-box.sh"
DATA_DIR=/workspace/agent-board-data
LOG=${DATA_DIR}/restore.log
LOCK=${DATA_DIR}/restore.lock
TS_LIVE=/var/lib/tailscale
TS_SOCKET=/run/tailscale/tailscaled.sock
TS_BACKUP=${BOX_TS_BACKUP:-/workspace/box-restore/tailscale-state}
TS_LEGACY=${DATA_DIR}/tailscale-state
EXTRA_DIR=${BOX_RESTORE_EXTRA_DIR:-/workspace/agent-board-ops/restore.d}
OPS_START=/workspace/agent-board-ops/start.sh
PORT=8787

mkdir -p "${DATA_DIR}"
log() { printf '%s %s\n' "$(date -Iseconds)" "$*" >>"${LOG}"; }
board_up() { [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/__ab/board")" = 200 ]; }
ts_state() {
  sudo -n tailscale --socket="${TS_SOCKET}" status --json 2>/dev/null \
    | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("BackendState",""))
except Exception: print("")'
}

if [ "${1:-}" = "--auto" ]; then
  missing=""
  for b in tailscale /usr/sbin/tailscaled docker /usr/sbin/dockerd; do command -v "$b" >/dev/null 2>&1 || missing+=" $b"; done
  docker compose version >/dev/null 2>&1 || missing+=" compose"
  [ -d "${REPO}/node_modules" ] || missing+=" node_modules"
  [ -d "${REPO}/ui/node_modules" ] || missing+=" ui/node_modules"
  [ -f "${REPO}/ui/dist/index.html" ] || missing+=" ui/dist"
  pgrep -x tailscaled >/dev/null || missing+=" tailscaled"
  pgrep -x dockerd >/dev/null || missing+=" dockerd"
  if [ -n "${missing}" ]; then
    log "auto: missing${missing}; starting full restore"
    nohup "${SELF}" 9>&- >/dev/null 2>&1 &
  fi
  exit 0
fi

exec 9>"${LOCK}"
flock -n 9 || exit 0
failed=()
step() { local name=$1; shift; log "step ${name}: start"; if "$@" >>"${LOG}" 2>&1; then log "step ${name}: ok"; else log "step ${name}: FAILED"; failed+=("${name}"); fi; }

apt_install() { sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"; }

install_tailscale() {
  command -v tailscale >/dev/null && [ -x /usr/sbin/tailscaled ] && return 0
  local codename; codename=$(. /etc/os-release && echo "${VERSION_CODENAME}")
  curl -fsSL "https://pkgs.tailscale.com/stable/debian/${codename}.noarmor.gpg" | sudo -n tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null || return 1
  curl -fsSL "https://pkgs.tailscale.com/stable/debian/${codename}.tailscale-keyring.list" | sudo -n tee /etc/apt/sources.list.d/tailscale.list >/dev/null || return 1
  sudo -n apt-get update -qq && apt_install tailscale
}

install_docker() {
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    sudo -n apt-get update -qq && apt_install docker.io docker-compose docker-buildx || return 1
  fi
  local want='{"data-root": "/workspace/docker-data", "storage-driver": "overlay2"}'
  if [ "$(sudo -n cat /etc/docker/daemon.json 2>/dev/null | tr -d ' \n')" != "$(echo "${want}" | tr -d ' \n')" ]; then
    sudo -n mkdir -p /etc/docker /workspace/docker-data && echo "${want}" | sudo -n tee /etc/docker/daemon.json >/dev/null
  fi
  if ! pgrep -x dockerd >/dev/null; then
    sudo -n sh -c 'nohup /usr/sbin/dockerd >/var/log/dockerd.log 2>&1 &'
  fi
  local i; for i in $(seq 1 30); do sudo -n docker info >/dev/null 2>&1 && break; sleep 1; done
  sudo -n chmod 666 /var/run/docker.sock && docker info >/dev/null
}

backup_ts_state() {
  sudo -n sh -c '
    set -e; live=$1; dest=$2; tmp=$dest.tmp
    mkdir -p "$(dirname "$dest")"; chmod 700 "$(dirname "$dest")"
    rm -rf "$tmp"; mkdir -p "$tmp"; chmod 700 "$tmp"
    for p in "$live"/*; do [ -e "$p" ] || continue; case "$(basename "$p")" in tailscaled.log*) continue;; esac; cp -a "$p" "$tmp/"; done
    rm -rf "$dest"; mv "$tmp" "$dest"; chown -R root:root "$dest"; chmod 700 "$dest"
  ' sh "${TS_LIVE}" "${TS_BACKUP}"
}

start_tailscale() {
  sudo -n mkdir -p "${TS_LIVE}" /run/tailscale && sudo -n chmod 700 "${TS_LIVE}"
  if ! sudo -n test -s "${TS_LIVE}/tailscaled.state"; then
    local src
    for src in "${TS_BACKUP}" "${TS_LEGACY}"; do
      if sudo -n test -s "${src}/tailscaled.state"; then sudo -n cp -a "${src}/." "${TS_LIVE}/"; log "tailscale: restored state from ${src}"; break; fi
    done
  fi
  if ! pgrep -x tailscaled >/dev/null; then
    sudo -n sh -c "nohup /usr/sbin/tailscaled --tun=userspace-networking --state=${TS_LIVE}/tailscaled.state --socket=${TS_SOCKET} >/var/log/tailscaled.log 2>&1 &"
  fi
  local i state=""
  for i in $(seq 1 50); do state=$(ts_state); case "${state}" in Running|NeedsLogin|Stopped) break;; esac; sleep 0.2; done
  if [ "${state}" != Running ]; then
    local out; out=$(timeout 12 sudo -n tailscale --socket="${TS_SOCKET}" up --hostname=agent-board 2>&1)
    state=$(ts_state)
    if [ "${state}" != Running ]; then
      log "tailscale: sign-in needed: $(printf '%s' "${out}" | grep -oE 'https://login\.tailscale\.com/[^[:space:]]+' | head -1)"
      return 1
    fi
  fi
  # Tailnet only. Never funnel.
  sudo -n tailscale --socket="${TS_SOCKET}" serve --bg --https=443 "http://127.0.0.1:${PORT}" >/dev/null && backup_ts_state
}

node_deps() {
  local d
  for d in "${REPO}" "${REPO}/ui"; do
    if [ ! -d "${d}/node_modules" ] || [ "${d}/package-lock.json" -nt "${d}/node_modules/.package-lock.json" ]; then
      (cd "${d}" && npm ci --no-audit --no-fund) || return 1
    fi
  done
  local newest; newest=$(find "${REPO}/ui/src" -type f -newer "${REPO}/ui/dist/index.html" 2>/dev/null | head -1)
  if [ ! -f "${REPO}/ui/dist/index.html" ] || [ -n "${newest}" ]; then (cd "${REPO}" && npm run build) || return 1; fi
}

extras() {
  local f rc=0
  [ -d "${EXTRA_DIR}" ] || return 0
  for f in "${EXTRA_DIR}"/*.sh; do
    [ -x "${f}" ] || continue
    if ! "${f}"; then log "extra $(basename "${f}") failed"; failed+=("extra:$(basename "${f}")"); rc=1; fi
  done
  return "${rc}"
}

board() {
  if ! ss -ltn 2>/dev/null | grep -qE ":${PORT}[[:space:]]"; then
    if [ -x "${OPS_START}" ]; then BOX_RESTORE_CHILD=1 "${OPS_START}" 9>&-
    else tmux new-session -d -s agent-board "${REPO}/scripts/supervise-board.sh" 9>&-; fi
  fi
  local i; for i in $(seq 1 30); do board_up && return 0; sleep 1; done
  return 1
}

log "restore: start"
step tailscale-install install_tailscale
step docker install_docker
step tailscale start_tailscale
step node-deps node_deps
step extras extras
step board board
if [ "${#failed[@]}" -eq 0 ]; then log "restore: OK"; else log "restore: FAILED steps=${failed[*]}"; exit 1; fi
