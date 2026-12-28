import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ticketsIn } from './ticket-events.ts';
import { feedPrs } from './feed-prs.ts';

// A "Claude Code finished" wake item (key claude:<launch id>, ops/claude-launch) closes by itself once its run's work is on the board.
// Eric, Dec 17 2026 2:02 PM ET, card eggbot-bots-claude-item-autoclose: "Yes, auto-close on push or handoff". Before this, Engineer finished a PR's work
// (ROWS-5832 #2104, ROWS-5016 #2384) and left these items open, so they kept sending reminders and false wake.stuck flags.
// Closed when, after the run ended:
//   pushed    the PR's head moved to the run's head, or any new commit reached the PR (ticket_events pr.commit, the same feed rewake.ts already trusts), or
//   handoff   the woken bot wrote an `ab handoff` note on that PR (handoff_notes).
// Nothing else closes it: another PR, a handoff from before the run ended, and commits the run made but nobody pushed all leave it open.
// A run with no PR (launched before the PR existed) uses the PR later opened for it (claudeRunPr, EGG-DEC24-2): on the run's ticket and carrying
// the run's head_after, or on the run's branch in the feed. Opening that PR after the run ended also counts as pushed.

export const CLAUDE_KEY_RE = /^claude:([\w-]+)$/;
export const claudeRunsDir = (): string => process.env.CLAUDE_RUNS_DIR || '/workspace/agent-board-data/claude-runs';

// Tooling runs (ops/claude-tool on agent-board or eric-skills, no rows-backend PR) never close by push or handoff above. When one lands in Engineer's
// wake_targets, rewake.ts kept reminding Engineer about board work that was never Engineer's (activity 4240, Dec 25 2026). Also closed:
//   wrong_bot             the run names another bot than the woken one,
//   tooling_off_engineer  a tooling run woken on Engineer,
//   merged                a tooling run whose head_after is already in the live checkout's HEAD.

export type ClaudeRun = {
  ended_at: string | null; head_after: string | null; pr: string | null; ticket?: string | null; branch?: string | null;
  command?: string | null; work_category?: string | null; bot?: string | null; repo?: string | null; worktree?: string | null;
};
export type ClaudeTarget = { bot: string; item_key: string; pr: string | null; woken_at: string };
export type ClaudeDone = 'pushed' | 'handoff' | 'wrong_bot' | 'tooling_off_engineer' | 'merged';
export type ClaudeDoneOpts = { isMerged?: (repoPath: string, sha: string) => boolean };

const TOOLING_REPO_RE = /^aribennett1\/(agent-board|eric-skills)$/i;

const readJson = (f: string): Record<string, unknown> => {
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; }
};
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/**
 * The run's end time (meta.json), PR and the head it left (result.json, else meta.json), plus its command, work category, bot, repo and
 * worktree (meta.json, else result.json); null fields when the run's files are gone.
 *
 * @no-example reads the run's meta.json and result.json from the claude-runs directory
 */
export function claudeRun(itemKey: string, dir = claudeRunsDir()): ClaudeRun {
  const id = CLAUDE_KEY_RE.exec(itemKey)?.[1];
  if (!id) return { ended_at: null, head_after: null, pr: null };
  const meta = readJson(join(dir, id, 'meta.json'));
  const result = readJson(join(dir, id, 'result.json'));
  const pr = String(meta.pr ?? result.pr ?? '');
  const branch = str(meta.branch) ?? str(result.branch);
  const ticket = ticketsIn(meta.ticket, result.ticket)[0] ?? ticketsIn(branch)[0] ?? null;
  const either = (k: string) => str(meta[k]) ?? str(result[k]);
  return {
    ended_at: str(meta.ended_at) ?? str(result.ended_at), head_after: str(result.head_after) ?? str(meta.head_after), pr: /^\d+$/.test(pr) ? 'rows-backend#' + pr : null, ticket, branch,
    command: either('command'), work_category: either('work_category'), bot: either('bot'), repo: either('repo'), worktree: either('worktree'),
  };
}

/**
 * True for a board tooling run, not product work: launched by ops/claude-tool, filed as board_dev work, or run on agent-board or eric-skills.
 *
 * @example
 * ```ts
 * import { isToolingClaudeRun } from './claude-item.ts'
 * const base = { ended_at: null, head_after: null, pr: null }
 * assert.equal(isToolingClaudeRun({ ...base, command: 'claude-tool' }), true)
 * assert.equal(isToolingClaudeRun({ ...base, repo: 'aribennett1/Eric-Skills' }), true)
 * assert.equal(isToolingClaudeRun({ ...base, repo: 'ROWSHR/rows-backend', work_category: 'pr_fix' }), false)
 * ```
 */
export function isToolingClaudeRun(run: ClaudeRun): boolean {
  return run.command === 'claude-tool' || run.work_category === 'board_dev' || TOOLING_REPO_RE.test(run.repo ?? '');
}

