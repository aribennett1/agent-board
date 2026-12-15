import type { DatabaseSync } from 'node:sqlite';

// What a PR in the In flight "Handed off" panel is waiting on, in plain words (Eric, Dec 13 2026, Engineer chat: "Let's update so we say what
// handed off is waiting for"). Worked out on each board read from facts the board already has; nothing is stored. The UI only draws the string.
//
// pickReason takes the most specific source first, so each PR gets one reason:
//   card       an open card waits on Eric ("your answer: <card>")
//   product    a Slack question to product is out
//   conflict   a merge conflict the work ledger holds (Engineer's to resolve; the board's own merge while a script has it)
//   unpushed   Engineer's worktree has commits origin lacks (a fix is built)
//   comments   open review-comment wakes (pr-watch's prc: items): the bot picked them up and its cards are incoming, with the people's names when the wake names them.
//              Only an open card of his (the card source) ever says "your answer"; this one waits on the bot
//   check      a failed-check item in the ledger, or an open check wake
//   qa         QA has not reviewed the newest push
//   approvals  the review gate still lists human approvals (count and names from pr-watch's gate row)
//   ci         checks still running
//   reviewers  reviewers asked
//   wake       an open wake of another kind (a finished Claude Code run, a php-check result, a new push to review)
//   handoff    nothing above: the honest default
// since is when the PR started waiting on that reason, never the newest wake (a reminder restarts a wake's clock): the card's time, the
// ledger item's first sighting, the first time pr-watch saw the comment or gate row. Null when the board has no start time for it.

export type WaitSource = 'card' | 'product' | 'conflict' | 'unpushed' | 'comments' | 'check' | 'qa' | 'approvals' | 'ci' | 'reviewers' | 'wake' | 'handoff';
export type WaitReason = { text: string; source: WaitSource; since: string | null };

/** The slice of a My PRs blocker chip (src/my-pr-status.ts Blocker) the reason reads. */
export type BlockerLike = { who: string; label: string; since?: string; by?: string; contradicted?: boolean; held?: boolean; from_note?: boolean };

/**
 * A chip that says a card waits on Eric: his own open card (the chip is only built for open, unparked cards), never Engineer's pr-status note that merely
 * names him ("Waiting on you", from_note) with no card open. Dec 14 2026: #2328 read "your answer: Waiting on you, waiting 39m" with 0 open cards.
 */
export const asksEric = (b: BlockerLike): boolean => b.who === 'eric' && !b.held && !b.contradicted && !b.from_note;
/** One open wake target on the PR, with the time its subject first appeared when pr-watch knows it. */
export type WakeFact = { item_kind: string | null; item_ref: string | null; first_seen: string | null; woken_at: string; bot: string };
export type LedgerFact = { kind: string; owner: string | null; state: string; waiting_on: string | null; first_seen_at: string; base: string | null; check: string | null; dispatched_at?: string | null };
export type ReasonFacts = {
  bot: string;
  woken_at: string;
  blockers: readonly BlockerLike[];
  wakes: readonly WakeFact[];
  ledger: readonly LedgerFact[];
  /** Commits in the worktree that the PR branch lacks; 0 or null: none or unknown. */
  unpushed: number | null;
  /**
   * Whether an Engineer run has taken the PR since it was handed over: the bot said or recorded something on it since the wake, or a live run of
   * its is on it (live-work activitySince / runsOn). Dec 14 2026 3:14-4:21 PM ET: wakes reached Engineer's Board answers routine runs, which read
   * context and stopped, and nothing reached Engineer for an hour, while Handed off read "Engineer picked them up, cards incoming".
   * false: the comments line says the wake is queued for the bot. Absent: unknown, read as taken.
   */
  taken?: boolean;
  /** The newest missing-approvals gate row: its snippet and when pr-watch first saw it. */
  gate: { snippet: string; first_seen: string } | null;
};

/** The owner's item is not sent yet: never dispatched and sitting unassigned or finished unhandled (held, e.g. owner_cooldown). */
const notSent = (w: LedgerFact): boolean => !w.dispatched_at && (w.state === 'unassigned' || w.state === 'finished_unhandled');
const NOT_SENT = (bot: string) => `not sent to ${bot} yet`;
const BOT_LOGINS = /^(cursor|cursor\[bot\]|cursoragent|bugbot)$/i;
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const earliest = (xs: (string | null | undefined)[]): string | null => xs.filter((x): x is string => !!x && !Number.isNaN(Date.parse(x))).sort()[0] ?? null;
/** A card title as one plain line: markdown links keep their text, marks go, clipped. */
const plain = (t: string, max = 70): string => {
  const s = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};
