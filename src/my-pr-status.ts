// "What is it waiting on" for each of Eric's own open PRs (My PRs). Pure: no I/O, no clock (the caller passes `now`).
// src/my-pr-inputs.ts gathers the facts on every board read and the UI only draws the result (ui/src/myPrStatus.ts); nothing
// here is stored. Sibling of src/pr-status.ts, which does the same for Others' PRs.
//
// Blockers, in priority order (the first one is waiting_on, all of them show as chips):
//   1 eric      an open board card for Eric tied to the PR
//   2 ci        a failing check, one blocker per check name
//   3 engineer  merge conflicts
//   4 engineer  open review comments or changes requested (left out when a card for Eric already covers them)
//   5 product   a product question is out (Planner ticket stage, or a Slack post on a tied card with nothing newer)
//   6 qa        QA was handed the current head and has not recorded it yet
//   7 base      stacked on a branch whose own PR is still open
//   8 note      Engineer's own note (ab pr-status), which decides only when nothing above says otherwise
//   9 engineer  Engineer touched the PR in the last day
//  10 ci        checks still running
//  11 fallback  nothing else: a draft (eric), an approved PR (eric, merge it) or a ready PR on reviewers only (calm)
// Derived signals (1 to 7) always beat the note; a note that points elsewhere is flagged "disagrees".

/** Who a PR can wait on (also what `ab pr-status --waiting-on` accepts). */
export const WAITING_ON = ['eric', 'product', 'qa', 'ci', 'base', 'engineer', 'reviewers'] as const;
export type Who = (typeof WAITING_ON)[number];
export type Blocker = { who: Who; label: string; link?: string; since?: string };
export type Stage = 'draft' | 'ready' | 'approved';
export type NoteView = { bot: string; text: string; set_at: string; card: string | null; waiting_on: Who; stale: boolean; disagrees: boolean };
export type MyPrStatus = {
  stage: Stage;
  waiting_on: Who;
  blockers: Blocker[];
  note?: NoteView;
  /** Nothing from a bot, the PR or a card since this time, and the PR is not just waiting on reviewers. */
  stalled: { since: string } | null;
};

/** A PR counts as stalled, and a note as out of date, after a day of nothing (the Planner glance uses 30 minutes for an answer nobody acted on; a PR moves slower). */
export const PR_STALLED_AFTER_MS = 24 * 3_600_000;
/** The board's link to one card. */
export const cardLink = (id: string) => `#decision/${encodeURIComponent(id)}`;
const DEFAULT_BRANCHES = new Set(['main', 'master', 'dev', 'develop']);
const MAX_CHIPS = 4;

/** The slice of a feed row (src/feed.ts normalizePr) the model reads. */
export type MyPrRow = {
  repo_full: string; number: number; link: string; state: string; ci: string; branch?: string; base?: string; updated_at?: string;
  checks?: { pending: number; failing: string[]; failed: number };
  unresolved_count?: number; mergeable?: string | null; changes_requested_by?: string[]; other_requested?: string[];
};
/** A board card tied to the PR (its card_ref, group or ticket), open or not. */
export type MyPrCard = { id: string; title: string; open: boolean; raised_by?: string; at: string; posted?: { at: string; link?: string } };
export type MyPrCtx = {
  cards: MyPrCard[];
  /** The PR's ticket is at "Waiting on product" in the Planner glance. */
  productStage: { link?: string } | null;
  /** QA was handed the current head and has not recorded a review of it. */
  qaOwed: boolean;
  /** Newest Engineer / bot touch on the PR or its ticket (cards, Planner glance, PR watch wake). */
  touch: string | null;
  note?: { bot: string; waiting_on: Who; note: string; card: string | null; set_at: string };
};

