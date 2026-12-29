import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { clipKeepLines } from './context.ts';
import { feedPrs, findFeedPr } from './feed-prs.ts';
import { pickReason, readReasonFacts, type BlockerLike } from './handed-reason.ts';
import { qaRecordsOf } from './feed.ts';
import { briefKey, handoffNotes, latestQaReview, ledgerWaitText, qaHandoffs, sinceHandoff, type BriefCard, type BriefFacts, type BriefItem, type BriefPr } from './item-brief.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';
import { tiedCardsOf } from './my-pr-inputs.ts';
import { prKey, readPrNotes } from './pr-note.ts';
import { cardPrIds } from './ticket-pr-link.ts';
import { openWork } from './work-ledger.ts';

// The facts ab brief prints, each from the helper that already computes it for the board (src/item-brief.ts says why briefs exist):
// the PR from the feed the board server keeps (its cached gh reads: no GitHub call here), the tied cards from tiedCardsOf (My PRs),
// the wait reason from handed-reason's pickReason (In flight), the open work from the work ledger, the status note from pr_notes,
// and the changed files from the local rows-backend clone (git, no network). Read-only.

type Json = Record<string, any>;

/** Eric's PRs and the others' PRs the feed lists. */
export { feedPrs, findFeedPr };
const repoOf = (p: Json): string => String(p.repo ?? String(p.repo_full ?? '').split('/').pop() ?? '').toLowerCase();
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x?.login ?? x?.author ?? '')).filter(Boolean) : []);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null);

/** Eric's GitHub login: the feed leaves him out of other_requested and marks his own request with who = YOUR_REVIEW (src/feed.ts normalizePr). */
const ERIC_LOGIN = 'aribennett1';
const YOUR_REVIEW = 'Your review requested';

/**
 * A stored feed row as the brief's PR. requested is every reviewer GitHub still asks, Eric included when the row says his review is requested
 * (the stored feed keeps him out of other_requested, which My PRs uses as is), so no feed refresh is needed.
 *
 * @example
 * ```ts
 * import { briefPrOf } from './item-brief-facts.ts'
 * assert.deepEqual(briefPrOf({ number: 2780, repo: 'rows-backend', who: 'Your review requested', other_requested: ['cally'] }).requested, ['cally', 'aribennett1'])
 * assert.deepEqual(briefPrOf({ number: 2780, repo: 'rows-backend', who: 'Involves you', other_requested: ['cally'] }).requested, ['cally'])
 * ```
 */
export function briefPrOf(p: Json): BriefPr {
  const asked = strs(p.other_requested);
  return {
    repo: repoOf(p), repo_full: p.repo_full ?? null, number: p.number, title: p.title ?? null, link: p.link ?? null, branch: p.branch ?? null, base: p.base ?? null,
    head_sha: p.head_sha ?? null, head_committed_at: p.head_committed_at ?? null, state: p.state ?? null, ci: p.ci ?? null, checks: p.checks ?? null,
    requested: p.who === YOUR_REVIEW && !asked.includes(ERIC_LOGIN) ? [...asked, ERIC_LOGIN] : asked, approved_by: strs(p.approved_by), changes_requested_by: strs(p.changes_requested_by ?? p.change_requests),
    additions: numOrNull(p.additions), deletions: numOrNull(p.deletions), files_count: numOrNull(p.files),
    unresolved_count: typeof p.unresolved_count === 'number' ? p.unresolved_count : (p.unresolved ?? []).length,
    unresolved: (Array.isArray(p.unresolved) ? p.unresolved : []).map((t: Json) => ({ author: String(t.author ?? 'unknown'), path: String(t.path ?? ''), body: String(t.body ?? ''), url: String(t.url ?? '') })),
  };
}

