// Dry run of the board's auto-merge (src/auto-merge.ts): lists each of Eric's open rows-backend PRs based on dev with qualifies yes/no and every
// reason it does not, then the pending follow-ups (PRs stacked on a merged PR still to be brought up to dev). Writes nothing: GitHub reads only
// (gh pr list / gh pr view), the board DB opened read-only (when it exists), no job started.
//
//   node --env-file-if-exists=.env bin/auto-merge.ts --dry-run [--json]
//
// --dry-run is required (this script has no other mode; the merging runs inside the board server). --json prints the raw result.
// env: AGENT_BOARD_DB (the board DB to read follow-ups from; default ./agent-board.db), AB_GITHUB_WRITES_FILE (the writes switch).
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { autoMergeTick, dryRunReport } from '../src/auto-merge.ts';
import { loadDbPath } from '../src/config.ts';

const args = process.argv.slice(2);
const known = new Set(['--dry-run', '--json']);
if (!args.includes('--dry-run') || args.some((a) => !known.has(a))) {
  console.error('usage: node bin/auto-merge.ts --dry-run [--json]   (read-only; the merging itself runs in the board server)');
  process.exit(2);
}
const path = loadDbPath();
const db = existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : null;
const r = await autoMergeTick(db, { dryRun: true, log: () => {} });
console.log(args.includes('--json') ? JSON.stringify(r, null, 2) : dryRunReport(r));