const ms = (iso?: string | null) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : NaN; };
const newest = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => Number.isFinite(ms(x))).sort().pop() ?? null;
const num = (n: number | undefined, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const prLabel = (n: number) => `#${n}`;

/** Words for "waiting on ..." in a sentence (the base PR's own wait). */
export const WHO_WORDS: Record<Who, string> = { eric: 'you', product: 'product', qa: 'QA', ci: 'CI', base: 'its own base PR', engineer: 'Engineer', reviewers: 'reviewers' };

export function classifyMine(pr: MyPrRow, ctx: MyPrCtx, now: Date, base?: { number: number; link: string; waiting?: Who } | null): MyPrStatus {
  const stage: Stage = pr.state === 'draft' ? 'draft' : pr.state === 'approved' ? 'approved' : 'ready';
  const open = ctx.cards.filter((c) => c.open);
  const b: Blocker[] = [];
  const add = (x: Blocker) => b.push(x);

  for (const c of open.slice(0, MAX_CHIPS)) add({ who: 'eric', label: c.title, link: cardLink(c.id), since: c.at });

  const failing = pr.checks?.failing ?? [];
  if (pr.ci === 'failing') {
    for (const n of failing.slice(0, MAX_CHIPS)) add({ who: 'ci', label: `${n} failing` });
    const more = (pr.checks?.failed ?? 0) - Math.min(failing.length, MAX_CHIPS);
    if (!failing.length) add({ who: 'ci', label: 'Checks failing' });
    else if (more > 0) add({ who: 'ci', label: `${num(more, 'more check', 'more checks')} failing` });
  }
  if (pr.mergeable === 'CONFLICTING') add({ who: 'engineer', label: 'Merge conflicts' });
  if (!open.length) {
    const cr = pr.changes_requested_by ?? [];
    if (pr.state === 'changes requested') add({ who: 'engineer', label: cr.length ? `Changes requested by ${cr.join(', ')}` : 'Changes requested' });
    const n = pr.unresolved_count ?? 0;
    if (n > 0) add({ who: 'engineer', label: `${num(n, 'review comment', 'review comments')} to deal with` });
  }

  // A product question is out: the Planner stage, else a Slack post on a tied card that no newer card has followed.
  const posted = ctx.cards.filter((c) => c.posted).sort((x, y) => ms(y.posted!.at) - ms(x.posted!.at))[0];
  const answeredBy = posted && ctx.cards.some((c) => c !== posted && ms(c.at) > ms(posted.posted!.at));
  if (ctx.productStage || (posted && !answeredBy)) add({ who: 'product', label: 'Waiting on product', link: ctx.productStage?.link ?? posted?.posted?.link, since: posted?.posted?.at });
  if (ctx.qaOwed) add({ who: 'qa', label: 'QA checking the latest push' });
  if (base) add({ who: 'base', label: `Stacked on ${prLabel(base.number)} (not merged)${base.waiting ? `, which is waiting on ${WHO_WORDS[base.waiting]}` : ''}`, link: base.link });

  const derived = b.length;
  const n = ctx.note;
  const stale = !!n && (now.getTime() - ms(n.set_at) > PR_STALLED_AFTER_MS || ms(n.set_at) < ms(pr.updated_at));
  if (n) add({ who: n.waiting_on, label: n.note, link: n.card ? cardLink(n.card) : undefined, since: n.set_at });
  else if (ctx.touch && now.getTime() - ms(ctx.touch) <= PR_STALLED_AFTER_MS) add({ who: 'engineer', label: 'Engineer working on it', since: ctx.touch });

  if (pr.ci === 'pending') add({ who: 'ci', label: (pr.checks?.pending ?? 0) > 0 ? `${num(pr.checks!.pending, 'check', 'checks')} still running` : 'Checks still running' });

  if (!b.length) {
    if (stage === 'draft') add({ who: 'eric', label: 'Still a draft: nothing is holding it, mark it ready when you want reviews' });
    else if (stage === 'approved') add({ who: 'eric', label: 'Approved: ready to merge' });
    else add({ who: 'reviewers', label: (pr.other_requested ?? []).length ? `Waiting on reviewers (${pr.other_requested!.join(', ')})` : 'Waiting on reviewers' });
  }

  const waiting_on = b[0].who;
  const noteView: NoteView | undefined = n && { bot: n.bot, text: n.note, set_at: n.set_at, card: n.card, waiting_on: n.waiting_on, stale, disagrees: derived > 0 && b[0].who !== n.waiting_on };
  const last = newest([pr.updated_at, ctx.touch, n?.set_at, ...ctx.cards.map((c) => c.at)]);
  const stalled = last && waiting_on !== 'reviewers' && now.getTime() - ms(last) > PR_STALLED_AFTER_MS ? { since: last } : null;
  return { stage, waiting_on, blockers: b, ...(noteView ? { note: noteView } : {}), stalled };
}

/**
 * The status of every PR in `mine`. A PR stacked on a branch whose PR is still open (in `mine` or `others`) gets a base blocker;
 * when that base PR is Eric's own, the blocker says what it waits on.
 */
export function classifyAllMine<R extends MyPrRow>(mine: R[], others: MyPrRow[], ctxOf: (p: MyPrRow) => MyPrCtx, now: Date): Map<R, MyPrStatus> {
  const all = [...mine, ...others];
  const out = new Map<R, MyPrStatus>();
  const visiting = new Set<MyPrRow>();
  const baseOf = (p: MyPrRow) => (p.base && !DEFAULT_BRANCHES.has(p.base) ? all.find((q) => q !== p && q.repo_full === p.repo_full && q.branch === p.base) : undefined);
  const statusOf = (p: R): MyPrStatus => {
    const hit = out.get(p);
    if (hit) return hit;
    visiting.add(p);
    const bp = baseOf(p);
    // A base that leads back to this PR (a cycle) is not a real stack; leave that blocker out.
    const bpMine = bp && (mine as MyPrRow[]).includes(bp) && !visiting.has(bp) ? statusOf(bp as R) : undefined;
    const base = bp && !visiting.has(bp) ? { number: bp!.number, link: bp!.link, waiting: bpMine?.waiting_on } : null;
    visiting.delete(p);
    const s = classifyMine(p, ctxOf(p), now, base);
    out.set(p, s);
    return s;
  };
  for (const p of mine) statusOf(p);
  return out;
}

/** Sort rank: waiting on Eric first, then everything that needs someone, then reviewers only. */
export const waitRank = (s: Pick<MyPrStatus, 'waiting_on'>): 0 | 1 | 2 => (s.waiting_on === 'eric' ? 0 : s.waiting_on === 'reviewers' ? 2 : 1);
