// "What is it waiting on" for each of Eric's own open PRs (My PRs). Pure: no I/O, no clock (the caller passes `now`).
// src/my-pr-inputs.ts gathers the facts on every board read and the UI only draws the result (ui/src/GhPrRow.tsx); nothing
// here is stored. Sibling of src/pr-status.ts, which does the same for Others' PRs.
//
// A PR has a LIST of blockers: they are not exclusive, and each real one is its own chip. In this order (Eric's first):
//   eric       an open board card for Eric tied to the PR ("Answer: <card>"; an unsent Slack draft is one of these); a card with a
//              revise note parked on it is the bot's (engineer, "<Bot> owes a rework: <card>"), not Eric's
//   eric(held) a draft Eric chose to keep a draft on a card ("You chose: <answer>", linked to the card): shown, never counted as waiting on him
//   ci         a failing check, one blocker per check name
//   engineer   merge conflicts; changes requested and unresolved review comments (always listed, linked to the PR, next to any "Answer:" chips)
//   product    a Slack question is out on a tied card (recorded by ab slack-posted, or a Slack draft Eric answered Send, posted at the
//              answer time) and no reply is recorded after it and no newer non-Slack card followed ("Waiting on product: <question>",
//              linked to the permalink, since = posted); a base PR's product wait is inherited ("... (via #n): <question>");
//              else the Planner ticket is at "Waiting on product"
//   qa         QA was handed the current head and has not recorded it yet; on a draft, QA has no recorded review of the current head (a stale or missing
//              ab qa-record). QA passing a draft is not a blocker: it shows as the status's own `qa` line ("QA passed at abc1234"), and the draft then
//              waits on QA to mark it ready (Eric, Nov 28 2026: QA marks his clean PRs ready; a failed review gives him a card).
//   base       stacked on a branch whose own PR is still open ("Behind #n (not merged), which is waiting on <who>: <its first blocker>")
//   reviewers  a ready, unapproved PR with requested reviewers: "Ready, reviewers asked: a, b" (calm; shown next to anything else)
//   (note)     Engineer's note (ab pr-status, any number of kinds): a kind nothing derived backs shows as its own chip marked
//              from the note; a kind the board contradicts (reviewers while something else is open, CI while checks are green,
//              a base PR that is not there) shows small, marked "the board sees something else"
//   engineer   Engineer touched the PR in the last day (only when no other Engineer blocker is listed)
//   ci         checks still running; when GitHub still has a check queued (no runner yet) the label says for how long ("CI queued 2h 40m")
//   fallback   when the list is still empty: a draft (eric), an approved PR (eric, merge it) or a ready PR on reviewers only (calm)
// unattended: a draft whose every blocker is passive (product, held, base, or a conflict with a base that is itself passive) and
// with no bot follow-up scheduled (ctx.followUp): nothing will move it, so the UI says so.
// Derived blockers always show. Grouping, the tab count and the digest all read the list through hasEric / waitRank.

/** Who a blocker is waiting on (also what `ab pr-status --waiting-on` accepts). */
export const WAITING_ON = ['eric', 'product', 'qa', 'ci', 'base', 'engineer', 'reviewers'] as const;
export type Who = (typeof WAITING_ON)[number];
/** from_note: only Engineer's note says so. contradicted: the note says so but the board sees something else (shown small). */
/** held: Eric's own choice to wait (a draft kept as a draft); who is eric but it is not waiting on him.
 *  deferred: the bot already handled the revise note and left the card open (passive). idle: a conflict with a base that is itself passive. */