/** The live checkout a tooling repo's work merges into (agent-board or eric-skills under /workspace), or null for any other repo. */
const liveRepoPath = (repo: string | null | undefined): string | null => {
  const m = TOOLING_REPO_RE.exec(repo ?? '');
  return m ? `/workspace/${m[1].toLowerCase()}` : null;
};

/** `git merge-base --is-ancestor sha HEAD` in repoPath; false on any error (fail open: the item stays open). */
const gitIsMerged = (repoPath: string, sha: string): boolean => {
  try { execFileSync('git', ['-C', repoPath, 'merge-base', '--is-ancestor', sha, 'HEAD'], { stdio: 'ignore', timeout: 5_000 }); return true; } catch { return false; }
};

const shaMatch = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/** A run launched before its PR existed (pr null; EGG-DEC24-2, ROWS-7304 #2721 on Dec 23 2026): the PR later opened for its work. Only a PR on the
 *  run's ticket (ticket_events.ticket) counts, and only when it is provably the run's: a pr.opened / pr.commit on it carries the run's head_after, or the
 *  open-PR feed shows it on the run's branch. Another PR on the same ticket with other commits on another branch never matches. */
export function claudeRunPr(db: DatabaseSync, run: ClaudeRun): string | null {
  if (!run.ticket) return null;
  const evs = db.prepare("SELECT json_extract(detail, '$.pr') AS pr, json_extract(detail, '$.sha') AS sha FROM ticket_events WHERE ticket = ? AND kind IN ('pr.opened', 'pr.commit') AND json_extract(detail, '$.pr') IS NOT NULL ORDER BY at")
    .all(run.ticket.toUpperCase()) as { pr: string; sha: string | null }[];
  if (!evs.length) return null;
  const bySha = evs.find((e) => shaMatch(e.sha, run.head_after));
  if (bySha) return bySha.pr;
  if (!run.branch) return null;
  const onTicket = new Set(evs.map((e) => e.pr.toLowerCase()));
  const hit = feedPrs(db).prs.find((p) => p.branch === run.branch && onTicket.has(`${p.repo}#${p.number}`.toLowerCase()));
  return hit ? `${hit.repo}#${hit.number}` : null;
}

/**
 * Why this Claude Code item is done for the woken bot, or null while it still waits for them: wrong_bot, tooling_off_engineer, merged
 * (tooling runs), else pushed or handoff on the run's rows-backend PR. opts.isMerged replaces the git ancestry check (tests).
 *
 * @no-example reads the run's files, board tables, and may run git in the live checkout
 */
export function claudeItemDone(db: DatabaseSync, t: ClaudeTarget, dir = claudeRunsDir(), opts: ClaudeDoneOpts = {}): ClaudeDone | null {
  if (!CLAUDE_KEY_RE.test(t.item_key)) return null;
  const run = claudeRun(t.item_key, dir);
  if (run.bot && run.bot.toLowerCase() !== t.bot.toLowerCase()) return 'wrong_bot';
  if (isToolingClaudeRun(run)) {
    if (t.bot.toLowerCase() === 'engineer') return 'tooling_off_engineer';
    const repoPath = liveRepoPath(run.repo);
    if (run.head_after && repoPath) {
      let merged = false;
      try { merged = (opts.isMerged ?? gitIsMerged)(repoPath, run.head_after); } catch { /* fail open */ }
      if (merged) return 'merged';
    }
  }
  const named = t.pr ?? run.pr; // older wake targets carry no PR; the run's own meta names it
  const pr = named ?? claudeRunPr(db, run); // a run launched before its PR existed: the PR opened later for its ticket and head or branch
  if (!pr) return null;
  // The wake can land long after the run ends (box pause, held wake): what happened since the run ended counts, not only since the wake.
  const after = run.ended_at && run.ended_at < t.woken_at ? run.ended_at : t.woken_at;
  const shas = (db.prepare("SELECT at, json_extract(detail, '$.sha') AS sha FROM ticket_events WHERE kind = 'pr.commit' AND json_extract(detail, '$.pr') = ?").all(pr) as { at: string; sha: string | null }[]);
  if (shas.some((e) => e.at > after)) return 'pushed';
  const head = run.head_after;
  if (head && head.length >= 7 && shas.some((e) => e.sha && (e.sha.startsWith(head) || head.startsWith(e.sha)))) return 'pushed';
  // The PR found for a run that named none: opening it after the run ended (GitHub's created_at on pr.opened), or opening it at the run's head, is the push.
  if (!named) {
    const opened = db.prepare("SELECT at, json_extract(detail, '$.sha') AS sha FROM ticket_events WHERE kind = 'pr.opened' AND json_extract(detail, '$.pr') = ?").all(pr) as { at: string; sha: string | null }[];
    if (opened.some((e) => e.at > after || shaMatch(e.sha, head))) return 'pushed';
  }
  const note = db.prepare('SELECT 1 FROM handoff_notes WHERE lower(item) = ? AND lower(bot) = ? AND at > ? LIMIT 1').get(pr.toLowerCase(), t.bot.toLowerCase(), after);
  return note ? 'handoff' : null;
}
