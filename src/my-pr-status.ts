// "What is it waiting on" for each of Eric's own open PRs (My PRs). Pure: no I/O, no clock (the caller passes `now`).
// src/my-pr-inputs.ts gathers the facts on every board read and the UI only draws the result (ui/src/MyPrWait.tsx); nothing
// here is stored. Sibling of src/pr-status.ts, which does the same for Others' PRs.
//
// A PR has a LIST of blockers: they are not exclusive, and each real one is its own chip. In this order (Eric's first):
//   eric       an open board card for Eric tied to the PR ("Answer: <card>"; an unsent Slack draft is one of these)
//   ci         a failing check, one blocker per check name
//   engineer   merge conflicts; open review comments or changes requested (left out when a card for Eric already covers them)
//   product    a Slack message is posted on a tied card and no reply is recorded after it ("Waiting on a Slack reply", linked
//              to the Slack permalink; kind product, not a kind of its own); else the Planner ticket is at "Waiting on product"
//   qa         QA was handed the current head and has not recorded it yet
//   base       stacked on a branch whose own PR is still open
//   (note)     Engineer's note (ab pr-status, any number of kinds): a kind nothing derived backs shows as its own chip marked
//              from the note; a kind the board contradicts (reviewers while something else is open, CI while checks are green,
//              a base PR that is not there) shows small, marked "the board sees something else"
//   engineer   Engineer touched the PR in the last day (only when no other Engineer blocker is listed)
//   ci         checks still running
//   fallback   when the list is still empty: a draft (eric), an approved PR (eric, merge it) or a ready PR on reviewers only (calm)
// Derived blockers always show. Grouping, the tab count and the digest all read the list through hasEric / waitRank.

/** Who a blocker is waiting on (also what `ab pr-status --waiting-on` accepts). */
export const WAITING_ON = ['eric', 'product', 'qa', 'ci', 'base', 'engineer', 'reviewers'] as const;
export type Who = (typeof WAITING_ON)[number];
/** from_note: only Engineer's note says so. contradicted: the note says so but the board sees something else (shown small). */
export type Blocker = { who: Who; label: string; link?: string; since?: string; from_note?: boolean; contradicted?: boolean };
export type Stage = 'draft' | 'ready' | 'approved';
export type NoteView = { bot: string; text: string; set_at: string; card: string | null; kinds: Who[]; stale: boolean };
export type MyPrStatus = {
  stage: Stage;
  blockers: Blocker[];
  note?: NoteView;
  /** Nothing from a bot, the PR or a card since this time, and the PR is not just waiting on reviewers. */
  stalled: { since: string } | null;
};

/** Anything on this list is waiting on Eric. */
export const hasEric = (blockers: Pick<Blocker, 'who' | 'contradicted'>[]): boolean => blockers.some((b) => b.who === 'eric' && !b.contradicted);
/** Calm: reviewers are the only thing left. */
export const reviewersOnly = (blockers: Pick<Blocker, 'who' | 'contradicted'>[]): boolean => blockers.every((b) => b.who === 'reviewers' || b.contradicted);
/** Sort rank: any Eric blocker first, then PRs that need someone else, then reviewers only. */
export const waitRank = (s: Pick<MyPrStatus, 'blockers'>): 0 | 1 | 2 => (hasEric(s.blockers) ? 0 : reviewersOnly(s.blockers) ? 2 : 1);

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
/** posted: the card's Slack message; replied: a human reply is recorded after it (slack_reply_seen). draft: an unsent Slack draft. */
export type MyPrCard = { id: string; title: string; open: boolean; raised_by?: string; at: string; draft?: boolean; posted?: { at: string; link?: string; replied?: boolean } };
export type MyPrCtx = {
  cards: MyPrCard[];
  /** The PR's ticket is at "Waiting on product" in the Planner glance. */
  productStage: { link?: string } | null;
  /** QA was handed the current head and has not recorded a review of it. */
  qaOwed: boolean;
  /** Newest Engineer / bot touch on the PR or its ticket (cards, Planner glance, PR watch wake). */
  touch: string | null;
  note?: { bot: string; waiting_on: Who[]; note: string; card: string | null; set_at: string };
};