export type Blocker = { who: Who; label: string; link?: string; since?: string; /** The bot that raised the card an eric chip is for. */ by?: string; from_note?: boolean; contradicted?: boolean; held?: boolean; deferred?: boolean; idle?: boolean };
export type Stage = 'draft' | 'ready' | 'approved';
/** expired: why the note no longer describes the PR. head: a push landed after it (its head moved). say: a newer `ab say` on the PR. check: a check failed after a note that recorded no head.  The note's chips stay; only its words stop being shown as where the work is up to. */
export type NoteExpiry = 'head' | 'say' | 'check';
export type NoteView = { bot: string; text: string; set_at: string; card: string | null; kinds: Who[]; stale: boolean; expired?: NoteExpiry };
/** The newest `ab say` line about the PR from a working bot (src/my-pr-inputs.ts sayOf). */
export type SayView = { bot: string; text: string; at: string };
/** One QA review on record (qa_reviews, one per head sha; src/qa-record.ts): verdict approve is a pass. */
export type QaRecord = { sha: string; verdict?: string | null; at?: string | null };
/** passed: QA approved the current head. findings: QA reviewed it and did not approve. stale: QA reviewed an older head only. none: no review on record. */
export type QaView = { state: 'passed' | 'findings' | 'stale' | 'none'; sha: string | null; label: string; at?: string };
export type MyPrStatus = {
  stage: Stage;
  blockers: Blocker[];
  /** What QA has recorded for the current head; absent when the caller gave no QA records. */
  qa?: QaView;
  note?: NoteView;
  /** The newest `ab say` about the PR: In flight shows it when the note has expired (or there is none). */
  say?: SayView;
  /** Nothing from a bot, the PR or a card since this time, and the PR is not just waiting on reviewers. */
  stalled: { since: string } | null;
  /** A draft whose blockers are all passive and no bot is scheduled to follow up: nothing will move it. */
  unattended: { reason: string } | null;
};

/** Anything on this list is waiting on Eric. */
export const hasEric = (blockers: Pick<Blocker, 'who' | 'contradicted' | 'held'>[]): boolean => blockers.some((b) => b.who === 'eric' && !b.contradicted && !b.held);
/** Calm: reviewers are the only thing left. */
export const reviewersOnly = (blockers: Pick<Blocker, 'who' | 'contradicted'>[]): boolean => blockers.every((b) => b.who === 'reviewers' || b.contradicted);
/** Sort rank: any Eric blocker first, then PRs that need someone else, then reviewers only. */
export const waitRank = (s: Pick<MyPrStatus, 'blockers'>): 0 | 1 | 2 => (hasEric(s.blockers) ? 0 : reviewersOnly(s.blockers) ? 2 : 1);

/** A PR counts as stalled, and a note as out of date, after a day of nothing (the Planner glance uses 30 minutes for an answer nobody acted on; a PR moves slower). */
export const PR_STALLED_AFTER_MS = 24 * 3_600_000;
/** The board's link to one card. */
export const cardLink = (id: string) => `#decision/${encodeURIComponent(id)}`;
export const DEFAULT_BRANCHES = new Set(['main', 'master', 'dev', 'develop']);
const MAX_CHIPS = 4;

/** The slice of a feed row (src/feed.ts normalizePr) the model reads. */
export type MyPrRow = {
  repo_full: string; number: number; link: string; state: string; ci: string; branch?: string; base?: string; updated_at?: string;
  checks?: { pending: number; failing: string[]; failed: number; /** Check runs GitHub still has queued, and the oldest one's start time. */ queued?: number; queued_since?: string | null };
  unresolved_count?: number; mergeable?: string | null; changes_requested_by?: string[]; other_requested?: string[]; head_sha?: string | null;
};
/** A board card tied to the PR (its card_ref, group or ticket), open or not. */
/** posted: the card's Slack message; replied: a human reply is recorded after it (slack_reply_seen). draft: an unsent Slack draft. */
/** parked: Eric's revise note waits with the bot. answer: the option he chose (id, label, when); question: the card's question. */
export type MyPrCard = {
  id: string; title: string; open: boolean; raised_by?: string; at: string; draft?: boolean; posted?: { at: string; link?: string; replied?: boolean };
  parked?: { at: string }; /** The bot already handled the parked revise (its re-wake is 'handled'): it deferred the card. */ deferred?: boolean; question?: string; answer?: { id: string; label: string; at: string };
};
export type MyPrCtx = {
  cards: MyPrCard[];
  /** The PR's ticket is at "Waiting on product" in the Planner glance. */
  productStage: { link?: string } | null;
  /** QA was handed the current head and has not recorded a review of it. */
  qaOwed: boolean;
  /** Newest Engineer / bot touch on the PR or its ticket (cards, Planner glance, PR watch wake). */
  touch: string | null;
  note?: { bot: string; waiting_on: Who[]; note: string; card: string | null; set_at: string };
  /** Why the note is out of date, decided by the caller from the head SHA and the newest say. */
  noteExpired?: NoteExpiry | null;
  say?: SayView | null;
  /** A bot follow-up is scheduled for the PR (a future notification, a pending wake or re-wake). Optional: absent means none. */
  followUp?: { at?: string; by?: string } | null;
  /** QA's recorded reviews of the PR (all heads). Absent: the QA line and the QA blocker are left out. */
  qa?: QaRecord[];
  /** Whether a PR number has merged: it clears a hold on "Wait for #n to merge". Absent: a hold stays until the card is changed. */
  merged?: (n: number) => boolean;
};

