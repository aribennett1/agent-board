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

export type ClaudeRun = { ended_at: string | null; head_after: string | null; pr: string | null; ticket?: string | null; branch?: string | null };
export type ClaudeTarget = { bot: string; item_key: string; pr: string | null; woken_at: string };
export type ClaudeDone = 'pushed' | 'handoff';

const readJson = (f: string): Record<string, unknown> => {
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; }
};
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The run's end time (meta.json), PR and the head it left (result.json, else meta.json); null fields when the run's files are gone. */
export function claudeRun(itemKey: string, dir = claudeRunsDir()): ClaudeRun {
  const id = CLAUDE_KEY_RE.exec(itemKey)?.[1];
  if (!id) return { ended_at: null, head_after: null, pr: null };
  const meta = readJson(join(dir, id, 'meta.json'));
  const result = readJson(join(dir, id, 'result.json'));
  const pr = String(meta.pr ?? result.pr ?? '');
  const branch = str(meta.branch) ?? str(result.branch);
  const ticket = ticketsIn(meta.ticket, result.ticket)[0] ?? ticketsIn(branch)[0] ?? null;
  return { ended_at: str(meta.ended_at) ?? str(result.ended_at), head_after: str(result.head_after) ?? str(meta.head_after), pr: /^\d+$/.test(pr) ? 'rows-backend#' + pr : null, ticket, branch };
}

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

/** Why this Claude Code item is done, or null while it still waits for Engineer. */
export function claudeItemDone(db: DatabaseSync, t: ClaudeTarget, dir = claudeRunsDir()): ClaudeDone | null {
  if (!CLAUDE_KEY_RE.test(t.item_key)) return null;
  const run = claudeRun(t.item_key, dir);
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