const ms = (iso?: string | null) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : NaN; };
const newest = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => Number.isFinite(ms(x))).sort().pop() ?? null;
const num = (n: number | undefined, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const prLabel = (n: number) => `#${n}`;

/** Words for "waiting on ..." in a sentence (the base PR's own wait). */
export const WHO_WORDS: Record<Who, string> = { eric: 'you', product: 'product', qa: 'QA', ci: 'CI', base: 'its own base PR', engineer: 'Engineer', reviewers: 'reviewers' };

const NOTE_WORDS: Record<Who, string> = { eric: 'Waiting on you', product: 'Waiting on product', qa: 'Waiting on QA', ci: 'Waiting on checks', base: 'Waiting on the base PR', engineer: 'Waiting on Engineer', reviewers: 'Waiting on reviewers' };

export function classifyMine(pr: MyPrRow, ctx: MyPrCtx, now: Date, base?: { number: number; link: string; blockers?: Blocker[] } | null): MyPrStatus {
  const stage: Stage = pr.state === 'draft' ? 'draft' : pr.state === 'approved' ? 'approved' : 'ready';
  const open = ctx.cards.filter((c) => c.open);
  const b: Blocker[] = [];
  const add = (x: Blocker) => b.push(x);

  for (const c of open.slice(0, MAX_CHIPS)) add({ who: 'eric', label: `${c.draft ? 'Send or change' : 'Answer'}: ${c.title}`, link: cardLink(c.id), since: c.at });

  const failing = pr.checks?.failing ?? [];
  if (pr.ci === 'failing') {
    for (const n of failing.slice(0, MAX_CHIPS)) add({ who: 'ci', label: `${n} failing` });
    const more = (pr.checks?.failed ?? 0) - Math.min(failing.length, MAX_CHIPS);
    if (!failing.length) add({ who: 'ci', label: 'Checks failing' });
    else if (more > 0) add({ who: 'ci', label: `${num(more, 'more check', 'more checks')} failing` });
  }
  if (pr.mergeable === 'CONFLICTING') add({ who: 'engineer', label: 'Merge conflicts with the base branch' });
  if (!open.length) {
    const cr = pr.changes_requested_by ?? [];
    if (pr.state === 'changes requested') add({ who: 'engineer', label: cr.length ? `Changes requested by ${cr.join(', ')}` : 'Changes requested' });
    const n = pr.unresolved_count ?? 0;
    if (n > 0) add({ who: 'engineer', label: `${num(n, 'review comment', 'review comments')} to deal with` });
  }

  // A Slack message is out with no reply recorded after it and no newer card since; else the Planner ticket waits on product.
  const posted = ctx.cards.filter((c) => c.posted).sort((x, y) => ms(y.posted!.at) - ms(x.posted!.at))[0];
  const answered = !!posted && (!!posted.posted!.replied || ctx.cards.some((c) => c !== posted && ms(c.at) > ms(posted.posted!.at)));
  if (posted && !answered) add({ who: 'product', label: 'Waiting on a Slack reply', link: posted.posted!.link, since: posted.posted!.at });
  else if (ctx.productStage) add({ who: 'product', label: 'Waiting on product', link: ctx.productStage.link });
  if (ctx.qaOwed) add({ who: 'qa', label: 'QA checking the latest push' });
  if (base) add({ who: 'base', label: `Stacked on ${prLabel(base.number)} (not merged)${base.blockers?.length ? `, which is waiting on ${WHO_WORDS[base.blockers[0].who]}` : ''}`, link: base.link });
  if (pr.ci === 'pending') add({ who: 'ci', label: (pr.checks?.pending ?? 0) > 0 ? `${num(pr.checks!.pending, 'check', 'checks')} still running` : 'Checks still running' });

  // Engineer's note: every kind it names that nothing derived backs gets a chip of its own.
  const n = ctx.note;
  const derived = [...b];
  const stale = !!n && (now.getTime() - ms(n.set_at) > PR_STALLED_AFTER_MS || ms(n.set_at) < ms(pr.updated_at));
  for (const kind of n?.waiting_on ?? []) {
    if (derived.some((x) => x.who === kind)) continue;
    const contradicted = (kind === 'reviewers' && derived.length > 0) || (kind === 'ci' && (pr.ci === 'passing' || pr.ci === 'none')) || (kind === 'base' && !base);
    add({ who: kind, label: contradicted ? `Note says ${NOTE_WORDS[kind].toLowerCase()}` : NOTE_WORDS[kind], link: kind === 'eric' && n!.card ? cardLink(n!.card) : undefined, since: n!.set_at, from_note: true, ...(contradicted ? { contradicted: true } : {}) });
  }
  // Only a draft is Engineer's work in progress; a ready PR with nothing open waits on reviewers even if Engineer was just woken.
  if (!n && stage === 'draft' && ctx.touch && now.getTime() - ms(ctx.touch) <= PR_STALLED_AFTER_MS && !b.some((x) => x.who === 'engineer')) add({ who: 'engineer', label: 'Engineer working on it', since: ctx.touch });

  if (!b.some((x) => !x.contradicted)) {
    if (stage === 'draft') add({ who: 'eric', label: "Draft: nothing blocking, mark ready when you're happy" });
    else if (stage === 'approved') add({ who: 'eric', label: 'Approved: ready to merge' });
    else add({ who: 'reviewers', label: (pr.other_requested ?? []).length ? `Waiting on reviewers (${pr.other_requested!.join(', ')})` : 'Waiting on reviewers' });
  }
  // Eric's first, then the rest in the order above, then what the note says against the board's view.
  const live = b.filter((x) => !x.contradicted);
  const blockers = [...live.filter((x) => x.who === 'eric'), ...live.filter((x) => x.who !== 'eric'), ...b.filter((x) => x.contradicted)];

  const noteView: NoteView | undefined = n && { bot: n.bot, text: n.note, set_at: n.set_at, card: n.card, kinds: n.waiting_on, stale };
  const last = newest([pr.updated_at, ctx.touch, n?.set_at, ...ctx.cards.map((c) => c.at)]);
  const stalled = last && !reviewersOnly(blockers) && now.getTime() - ms(last) > PR_STALLED_AFTER_MS ? { since: last } : null;
  return { stage, blockers, ...(noteView ? { note: noteView } : {}), stalled };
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
    const base = bp && !visiting.has(bp) ? { number: bp.number, link: bp.link, blockers: bpMine?.blockers } : null;
    visiting.delete(p);
    const s = classifyMine(p, ctxOf(p), now, base);
    out.set(p, s);
    return s;
  };
  for (const p of mine) statusOf(p);
  return out;
}