const ms = (iso?: string | null) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : NaN; };
const newest = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => Number.isFinite(ms(x))).sort().pop() ?? null;
const num = (n: number | undefined, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const prLabel = (n: number) => `#${n}`;

/** Words for "waiting on ..." in a sentence (the base PR's own wait). */
export const WHO_WORDS: Record<Who, string> = { eric: 'you', product: 'product', qa: 'QA', ci: 'CI', base: 'its own base PR', engineer: 'Engineer', reviewers: 'reviewers' };

/** The question on a Slack card: its title without a leading "Ask product:" and a trailing "(#n)", kept short. */
export const questionOf = (title: string): string => {
  const q = title.replace(/^\s*ask product:\s*/i, '').replace(/\s*\(#\d+\)\s*$/, '').trim();
  return q.length > 80 ? `${q.slice(0, 79).trimEnd()}…` : q;
};
/** What a card's chosen answer says about moving the PR out of draft: keep it a draft, go ready now, or nothing. */
const HOLD_RE = /keep[- ]?draft|draft until|after[- ]both|keep as draft/i;
const NOW_RE = /ready now|switch now|after[- ]push/i;
/** The card asks about taking the PR out of draft ("Mark it ready for review?", "Switch #10 to ready?", "wait for the ready step"), not about anything else being ready ("Is the plan ready to go to Engineer?"). */
const READY_Q_RE = /\bundraft\b|\bout of draft\b|\bready (for|to be) (review|reviewers?|merge|merging)\b|\bready (now|step)\b|\bto ready\b|\bmark\w*\s+(?:it |the |this |that )?(?:pr |draft )?ready\b|\bswitch\w*\s+(?:it |the |this )?(?:pr )?(?:to )?ready\b/i;
/** A push card ("... is ready to push", "Push abc123 and open the draft PR") is about the push; its answer says nothing about leaving draft. */
const PUSH_RE = /\bpush(ed|es|ing)?\b/i;
const WAIT_RE = /\b(wait|until|after|behind)\b/i;
/** The PRs a "Wait for #n to merge" answer names (#n or a /pull/n link); empty when it names none. */
const waitedOn = (label: string): number[] => (WAIT_RE.test(label) ? [...label.matchAll(/#(\d+)|\/pull\/(\d+)/g)].map((m) => Number(m[1] ?? m[2])) : []);
export function readyChoice(c: MyPrCard, merged?: (n: number) => boolean): 'hold' | 'now' | null {
  const a = c.answer;
  if (!a) return null;
  // A hold that waits for PRs to merge is over once they all have, even while the card stays open.
  const waits = waitedOn(a.label);
  if (merged && waits.length && waits.every(merged)) return null;
  if (HOLD_RE.test(a.id) || HOLD_RE.test(a.label)) return 'hold';
  if (PUSH_RE.test(`${c.title} ${c.question ?? ''}`) || PUSH_RE.test(a.label)) return null;
  if (READY_Q_RE.test(`${c.title} ${c.question ?? ''}`)) return NOW_RE.test(a.id) || NOW_RE.test(a.label) ? 'now' : 'hold';
  return null;
}
const productQuestion = (label: string) => label.replace(/^Waiting on product( \(via #\d+\))?:? ?/, '');
/** A blocker nobody has to act on: the PR is only waiting for something else to move. */
const passive = (b: Blocker) => !!b.held || !!b.deferred || !!b.idle || b.who === 'product' || b.who === 'base';

const NOTE_WORDS: Record<Who, string> = { eric: 'Waiting on you', product: 'Waiting on product', qa: 'Waiting on QA', ci: 'Waiting on checks', base: 'Waiting on the base PR', engineer: 'Waiting on Engineer', reviewers: 'Waiting on reviewers' };

function unattendedReason(live: Blocker[]): string {
  const product = live.find((x) => x.who === 'product');
  const parts: string[] = [];
  if (product) {
    const via = /^Waiting on product \(via (#\d+)\)/.exec(product.label)?.[1];
    const slack = /^Waiting on product( \(via #\d+\))?: /.test(product.label);
    parts.push(`${slack ? "product's Slack reply" : 'product'}${via ? ` (via ${via})` : ''}`);
  }
  if (live.some((x) => x.held)) parts.push('your choice to keep it a draft');
  if (live.some((x) => x.deferred)) parts.push('a bot that deferred it');
  if (!parts.length) parts.push('the base PR');
  return `Only waiting on ${parts.join(' and ')}, and no bot is scheduled to follow up.`;
}

const short = (sha?: string | null) => (sha ?? '').slice(0, 7);
/** Same test as shaCovers in src/pr-status.ts (a recorded short or full sha names this head); not imported because the UI bundles this file without .ts imports. */
const shaCovers = (sha: string, head: string) => !!sha && head.startsWith(sha);

/** "2h 40m", "35m", "3d 4h": how long something has waited, for a label. */
export function agoWords(msAgo: number): string {
  const m = Math.max(0, Math.floor(msAgo / 60_000));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

/** The "checks still running" blocker; the checks GitHub has not handed to a runner say how long they have been queued. */
function pendingCi(pr: MyPrRow, now: Date): Blocker {
  const c = pr.checks;
  const pending = c?.pending ?? 0, queued = c?.queued ?? 0;
  if (queued > 0 && Number.isFinite(ms(c?.queued_since))) {
    const age = agoWords(now.getTime() - ms(c!.queued_since));
    const label = queued >= pending ? (queued === 1 ? `CI queued ${age}` : `CI: ${queued} checks queued ${age}`) : `CI: ${pending - queued} running, ${queued} queued ${age}`;
    return { who: 'ci', label, since: c!.queued_since! };
  }
  return { who: 'ci', label: pending > 0 ? `${num(pending, 'check', 'checks')} still running` : 'Checks still running' };
}

/** What QA has recorded for the current head: the newest record covering it, else the newest record of an older head, else nothing. */
export function qaViewOf(records: QaRecord[], head?: string | null): QaView {
  const byTime = (a: QaRecord, b: QaRecord) => (ms(b.at) || 0) - (ms(a.at) || 0);
  const here = head ? records.filter((r) => shaCovers(r.sha, head)).sort(byTime)[0] : undefined;
  if (here) return here.verdict === 'approve' ? { state: 'passed', sha: short(here.sha), label: `QA passed at ${short(here.sha)}`, ...(here.at ? { at: here.at } : {}) } : { state: 'findings', sha: short(here.sha), label: `QA found issues at ${short(here.sha)}`, ...(here.at ? { at: here.at } : {}) };
  const old = [...records].sort(byTime)[0];
  if (old) return { state: 'stale', sha: short(old.sha), label: `QA ${old.verdict === 'approve' ? 'passed' : 'reviewed'} ${short(old.sha)}, not the latest push`, ...(old.at ? { at: old.at } : {}) };
  return { state: 'none', sha: null, label: 'QA has no review on record' };
}

export function classifyMine(pr: MyPrRow, ctx: MyPrCtx, now: Date, base?: { number: number; link: string; blockers?: Blocker[] } | null): MyPrStatus {
  const stage: Stage = pr.state === 'draft' ? 'draft' : pr.state === 'approved' ? 'approved' : 'ready';
  const open = ctx.cards.filter((c) => c.open);
  const b: Blocker[] = [];
  const add = (x: Blocker) => b.push(x);
  // A base PR whose every blocker is passive cannot be moved by Engineer either: a conflict with it is not Engineer's to fix yet.
  const baseLive = (base?.blockers ?? []).filter((x) => !x.contradicted);
  const baseIdle = baseLive.length > 0 && baseLive.every(passive);

  for (const c of open.filter((x) => !x.parked).slice(0, MAX_CHIPS)) add({ who: 'eric', label: `${c.draft ? 'Send or change' : 'Answer'}: ${c.title}`, link: cardLink(c.id), since: c.at, ...(c.raised_by ? { by: c.raised_by } : {}) });
  // A parked revise note is with the bot that raised the card, not Eric.
  for (const c of open.filter((x) => x.parked).slice(0, MAX_CHIPS)) add({ who: 'engineer', label: `${c.raised_by || 'Engineer'} ${c.deferred ? 'deferred' : 'owes a rework'}: ${c.title}`, link: cardLink(c.id), since: c.parked!.at, ...(c.deferred ? { deferred: true } : {}) });
  // Eric chose to keep the draft a draft: shown, never his to act on.
  const choice = stage === 'draft' ? ctx.cards.filter((c) => readyChoice(c, ctx.merged)).sort((x, y) => ms(y.answer!.at) - ms(x.answer!.at))[0] : undefined;
  if (choice && readyChoice(choice, ctx.merged) === 'hold') add({ who: 'eric', label: `You chose: ${choice.answer!.label}`, link: cardLink(choice.id), since: choice.answer!.at, held: true });

  const failing = pr.checks?.failing ?? [];
  if (pr.ci === 'failing') {
    for (const n of failing.slice(0, MAX_CHIPS)) add({ who: 'ci', label: `${n} failing` });
    const more = (pr.checks?.failed ?? 0) - Math.min(failing.length, MAX_CHIPS);
    if (!failing.length) add({ who: 'ci', label: 'Checks failing' });
    else if (more > 0) add({ who: 'ci', label: `${num(more, 'more check', 'more checks')} failing` });
  }
  if (pr.mergeable === 'CONFLICTING') {
    add({ who: 'engineer', label: base ? `Conflicts with ${prLabel(base.number)}` : 'Merge conflicts with the base branch', ...(base && baseIdle ? { idle: true } : {}) });
  }
  // Review blockers are additive: they show even when a card for Eric is open, linked to the PR.
  const cr = pr.changes_requested_by ?? [];
  if (pr.state === 'changes requested') add({ who: 'engineer', label: cr.length ? `Changes requested by ${cr.join(', ')}` : 'Changes requested', link: pr.link });
  const unresolved = pr.unresolved_count ?? 0;
  if (unresolved > 0) add({ who: 'engineer', label: `${num(unresolved, 'review comment', 'review comments')} to deal with`, link: pr.link });

  // A Slack question is out with no reply recorded after it and no newer card (other than a Slack draft or nudge) since; else the
  // base PR's product wait carries over; else the Planner ticket waits on product.
  const posted = ctx.cards.filter((c) => c.posted).sort((x, y) => ms(y.posted!.at) - ms(x.posted!.at))[0];
  // A newer card is not an answer while Engineer's newer note still says product is being waited on.
  const noteHolds = (c: MyPrCard) => !!ctx.note && ctx.note.waiting_on.includes('product') && ms(ctx.note.set_at) > ms(c.at);
  const answered = !!posted && (!!posted.posted!.replied || ctx.cards.some((c) => c !== posted && !c.draft && ms(c.at) > ms(posted.posted!.at) && !noteHolds(c)));
  const inherited = base?.blockers?.find((x) => x.who === 'product' && !x.contradicted && !x.from_note);
  if (posted && !answered) {
    const q = questionOf(posted.title);
    add({ who: 'product', label: q ? `Waiting on product: ${q}` : 'Waiting on product', link: posted.posted!.link, since: posted.posted!.at });
  } else if (inherited && base) {
    const q = productQuestion(inherited.label);
    const root = /^Waiting on product \(via (#\d+)\)/.exec(inherited.label)?.[1] ?? prLabel(base.number);
    add({ who: 'product', label: `Waiting on product (via ${root})${q ? `: ${q}` : ''}`, link: inherited.link, ...(inherited.since ? { since: inherited.since } : {}) });
  } else if (ctx.productStage) add({ who: 'product', label: 'Waiting on product', link: ctx.productStage.link });
  if (ctx.qaOwed) add({ who: 'qa', label: 'QA checking the latest push' });
  const qa = ctx.qa ? qaViewOf(ctx.qa, pr.head_sha) : undefined;
  if (qa && stage === 'draft' && !ctx.qaOwed) {
    if (qa.state === 'findings') add({ who: 'engineer', label: `Fix what QA found at ${qa.sha}`, ...(qa.at ? { since: qa.at } : {}) });
    else if (qa.state !== 'passed') add({ who: 'qa', label: qa.state === 'stale' ? `QA has not reviewed the push to ${short(pr.head_sha)}` : `QA has no review of ${short(pr.head_sha)} on record` });
  }
  if (base) {
    // The root cause: the base's product wait, else its first live blocker that is not held / base / deferred, else the first one.
    const first = baseLive.find((x) => x.who === 'product') ?? baseLive.find((x) => !x.held && !x.deferred && x.who !== 'base') ?? baseLive[0];
    const why = !first ? '' : first.held ? ", which you're keeping as a draft" : `, which is waiting on ${WHO_WORDS[first.who]}: ${first.who === 'product' ? productQuestion(first.label) || first.label : first.label}`;
    add({ who: 'base', label: `Behind ${prLabel(base.number)} (not merged)${why}`, link: base.link });
  }
  if (pr.ci === 'pending') add(pendingCi(pr, now));
  if (stage === 'ready' && (pr.other_requested ?? []).length) add({ who: 'reviewers', label: `Ready, reviewers asked: ${pr.other_requested!.join(', ')}` });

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
  if (!n && stage === 'draft' && ctx.touch && now.getTime() - ms(ctx.touch) <= PR_STALLED_AFTER_MS && !b.some((x) => x.who === 'engineer' || x.held)) add({ who: 'engineer', label: 'Engineer working on it', since: ctx.touch });

  if (!b.some((x) => !x.contradicted)) {
    if (stage === 'draft' && qa?.state === 'passed') add({ who: 'qa', label: `QA passed at ${qa.sha}: QA marks it ready` });
    else if (stage === 'draft') add({ who: 'eric', label: "Draft: nothing blocking, mark ready when you're happy" });
    else if (stage === 'approved') add({ who: 'eric', label: 'Approved: ready to merge' });
    else add({ who: 'reviewers', label: (pr.other_requested ?? []).length ? `Waiting on reviewers (${pr.other_requested!.join(', ')})` : 'Waiting on reviewers' });
  }
  // Eric's first, then the rest in the order above, then what the note says against the board's view.
  const live = b.filter((x) => !x.contradicted);
  const front = (x: Blocker) => x.who === 'eric' && !x.held;
  const blockers = [...live.filter(front), ...live.filter((x) => !front(x)), ...b.filter((x) => x.contradicted)];

  const noteView: NoteView | undefined = n && { bot: n.bot, text: n.note, set_at: n.set_at, card: n.card, kinds: n.waiting_on, stale, ...(ctx.noteExpired ? { expired: ctx.noteExpired } : {}) };
  const last = newest([pr.updated_at, ctx.touch, n?.set_at, ...ctx.cards.map((c) => c.at)]);
  const stalled = last && !reviewersOnly(blockers) && now.getTime() - ms(last) > PR_STALLED_AFTER_MS ? { since: last } : null;

  // Nothing will move a draft that only waits on passive things while no bot is scheduled to look at it again.
  const owned = live.filter((x) => !passive(x));
  const unattended = stage === 'draft' && live.length > 0 && !owned.length && !ctx.followUp ? { reason: unattendedReason(live) } : null;
  return { stage, blockers, ...(qa ? { qa } : {}), ...(noteView ? { note: noteView } : {}), ...(ctx.say ? { say: ctx.say } : {}), stalled, unattended };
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