const joinNames = (xs: string[]): string => (xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Who an open comment wake is from: "...comment 123 by zedatrix -> card ..." gives zedatrix; Bugbot's login reads as Bugbot. */
const authorOf = (ref: string | null): string | null => {
  const m = /\bby ([\w.\[\]-]+)/.exec(ref ?? '');
  return m ? (BOT_LOGINS.test(m[1]) ? 'Bugbot' : m[1]) : null;
};

/** What the review gate's row says is missing: "review gate (Tier 3): 0/3 human approvals ...; Approval from zedatrix" gives 3 and [zedatrix]. */
function approvalsText(g: ReasonFacts['gate']): string {
  const m = /(\d+)\s*\/\s*(\d+) human approvals?/.exec(g?.snippet ?? '');
  const names = [...new Set([...(g?.snippet ?? '').matchAll(/Approval from ([\w.-]+)/g)].map((x) => x[1]))];
  const need = m ? Math.max(0, Number(m[2]) - Number(m[1])) : null;
  const head = need === null ? 'human approvals' : `needs ${plural(need, 'human approval')}`;
  return names.length ? `${head}, including ${joinNames(names)}` : head;
}

/** The label of a "Ready, reviewers asked: a, b" chip, as the names. */
const askedNames = (label: string): string[] => (/reviewers asked:\s*(.+)$/i.exec(label)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const WAKE_WORDS: Record<string, string> = {
  claude_code: "a finished Claude Code run's result",
  ci_result: "a php-check result",
  review_push: 'a new push to review',
  stuck_draft: 'a stuck draft',
  resolved_unfixed: 'a resolved review thread with no fix',
  slack_reply: 'a Slack reply',
  answer: 'Engineer acting on your answer',
  nudge: 'a nudge',
};

/** The one reason a handed-off PR shows. Pure: facts in, words out; the first source that has something wins. */
export function pickReason(f: ReasonFacts): WaitReason {
  const live = f.blockers.filter((b) => !b.contradicted);
  const eric = live.find(asksEric);
  if (eric) return { text: `your answer: ${plain(eric.label.replace(/^Answer:\s*/i, ''))}`, source: 'card', since: eric.since ?? null };
  const product = live.find((b) => b.who === 'product');
  if (product) return { text: 'product answer', source: 'product', since: product.since ?? null };

  const conflict = f.ledger.find((w) => w.kind === 'conflict');
  if (conflict) {
    const onScript = conflict.owner === 'script' || conflict.owner === null;
    if (!onScript && notSent(conflict)) return { text: `conflict, ${NOT_SENT(f.bot)}`, source: 'conflict', since: conflict.first_seen_at };
    return { text: onScript ? `the board's merge of ${conflict.base ?? 'the base branch'}` : 'base conflict for Engineer to resolve', source: 'conflict', since: conflict.first_seen_at };
  }
  if (f.unpushed && f.unpushed > 0) return { text: `fix built, waiting to push (${plural(f.unpushed, 'commit')})`, source: 'unpushed', since: null };

  const comments = f.wakes.filter((w) => w.item_kind === 'comment' || w.item_kind === 'review');
  if (comments.length) {
    const names = [...new Set(comments.map((w) => authorOf(w.item_ref)).filter((x): x is string => !!x))];
    // No card of his is open for them (the card source above won), so they wait on the bot, not on him: it is turning them into cards.
    const one = comments.length === 1;
    const what = `${one ? 'a review comment' : `${comments.length} review comments`}${names.length ? ` from ${joinNames(names)}` : ''}`;
    if (f.taken === false) return { text: `wake queued for ${f.bot}, not picked up yet (${what})`, source: 'comments', since: earliest(comments.map((w) => w.first_seen ?? w.woken_at)) };
    return { text: `${f.bot} picked ${one ? 'it' : 'them'} up, ${one ? 'card' : 'cards'} incoming (${what})`, source: 'comments', since: earliest(comments.map((w) => w.first_seen ?? w.woken_at)) };
  }
  const check = f.ledger.find((w) => w.kind === 'failed_check' || w.kind === 'infra_check');
  const checkWake = f.wakes.find((w) => w.item_kind === 'check');
  if (check || checkWake) {
    const name = check?.check;
    const rerun = !!check && /ci_running|infra_rerun/.test(check.waiting_on ?? '');
    const held = !!check && !rerun && notSent(check);
    return { text: rerun ? `CI to finish rerunning ${name ?? 'a check'}` : `${name ? `failing check ${name}` : 'a failing check'}${held ? `, ${NOT_SENT(f.bot)}` : ''}`, source: 'check', since: check?.first_seen_at ?? checkWake?.first_seen ?? checkWake?.woken_at ?? null };
  }
  const qa = live.find((b) => b.who === 'qa');
  if (qa) return { text: "QA's review of the newest commit", source: 'qa', since: qa.since ?? null };
  if (f.gate || f.wakes.some((w) => w.item_kind === 'missing_approvals')) {
    return { text: approvalsText(f.gate), source: 'approvals', since: f.gate?.first_seen ?? earliest(f.wakes.filter((w) => w.item_kind === 'missing_approvals').map((w) => w.woken_at)) };
  }
  const ci = live.find((b) => b.who === 'ci');
  if (ci) return { text: 'CI to finish', source: 'ci', since: ci.since ?? null };
  const rev = live.find((b) => b.who === 'reviewers');
  if (rev) { const n = askedNames(rev.label); return { text: n.length ? `review from ${joinNames(n)}` : 'a reviewer', source: 'reviewers', since: rev.since ?? null }; }
  const other = f.wakes.find((w) => w.item_kind && WAKE_WORDS[w.item_kind]);
  if (other) return { text: WAKE_WORDS[other.item_kind!], source: 'wake', since: other.first_seen ?? other.woken_at };
  return { text: `handed to ${f.bot}, no specific reason recorded`, source: 'handoff', since: f.woken_at };
}

type Row = Record<string, any>;
const WAKE_STATES = "('waiting','pending','woken')";
const safe = <T>(f: () => T, none: T): T => { try { return f(); } catch { return none; } };

/** Reads the board's own tables for one PR: its open wakes, the ledger's open items, the gate row. refs: the PR as "repo#n" and "owner/repo#n", lower case. */
export function readReasonFacts(db: DatabaseSync, refs: [string, string], f: Pick<ReasonFacts, 'bot' | 'woken_at' | 'blockers' | 'unpushed' | 'taken'>): ReasonFacts {
  const [a, b] = refs;
  const seen = (kind: string, ext: string | null, url: string | null): string | null => {
    if (ext) return (safe(() => db.prepare('SELECT first_seen FROM pr_watch_seen WHERE lower(pr) IN (?, ?) AND kind = ? AND ext_id = ?').get(a, b, kind, ext), undefined) as Row | undefined)?.first_seen ?? null;
    return (safe(() => db.prepare('SELECT first_seen FROM pr_watch_seen WHERE lower(pr) IN (?, ?) AND url = ?').get(a, b, url), undefined) as Row | undefined)?.first_seen ?? null;
  };
  const wakes = safe(() => db.prepare(`SELECT item_kind, item_ref, item_key, link, woken_at, bot FROM wake_targets WHERE kind = 'pr' AND lower(pr) IN (?, ?) AND lower(bot) = lower(?) AND state IN ${WAKE_STATES}`).all(a, b, f.bot) as Row[], [] as Row[])
    .map((w): WakeFact => {
      const key = String(w.item_key ?? '');
      const blk = /^blk:[^:]+:([a-z_]+):(.+)$/.exec(key); // blk:<repo>/<n>:<kind>:<ext id>
      return { item_kind: w.item_kind ?? null, item_ref: w.item_ref ?? null, woken_at: w.woken_at, bot: w.bot, first_seen: blk ? seen(blk[1], blk[2], null) : w.item_kind === 'comment' || w.item_kind === 'review' ? seen('', null, w.link ?? null) : null };
    });
  const ledger = safe(() => db.prepare("SELECT id, kind, owner, state, waiting_on, first_seen_at, dispatched_at, detail FROM work_items WHERE lower(pr) IN (?, ?) AND state <> 'resolved' AND kind IN ('conflict', 'failed_check', 'infra_check') ORDER BY first_seen_at").all(a, b) as Row[], [] as Row[])
    .map((w): LedgerFact => {
      let d: Row = {};
      try { d = w.detail ? JSON.parse(w.detail) : {}; } catch { /* no detail */ }
      // A failing check's clock starts at its current failure: the latest time the item was detected, reopened, or saw a new head.
      // The item id has no sha and first_seen_at is never reset, so it counted from the first failure ever (#2024 "waiting 3d 16h"
      // on Dec 14 2026, when today's failure was about 38 minutes old). Display only: ledger history is not changed.
      const since = w.kind === 'conflict' ? null : (safe(() => db.prepare("SELECT at FROM work_transitions WHERE item_id = ? AND reason IN ('detected', 'reopened', 'new_head') ORDER BY at DESC, id DESC LIMIT 1").get(w.id), undefined) as Row | undefined)?.at ?? null;
      return { kind: w.kind, owner: w.owner ?? null, state: w.state, dispatched_at: w.dispatched_at ?? null, waiting_on: w.waiting_on ?? null, first_seen_at: since ?? w.first_seen_at, base: d.base ?? null, check: d.check ?? null };
    });
  const gate = wakes.some((w) => w.item_kind === 'missing_approvals')
    ? (safe(() => db.prepare("SELECT snippet, first_seen FROM pr_watch_seen WHERE lower(pr) IN (?, ?) AND kind = 'missing_approvals' ORDER BY first_seen DESC LIMIT 1").get(a, b), undefined) as Row | undefined)
    : undefined;
  return { ...f, wakes, ledger, gate: gate ? { snippet: String(gate.snippet ?? ''), first_seen: gate.first_seen } : null };
}
