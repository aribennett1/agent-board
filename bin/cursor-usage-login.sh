#!/usr/bin/env bash
# Start the Cursor sign-in helper in tmux session `cursor-login` and print the URL once ready.
# The pane and the URL file only ever contain the URL and status lines (no tokens).
set -euo pipefail

SESSION=cursor-login
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
URL_FILE="${CURSOR_LOGIN_URL_FILE:-/workspace/agent-board-data/cursor-login-url.txt}"

tmux kill-session -t "$SESSION" 2>/dev/null || true
rm -f "$URL_FILE"

tmux new-session -d -s "$SESSION" -c "$HERE/.." \
  "node '$HERE/cursor-usage-login.mjs'; echo '[cursor-login finished; press Enter to close]'; read -r _"

for _ in $(seq 1 100); do
  if [ -s "$URL_FILE" ]; then
    echo "Cursor sign-in URL (tmux session '$SESSION', polls ~30 min):"
    cat "$URL_FILE"
    exit 0
  fi
  sleep 0.1
done

echo "URL file not written yet; check: tmux attach -t $SESSION" >&2
exit 1
