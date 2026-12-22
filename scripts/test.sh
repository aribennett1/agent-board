#!/bin/sh
# npm test: every run gets its own temp data dir, so no test reads or writes /workspace/agent-board-data or the live board.db, and
# NODE_ENV=test makes outbound wakes no-ops (src/test-run.ts). Eric, Dec 17 2026 2:18 PM ET, card eggbot-bots-test-wake-isolation.
# Args: test files to run instead of the whole suite (npm test -- test/x.test.ts).
set -u
D=$(mktemp -d "${TMPDIR:-/tmp}/agent-board-test.XXXXXX")
trap 'rm -rf "$D"' EXIT INT TERM
export NODE_ENV=test AB_TEST_DATA_DIR="$D"
export AGENT_BOARD_DB="$D/board.db" AB_GITHUB_WRITES_FILE="$D/github-writes.env" AB_GH_NONCE_DIR="$D/gh-post-nonce" \
  AB_WORK_JOBS_DIR="$D/work-jobs" AB_FLOW_HEARTBEAT_FILE="$D/flow-heartbeat.json"
# The ab CLI asks the server at AB_URL which database it serves; point it at a closed port so no test talks to the live :8787 board.
export AB_URL=http://127.0.0.1:1
export CLAUDE_RUNS_DIR=/nonexistent/claude-runs ROWS_BACKEND_DIR=/nonexistent/rows-backend PHP_CHECK_DB=/nonexistent/php-check.db
# A shell that exports the live telemetry DB (bots do) must not point tests at it; telemetry stays off unless a test names its own.
unset TELEMETRY_DB
if [ $# -gt 0 ]; then node --test "$@"; else node --test 'test/*.test.ts'; fi
