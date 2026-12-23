#!/usr/bin/env bash
# agent-board-supervise
# Restart the board quickly if it crashes. Stop the tmux session to stop this loop.
# Serves /workspace/agent-board, the only checkout (kept on main = origin/main). A restart refuses a UI that was not built from that checkout's current source.
set -uo pipefail

BOARD_DIR=/workspace/agent-board
LOG=/workspace/agent-board-data/server.log
BACKOFF=2

cd "${BOARD_DIR}" || exit 1
# Pin the live DB so a missing or overwritten .env cannot open ./agent-board.db.
export AGENT_BOARD_DB=/workspace/agent-board-data/board.db
export PORT=8787
mkdir -p /workspace/agent-board-data

# The server and every bot run this one folder, so it must stay on main (Eric, Dec 23 2026: one copy only).
branch=$(git symbolic-ref --short -q HEAD)
if [ "${branch}" != main ]; then
  echo "$(date -Iseconds) supervisor refused: ${BOARD_DIR} is on '${branch:-detached HEAD}', not main" | tee -a "${LOG}" >&2
  exit 1
fi

echo "$(date -Iseconds) supervisor starting (live: ${BOARD_DIR})" >>"${LOG}"
until npm start 2>&1 | tee -a "${LOG}"; do
  status=${PIPESTATUS[0]:-$?}
  echo "$(date -Iseconds) board exited ${status}; restarting in ${BACKOFF}s" >>"${LOG}"
  sleep "${BACKOFF}"
done
echo "$(date -Iseconds) board exited 0; supervisor stopping" >>"${LOG}"