/** Changed files from the local clone: origin/<base>...<head>, else ...origin/<branch>. Null when git cannot tell (head not fetched, no clone). */
export function changedFiles(pr: BriefPr, repoDir: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): string[] | null {
  if (!pr.base) return null;
  for (const head of [pr.head_sha, pr.branch ? 'origin/' + pr.branch : null]) {
    if (!head) continue;
    try {
      const out = execFileSync('git', ['-C', repoDir, 'diff', '--name-only', 'origin/' + pr.base + '...' + head], { encoding: 'utf8', timeout: 10_000, maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
      return out.split('\n').map((l) => l.trim()).filter(Boolean);
    } catch { /* try the next head */ }
  }
  return null;
}

export type BriefDeps = { now: Date; cardText?: (card: Json) => string; files?: (pr: BriefPr) => string[] | null; defaultRepo: string;
  /** QA's qa-records of a PR (default src/feed.ts qaRecordsOf, the telemetry store). */
  qaRecords?: (repoFull: string, n: number) => { sha: string; verdict?: string | null; at?: string | null }[] };

/** When a ledger item last changed state or waiting_on (its newest transition), or null. */
function waitingSince(db: DatabaseSync, id: string): string | null {
  try { return (db.prepare('SELECT at FROM work_transitions WHERE item_id = ? ORDER BY at DESC, id DESC LIMIT 1').get(id) as { at: string } | undefined)?.at ?? null; } catch { return null; }
}

/** A failed check's name and run link, from the work item's detail. */
function checkDetail(detail: string | null): { check?: string; run?: string } {
  try { const d = JSON.parse(detail ?? '{}') as Json; return { ...(d.check ? { check: String(d.check) } : {}), ...(d.run ? { run: String(d.run) } : {}) }; } catch { return {}; }
}

/**
 * Everything renderBrief prints for one item. board: the board document; card: the item's card when it is a card (from the board or the archive).
 * A card tied to a PR also gets that PR's facts and handoff notes. qa is QA's latest review at the PR's head (its qa-records via deps.qaRecords
 * and its handoffs, latestQaReview). wait is In flight's reason, except that QA's brief uses the review ledger item's waiting_on and any brief
 * whose reason is only the generic handoff falls back to the ledger's reason.
 * @no-example reads the feed, work ledger, handoff notes and QA records, and lists changed files with git unless deps.files is given
 */
export function gatherBrief(db: DatabaseSync, item: BriefItem, bot: string, board: Json, card: Json | null, deps: BriefDeps): BriefFacts {
  const feed = feedPrs(db);
  let prRef: { repo: string; number: number } | null = item.kind === 'pr' ? { repo: item.repo, number: item.number } : null;
  if (card) { const id = cardPrIds(card).find((x): x is string => !!x); if (id) { const [repo, n] = id.split('/'); prRef = { repo, number: Number(n) }; } }
  const raw = prRef ? findFeedPr(feed.prs, prRef.repo, prRef.number) : undefined;
  const pr = raw ? briefPrOf(raw) : null;
  const keys = [briefKey(item)];
  if (prRef && item.kind === 'card') keys.push(prRef.repo.toLowerCase() + '#' + prRef.number);

  const tied = prRef ? tiedCardsOf(db, { repo: prRef.repo, number: prRef.number, title: pr?.title ?? undefined, branch: pr?.branch ?? undefined }) : [];
  // tiedCards keeps only a chosen option as the answer; the brief also shows a Post / Send answer and Eric's own words on a custom one.
  const raw0 = new Map(((board.decisions ?? []) as Json[]).map((d) => [String(d.id), d]));
  const answerOf = (id: string): BriefCard['answer'] => {
    const a = raw0.get(id)?.answer;
    if (!a?.answered_at) return undefined;
    const words = typeof a.note === 'string' && a.note.trim() ? a.note : a.answer === 'custom' && typeof a.text === 'string' ? a.text : undefined;
    return { label: String(a.answer_label ?? a.answer ?? 'answered'), at: String(a.answered_at), ...(words ? { words } : {}) };
  };
  const cards = tied
    .map((c) => { const answer = answerOf(c.id); return { id: c.id, title: c.title, open: c.open, raised_by: c.raised_by, at: c.at, question: c.question, ...(answer ? { answer } : {}), ...(c.draft ? { draft: true } : {}), ...(c.parked ? { parked: true } : {}) }; })
    .sort((a, b) => Number(b.open) - Number(a.open) || (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id)));
  if (item.kind === 'card') keys.push(...cards.filter((c) => c.id !== item.id && c.open).map((c) => 'decision:' + c.id));

  let wait: BriefFacts['wait'] = null, ledger: BriefFacts['ledger'] = [], status_note: BriefFacts['status_note'] = null;
  if (prRef) {
    const repoFull = pr?.repo_full ?? prRef.repo;
    const refs: [string, string] = [prRef.repo.toLowerCase() + '#' + prRef.number, prKey(repoFull, prRef.number)];
    // The card chip My PRs builds for an open, unparked card on Eric's turn: the "your answer" reason.
    const blockers: BlockerLike[] = cards.filter((c) => c.open && !c.parked).map((c) => ({ who: 'eric', label: c.title, since: c.at, by: c.raised_by }));
    const woke = db.prepare("SELECT max(woken_at) AS at FROM wake_targets WHERE kind = 'pr' AND lower(pr) IN (?, ?) AND lower(bot) = lower(?)").get(refs[0], refs[1], bot) as { at: string | null } | undefined;
    // In flight's reason for an open PR the feed lists; a PR the board does not follow has none.
    const open = openWork(db, { pr: prRef.repo.toLowerCase() + '#' + prRef.number });
    if (pr) {
      const r = pickReason(readReasonFacts(db, refs, { bot, woken_at: woke?.at ?? feed.at ?? deps.now.toISOString(), blockers, unpushed: null }));
      wait = { text: r.text, since: r.since };
      // QA's review brief waits on what the review ledger item says (its stored reason); any other brief falls back to the ledger's reason
      // (this bot's item first) instead of "no specific reason recorded" (#2780, Dec 28 2026).
      const review = open.find((w) => w.kind === 'review_request' && w.waiting_on);
      const fallback = r.source === 'handoff' ? open.find((w) => w.waiting_on && String(w.owner ?? '').toLowerCase() === bot.toLowerCase()) ?? review ?? open.find((w) => w.waiting_on) : undefined;
      const from = bot === 'QA' && review ? review : fallback;
      const text = from ? ledgerWaitText(from.waiting_on, from.card_id) : null;
      if (from && text) wait = { text: (from.kind === 'review_request' ? 'review ledger: ' : 'ledger ' + from.kind + ': ') + text, since: waitingSince(db, from.id) };
    }
    ledger = open.map((w) => ({ id: w.id, kind: w.kind, state: w.state, owner: w.owner ?? null, waiting_on: w.waiting_on ?? null, attempts: w.attempts, proof: w.wake_key ?? null, evidence: w.evidence ?? null, ...checkDetail(w.detail) }));
    const note = readPrNotes(db).get(prKey(repoFull, prRef.number));
    if (note) status_note = { bot: note.bot, note: note.note, set_at: note.set_at, head_sha: note.head_sha ?? null };
  }
  // QA's latest review at the head, from its qa-records and its handoffs on the PR (a handoff counts even when stored without what it saw).
  const qa = pr?.head_sha && prRef ? latestQaReview((deps.qaRecords ?? qaRecordsOf)(pr.repo_full || 'ROWSHR/' + prRef.repo, prRef.number), qaHandoffs(db, [prRef.repo.toLowerCase() + '#' + prRef.number]), pr.head_sha) : null;
  return {
    item, bot, pr, feed_at: pr ? feed.at : null, qa,
    pr_missing: prRef && !pr ? prRef.repo + '#' + prRef.number + ' is not in the board feed (closed, merged, or not one the board follows): gh pr view ' + prRef.number + ' --repo <owner>/' + prRef.repo : null,
    card_text: card && deps.cardText ? deps.cardText(card) : null,
    wait, cards, ledger, status_note,
    files: pr ? (deps.files ?? changedFiles)(pr) : null,
    notes: handoffNotes(db, keys, 3),
    since: sinceHandoff(db, bot, keys),
  };
}

/**
 * A card's own text for its brief, cut at max (default 3000, newlines kept) with the command that prints it whole.
 *
 * @example
 * ```ts
 * import { clipCardText } from './item-brief-facts.ts'
 * assert.equal(clipCardText('Merge it?', 'qa-x', 'QA'), 'Merge it?')
 * assert.match(clipCardText('word '.repeat(10), 'qa-x', 'QA', 20), /…\n\(cut; whole card: ab context --bot QA --card qa-x\)$/)
 * ```
 */
export const clipCardText = (text: string, id: string, bot: string, max = 3000): string => (text.length <= max ? text : clipKeepLines(text, max) + '\n(cut; whole card: ab context --bot ' + bot + ' --card ' + id + ')');
