// Turn attribution (docs/telemetry.md "Turn attribution", schema v10). Deterministic, no AI, no network: it reads rows the
// telemetry store already holds (bot_turns, bot_turn_costs, events) and writes one turn_attribution row per bot turn with
//   - trigger: what started the turn (human | scheduler | webhook | agent | native_grokbot | unknown) and the mechanism;
//   - work: category (board_dev | product_dev | administrative | other), tickets, PRs, cards and one deliverable key;
//   - outcome: implementation | investigation | verification | waiting | administrative | duplicate | no_op;
//   - artifacts beyond board / PR-head / CI state: commits, pushes, plans, reviews, videos, Claude Code runs, cards, replies;
//   - concurrency: overlapping turns, same-target overlaps and the earlier turn a duplicate repeats;
//   - cost: provider cents, steps, tokens and duration (bot_turn_costs), Claude Code's own estimate and video job time.
// Subagent turns (conversation id sand-subagent-*) point at the parent bot turn that spawned them (parent_turn_id / root_turn_id),
// so reports roll detached work up to the turn and deliverable that asked for it. The parent is confirmed (trigger_attribution 'exact',
// mechanism subagent_spawn:confirmed) when the subagent's ab calls carry parent_invocation_id (AB_PARENT_INVOCATION_ID from its brief's
// SUBAGENT ENV line) naming a known turn, in any session (a fresh routine run spawns subagents too); otherwise it is the time heuristic
// ('correlated'). A turn that spawned subagents is never no_op: its outcome is administrative / delegation (orchestration overhead). Re-running a window rewrites only rows whose
// values changed (row_sha), so the hourly export re-emits a row only when it changed.
//
// Why the old turn.started outcome said 'unprompted' for most spend: it looked only at board wake_outbox rows completed since the
// bot's previous turn (any session). Subagents have no wake of their own; card answers, item messages, worker results, Slack
// replies and reminders are delivered without an outbox row; and a delivery is logged when its webhook call returns, often a
// few seconds after the bot's first ab call. The rules below read every delivery the board logs and allow for that race.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const RULES_VERSION = 3; // 3: confirmed parentage (parent_invocation_id), delegation outcome basis, repeat_same_trigger only for board wakes / timers
export const TRIGGER_WINDOW_MS = 60 * 60_000;  // a delivery can start a main-session turn up to 60 min later
export const TRIGGER_RACE_MS = 60_000;         // or be logged up to 60 s after that turn's first ab call (webhook round trip)
export const CONTINUATION_MS = 5 * 60_000;     // a main-session turn this soon after the same session's previous turn continues it
export const SUBAGENT_PARENT_MS = 6 * 3_600_000; // a subagent's parent turn started at most this long before it
export const REPEAT_MS = 60 * 60_000;          // an artifact-free turn on the same deliverable this soon after another repeats it
const CONTEXT_MS = 24 * 3_600_000;             // turns and deliveries read before the window, for parents, triggers and repeats

export type TriggerSource = 'human' | 'scheduler' | 'webhook' | 'agent' | 'native_grokbot' | 'unknown';
export type WorkCategory = 'board_dev' | 'product_dev' | 'administrative' | 'other';
export type Outcome = 'implementation' | 'investigation' | 'verification' | 'waiting' | 'administrative' | 'duplicate' | 'no_op';
export type Delivery = { at: number; source: TriggerSource; mechanism: string; rank: number; ref: string; wakeId?: number | null; workItem?: string | null };
export type ActivityClass = 'productive_local' | 'investigation' | 'external_waiting' | 'redundant' | 'routine_coordination' | 'unattributed';
export type Pool = 'engineering' | 'video_production' | 'unattributed';

/** What the turn's time went to, from its outcome: only work that made or checked something counts as productive. */
export function activityClass(o: { outcome: Outcome; basis: string }): ActivityClass {
  if (o.outcome === 'implementation' || o.outcome === 'verification') return 'productive_local';
  if (o.outcome === 'investigation') return 'investigation';
  if (o.outcome === 'duplicate' || o.basis === 'reminder_no_change') return 'redundant';
  if (o.outcome === 'waiting') return 'external_waiting';
  if (o.outcome === 'administrative' || o.basis === 'help_or_rules_only') return 'routine_coordination';
  return 'unattributed';
}
type Json = Record<string, any>;

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);
const iso = (n: number) => new Date(n).toISOString();
const parse = (s: unknown): Json => { try { return s ? JSON.parse(String(s)) : {}; } catch { return {}; } };

/**
 * A logged delivery to a bot -> who caused it. rank orders several deliveries one turn answers (lower wins): a person's action
 * beats a worker result, which beats an outside event, which beats a board timer. null: not a delivery that starts a turn.
 */
export function classifyDelivery(source: string, kind: string, outcome: string | null, meta: Json): Omit<Delivery, 'at' | 'ref'> | null {
  const ok = outcome === 'delivered' || (source === 'wake' && kind === 'rewake' && /^woken/.test(outcome ?? ''));
  if (!ok) return null;
  if (source === 'webhook') {
    const m = /^(deliver|forward)\.(.+)$/.exec(kind);
    if (!m) return null;
    const ev = m[2];
    if (m[1] === 'forward' && (meta.actor === 'human' || ['decision.answered', 'item.message', 'review.answer', 'slack.sent'].includes(ev)))
      return { source: 'human', mechanism: 'board_human:' + ev, rank: 0 };
    if (ev === 'claude_code.result') return { source: 'webhook', mechanism: 'worker_result:claude_code', rank: 1 };
    if (ev === 'planner_video.result') return { source: 'webhook', mechanism: 'worker_result:video', rank: 1 };
    if (ev === 'php_check.done') return { source: 'webhook', mechanism: 'worker_result:php_check', rank: 1 };
    if (ev === 'ask.rewake' || ev === 'wake.not_picked_up' || ev === 'bot.stuck') return { source: 'scheduler', mechanism: 'board_reminder:' + ev, rank: 3 };
    if (ev.startsWith('pr.') || ev === 'ci.result') return { source: 'webhook', mechanism: 'github:' + ev, rank: 2 };
    if (ev === 'slack.reply') return { source: 'webhook', mechanism: 'slack:reply', rank: 2 };
    return { source: 'webhook', mechanism: 'board_event:' + ev, rank: 2 };
  }
  if (source === 'flow' && kind === 'wake.delivered') return { source: 'webhook', mechanism: 'board_wake:' + String(meta.task ?? 'unknown'), rank: 2 };
  if (source === 'wake' && kind === 'rewake') return { source: 'scheduler', mechanism: 'board_reminder:rewake', rank: 3 };
  if (source === 'wake' && (kind === 'work.dispatch' || kind === 'wake.sent')) return { source: 'webhook', mechanism: 'board_dispatch', rank: 2 };
  if (source === 'script' && kind === 'review_push.wake') return { source: 'webhook', mechanism: 'github:pr.review_push', rank: 2 };
  return null;
}

export type SessionKind = 'main' | 'subagent' | 'other_bot_session' | 'unknown';
export function sessionKind(session: string | null, bot: string, owners: Map<string, string>): SessionKind {
  if (!session) return 'unknown';
  if (session.startsWith('sand-subagent-')) return 'subagent';
  const owner = owners.get(session);
  if (!owner) return 'unknown';
  return owner.toLowerCase() === bot.toLowerCase() ? 'main' : 'other_bot_session';
}

/** rows-backend#N from a PR ref (2519, #2519, rows-backend#2519, ROWSHR/rows-backend#2519, a PR URL). */
export function normPr(v: unknown): string | null {
  const s = String(v ?? '').trim().replace(/^(?:mypr|pr):/, '');
  if (!s) return null;
  const url = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(s);
  if (url) return url[1] + '#' + url[2];
  const named = /^(?:[\w.-]+\/)?([A-Za-z][\w.-]*)[#/](\d+)$/.exec(s);
  if (named) return named[1] + '#' + named[2];
  const bare = /^#?(\d+)$/.exec(s);
  return bare ? 'rows-backend#' + bare[1] : null;
}
const CARD_RE = /^(?:planner|engineer|qa|eggbot|grok|dr-eggbot|grokbot|grok-bot)-[a-z0-9][a-z0-9-]*$/i;
/** Ticket and PR a card id names by convention (correlated): planner-rows-7237-intake -> ROWS-7237, qa-pr-2450-review -> #2450. */
export function refsFromCard(card: string): { ticket: string | null; pr: string | null } {
  const t = /(?:^|-)rows-(\d{3,6})(?:-|$)/i.exec(card);
  const p = /^(?:engineer|qa)-(?:pr|prc|mypr)-(\d{2,6})(?:-|$)/i.exec(card);
  return { ticket: t ? 'ROWS-' + t[1] : null, pr: p ? 'rows-backend#' + p[1] : null };
}

const BOOKKEEPING = new Set(['ab.handoff', 'ab.say', 'ab.clear', 'ab.done', 'ab.auth', 'ab.note', 'ab.stamp', 'ab.supersede', 'ab.undo-pass', 'ab.fix-sha', 'ab.notify', 'ab.push-card']);
const META_READS = new Set(['ab.help', 'ab.--help', 'ab.rules', 'ab.schema', 'ab.lint', 'ab.brief']);
const READS = new Set(['ab.context', 'ab.decisions', 'ab.read', 'ab.show', 'ab.thread', 'ab.detail', 'ab.activity', 'ab.open', 'ab.work', 'ab.pr-status', 'ab.ci-diagnosis', 'ab.review-status', 'ab.reviews']);

export type Artifacts = {
  commits: number; pushes: number; plans: number; reviews: number; review_drafts: number; videos: number; claude_runs: number; claude_files_changed: number;
  cards_raised: number; replies: number; slack_drafts: number; php_checks: number; ci_waits: number; builds: number; completions: number;
};
export type TurnFacts = {
  tickets: Map<string, number>; prs: Map<string, number>; cards: Map<string, number>;
  reads: number; metaReads: number; bookkeeping: number; failedCalls: number; identicalRepeats: number; writes: number; videoJobs: number;
  artifacts: Artifacts; claudeCostUsd: number; videoMs: number; productRepo: number; boardRepo: number;
};
export function emptyFacts(): TurnFacts {
  return {
    tickets: new Map(), prs: new Map(), cards: new Map(), reads: 0, metaReads: 0, bookkeeping: 0, failedCalls: 0, identicalRepeats: 0, writes: 0, videoJobs: 0,
    artifacts: { commits: 0, pushes: 0, plans: 0, reviews: 0, review_drafts: 0, videos: 0, claude_runs: 0, claude_files_changed: 0, cards_raised: 0, replies: 0, slack_drafts: 0, php_checks: 0, ci_waits: 0, builds: 0, completions: 0 },
    claudeCostUsd: 0, videoMs: 0, productRepo: 0, boardRepo: 0,
  };
}
const bump = (m: Map<string, number>, k: string | null) => { if (k) m.set(k, (m.get(k) ?? 0) + 1); };

/** Fold one event of the turn (same bot + run id) into its facts. */
export function addEvent(f: TurnFacts, e: { source: string; kind: string; outcome: string | null; ticket: string | null; pr: string | null; repo: string | null; metrics: Json; meta: Json }, bot: string): void {
  const { kind, meta, metrics } = e;
  const card = (id: unknown) => {
    const s = String(id ?? '').replace(/^decision:/, '');
    if (!CARD_RE.test(s)) return;
    bump(f.cards, s);
    const r = refsFromCard(s);
    bump(f.tickets, r.ticket); bump(f.prs, r.pr);
  };
  const t = e.ticket && /^ROWS-\d+$/i.test(e.ticket) ? e.ticket.toUpperCase() : null;
  bump(f.tickets, t);
  bump(f.prs, normPr(e.pr));
  if (e.repo === 'rows-backend') f.productRepo++;
  if (e.repo === 'agent-board' || e.repo === 'eric-skills') f.boardRepo++;
  card(meta.card_id); card(meta.card); card(meta.item_key); card(meta.decision_id);
  if (Array.isArray(meta.args_shape)) {
    const a = meta.args_shape as unknown[];
    for (let i = 0; i < a.length; i++) {
      const v = String(a[i]);
      if ((v === '--id' || v === '--card') && i + 1 < a.length) card(a[i + 1]);
      else if (!v.startsWith('-') && !v.startsWith('<')) { card(v); if (/^[\w.-]+#\d+$/.test(v)) bump(f.prs, normPr(v)); if (/^ROWS-\d+$/i.test(v)) bump(f.tickets, v.toUpperCase()); }
    }
  }
  if (e.source === 'ab_cli') {
    if (e.outcome && e.outcome !== 'ok') f.failedCalls++;
    if (BOOKKEEPING.has(kind)) f.bookkeeping++;
    else if (META_READS.has(kind)) f.metaReads++;
    else if (READS.has(kind) && !(kind === 'ab.reviews' && meta.input_sha256)) f.reads++;
    if (meta.wrote) f.writes++;
    if (kind === 'ab.build') f.artifacts.builds++;
    if (kind === 'ab.qa-record' || kind === 'ab.qa-finding') f.artifacts.reviews++;
    if (kind === 'ab.reviews' && meta.input_sha256) f.artifacts.review_drafts++;
    return;
  }
  const A = f.artifacts;
  if (kind.startsWith('video.production')) f.videoJobs++;
  if (kind === 'card.attempt' && meta.identical_repeat === true) f.identicalRepeats++;
  else if (kind === 'card.raise' && e.outcome === 'ok') { A.cards_raised++; if (bot === 'Planner' && /-(?:plan|intake)(?:-|$)/.test(String(meta.card_id ?? ''))) A.plans++; }
  else if (kind === 'card.reply') A.replies++;
  else if (kind === 'card.slack-draft') A.slack_drafts++;
  else if (kind === 'completion.recorded') A.completions++;
  else if (kind === 'lifecycle.changes_committed') A.commits += Number(metrics.commits ?? 0) || 0;
  else if (kind === 'lifecycle.changes_pushed' && (e.outcome ?? 'ok') === 'ok') A.pushes++;
  else if (kind === 'claude_code.run') { A.claude_runs++; A.claude_files_changed += Number(metrics.files_changed ?? 0) || 0; f.claudeCostUsd += Number(metrics.cost_usd ?? 0) || 0; }
  else if (kind === 'video.production') { if (e.outcome === 'built') A.videos++; f.videoMs += Number(metrics.render_ms ?? 0) + Number(metrics.tts_ms ?? 0) + Number(metrics.assembly_ms ?? 0) + Number(metrics.validate_ms ?? 0); }
  else if (kind === 'php_check.job') A.php_checks++;
  else if (kind === 'ci_wait.local' || kind === 'ci_wait.github') A.ci_waits++;
}

const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
const BOARD_CARD = /^(?:eggbot|dr-eggbot|grok-bots?)-/i;

/** Category from what the turn touched: the board bot or board cards -> board_dev; ROWS tickets / rows-backend PRs -> product_dev. */
export function workCategory(bot: string, f: TurnFacts): { category: WorkCategory; basis: string } {
  const boardCards = [...f.cards.keys()].filter((c) => BOARD_CARD.test(c)).length;
  if (bot === 'dr eggbot') return { category: 'board_dev', basis: 'bot' };
  if (f.tickets.size || f.prs.size || f.productRepo) return { category: 'product_dev', basis: f.tickets.size ? 'ticket' : f.prs.size ? 'pr' : 'repo' };
  if (boardCards || f.boardRepo && (f.artifacts.commits || f.artifacts.pushes)) return { category: 'board_dev', basis: boardCards ? 'card' : 'repo' };
  if (f.cards.size || f.bookkeeping || f.metaReads || f.reads) return { category: 'administrative', basis: f.cards.size ? 'card_bookkeeping' : 'board_only' };
  return { category: 'other', basis: 'no_signal' };
}

/** The deliverable a turn works toward: ticket, else PR, else card; with its kind from the bot and what it made. */
export function deliverable(bot: string, f: TurnFacts, category: WorkCategory): { key: string | null; kind: string | null } {
  const A = f.artifacts;
  const ticket = top(f.tickets), pr = top(f.prs), card = top(f.cards);
  if (category === 'board_dev') return { key: card ? 'card:' + card : bot === 'dr eggbot' ? 'board:dr-eggbot' : null, kind: 'board_change' };
  const key = ticket ?? pr ?? (card ? 'card:' + card : null);
  if (!key) return { key: null, kind: null };
  const kind = A.videos ? 'video' : bot === 'Planner' ? 'plan' : bot === 'QA' ? 'review' : bot === 'Engineer' && (pr || A.commits || A.pushes) ? 'pr' : ticket ? 'ticket' : pr ? 'pr' : 'card';
  return { key, kind };
}

/**
 * Outcome, first match wins: made something > checked something > delegated to subagents that made or checked something > repeated an earlier
 * turn > waited > looked into a target > bookkeeping or untargeted board reads > delegated (children made nothing) > nothing.
 * `delegated` counts the turn's subagents (confirmed, or correlated and started while it ran) and `delegatedArtifacts` what they made; a
 * parent that delegated is orchestration overhead (administrative / delegation), never no_op (cost audit Dec 29: parent 8603 coalesced 46
 * answers and spawned 12 subagents with 19 commits, yet counted as an avoidable no_op).
 *
 * @example
 * ```ts
 * import { outcomeOf, emptyFacts } from './turn-attribution.ts'
 * const o = { repeatOf: null, changedInTurn: 0, triggerSource: 'human' as const }
 * assert.deepEqual(outcomeOf(emptyFacts(), o), { outcome: 'no_op', basis: 'nothing_observed' })
 * assert.deepEqual(outcomeOf(emptyFacts(), { ...o, delegated: 12, delegatedArtifacts: 27 }), { outcome: 'administrative', basis: 'delegation_productive' })
 * assert.deepEqual(outcomeOf(emptyFacts(), { ...o, delegated: 1, delegatedArtifacts: 0 }), { outcome: 'administrative', basis: 'delegation' })
 * ```
 */
export function outcomeOf(f: TurnFacts, o: { repeatOf: number | null; repeatKind?: string | null; changedInTurn: number; triggerSource: TriggerSource; delegated?: number; delegatedArtifacts?: number }): { outcome: Outcome; basis: string } {
  const A = f.artifacts;
  if (A.commits || A.pushes || A.claude_files_changed || A.videos || A.plans || A.slack_drafts || A.builds && f.writes)
    return { outcome: 'implementation', basis: A.commits || A.pushes ? 'commit' : A.claude_files_changed ? 'claude_code' : A.videos ? 'video' : A.plans ? 'plan' : A.slack_drafts ? 'slack_draft' : 'build' };
  if (A.reviews || A.review_drafts || A.php_checks) return { outcome: 'verification', basis: A.reviews || A.review_drafts ? 'review' : 'php_check' };
  if (o.delegated && o.delegatedArtifacts) return { outcome: 'administrative', basis: 'delegation_productive' };
  if (o.repeatOf != null) return { outcome: 'duplicate', basis: o.repeatKind ?? 'repeat_of_turn' };
  if (f.identicalRepeats && !A.cards_raised && !A.replies) return { outcome: 'duplicate', basis: 'identical_card_repeat' };
  if (A.ci_waits) return { outcome: 'waiting', basis: 'ci_wait' };
  if (o.triggerSource === 'scheduler' && !o.changedInTurn && !A.cards_raised && !A.replies) return { outcome: 'waiting', basis: 'reminder_no_change' };
  if (A.claude_runs || f.reads && (f.tickets.size || f.prs.size || f.cards.size)) return { outcome: 'investigation', basis: A.claude_runs ? 'claude_code' : 'target_reads' };
  if (A.cards_raised || A.replies || A.completions || f.bookkeeping || f.writes) return { outcome: 'administrative', basis: A.cards_raised ? 'card' : A.replies ? 'reply' : 'bookkeeping' };
  if (o.delegated) return { outcome: 'administrative', basis: 'delegation' };
  if (f.reads) return { outcome: 'administrative', basis: 'board_reads_no_target' };
  return { outcome: 'no_op', basis: f.metaReads ? 'help_or_rules_only' : 'nothing_observed' };
}

export function artifactTotal(f: TurnFacts): number {
  const A = f.artifacts;
  return A.commits + A.pushes + A.plans + A.reviews + A.review_drafts + A.videos + A.claude_files_changed + A.cards_raised + A.replies + A.slack_drafts;
}

type TurnRow = {
  id: number; bot: string; session_id: string | null; invocation_id: string; started_at: string; last_seen_at: string; calls: number;
  changed_in_turn: number; changed_since_prev_turn: number | null;
  steps: number | null; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null;
  cost_cents: number | null; first_step_at: string | null; last_step_at: string | null; shared_request: number | null; legacy: string | null;
  model: string | null; context_peak_tokens: number | null;
};
export type AttributionSummary = { since: string; until: string; turns: number; written: number; by_trigger: Record<string, number> };

/** Recompute turn_attribution for turns that started in [since, until). owners maps an agent's own conversation id to its board name. */
export function computeTurnAttribution(db: DatabaseSync, opts: { since: string; until: string; owners?: Map<string, string>; now?: () => number }): AttributionSummary {
  const owners = opts.owners ?? new Map<string, string>();
  const now = iso((opts.now ?? Date.now)());
  const lo = iso(ms(opts.since) - CONTEXT_MS), hi = iso(ms(opts.until) + SUBAGENT_PARENT_MS);
  const turns = db.prepare(`SELECT b.id, b.bot, b.session_id, b.invocation_id, b.started_at, b.last_seen_at, b.calls, b.changed_in_turn, b.changed_since_prev_turn,
      c.steps, c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_write_tokens, c.cost_cents, c.first_step_at, c.last_step_at, c.shared_request, c.model, c.context_peak_tokens,
      (SELECT outcome FROM events e WHERE e.event_uid = 'turn:' || b.bot || ':' || b.invocation_id) AS legacy
    FROM bot_turns b LEFT JOIN bot_turn_costs c ON c.turn_id = b.id WHERE b.started_at >= ? AND b.started_at < ? ORDER BY b.started_at, b.id`).all(lo, hi) as TurnRow[];

  // Facts per (bot, run id) from every event that carries the run id.
  const facts = new Map<string, TurnFacts>();
  const parentInv = new Map<string, string>(); // (bot, run id) -> the spawning turn's run id its own ab calls name (confirmed parentage)
  const key = (bot: string, inv: string) => bot + '|' + inv;
  const invs = new Set(turns.map((t) => t.invocation_id));
  const botsOfInv = new Map<string, string[]>();
  for (const t of turns) botsOfInv.set(t.invocation_id, [...(botsOfInv.get(t.invocation_id) ?? []), t.bot]);
  for (const e of db.prepare(`SELECT source, kind, outcome, bot, invocation_id, parent_invocation_id, ticket, pr, repo, metrics, meta FROM events
      WHERE occurred_at >= ? AND occurred_at < ? AND invocation_id IS NOT NULL AND kind != 'turn.started' AND NOT (source = 'subprocess' AND kind = 'gh')`).iterate(lo, hi) as Iterable<Json>) {
    if (!invs.has(e.invocation_id)) continue;
    const bots = botsOfInv.get(e.invocation_id) ?? [];
    const bot = e.bot && bots.includes(e.bot) ? e.bot : bots.length === 1 ? bots[0] : null;
    if (!bot) continue;
    const k = key(bot, e.invocation_id);
    const f = facts.get(k) ?? emptyFacts();
    addEvent(f, { source: e.source, kind: e.kind, outcome: e.outcome, ticket: e.ticket, pr: e.pr, repo: e.repo, metrics: parse(e.metrics), meta: parse(e.meta) }, bot);
    facts.set(k, f);
    // Only the bot's own ab calls name a spawner (the Claude launcher's rows carry the launching turn as parent, not a spawner).
    if (e.source === 'ab_cli' && e.parent_invocation_id && e.parent_invocation_id !== e.invocation_id && !parentInv.has(k)) parentInv.set(k, e.parent_invocation_id);
  }

  // Claude Code runs carry no run id: they join the turn whose dispatch event named the same launch_id.
  const launches = new Map<string, string>();
  for (const e of db.prepare("SELECT bot, invocation_id, meta FROM events WHERE occurred_at >= ? AND occurred_at < ? AND source = 'flow' AND kind = 'lifecycle.claude_dispatch_requested' AND invocation_id IS NOT NULL")
    .iterate(lo, hi) as Iterable<Json>) {
    const bots = botsOfInv.get(e.invocation_id) ?? [];
    const bot = e.bot && bots.includes(e.bot) ? e.bot : bots.length === 1 ? bots[0] : null;
    const id = parse(e.meta).launch_id;
    if (bot && id) launches.set(String(id), key(bot, e.invocation_id));
  }
  for (const e of db.prepare("SELECT source, kind, outcome, ticket, pr, repo, metrics, meta FROM events WHERE occurred_at >= ? AND occurred_at < ? AND source = 'subprocess' AND kind = 'claude_code.run'")
    .iterate(lo, hi) as Iterable<Json>) {
    const meta = parse(e.meta);
    const k = launches.get(String(meta.launch_id ?? ''));
    if (!k) continue;
    const f = facts.get(k) ?? emptyFacts();
    addEvent(f, { source: e.source, kind: e.kind, outcome: e.outcome, ticket: e.ticket, pr: e.pr, repo: e.repo, metrics: parse(e.metrics), meta: {} }, k.split('|')[0]);
    facts.set(k, f);
  }

  // Deliveries per bot, in time order.
  const deliveries = new Map<string, Delivery[]>();
  for (const e of db.prepare(`SELECT event_uid, occurred_at, source, kind, outcome, bot, meta FROM events WHERE occurred_at >= ? AND occurred_at < ? AND bot IS NOT NULL
      AND (source IN ('webhook', 'script') OR (source = 'flow' AND kind = 'wake.delivered') OR (source = 'wake' AND kind IN ('rewake', 'work.dispatch', 'wake.sent')))
      ORDER BY occurred_at`).iterate(lo, hi) as Iterable<Json>) {
    const c = classifyDelivery(e.source, e.kind, e.outcome, parse(e.meta));
    if (!c) continue;
    const b = String(e.bot).toLowerCase();
    const list = deliveries.get(b) ?? [];
    const meta = parse(e.meta); // only the board's wake.delivered event names the outbox row and its work items
    list.push({ ...c, at: ms(e.occurred_at), ref: e.event_uid, wakeId: Number.isInteger(meta.wake_id) ? meta.wake_id : null, workItem: meta.work_item_ids?.[0] ?? null });
    deliveries.set(b, list);
  }

  type Out = {
    t: TurnRow; f: TurnFacts; sk: SessionKind; owner: string | null; start: number; end: number;
    trig: { source: TriggerSource; mechanism: string; ref: string | null; at: number | null; attribution: string; coalesced: number; wakeId?: number | null; workItem?: string | null };
    pool?: Pool;
    parent: number | null; root: number; depth: number; cat: { category: WorkCategory; basis: string }; del: { key: string | null; kind: string | null };
    inherited: number; repeatOf: number | null; repeatKind: string | null; outcome?: { outcome: Outcome; basis: string }; ov: { any: number; sameBot: number; sameTarget: number };
  };
  const out: Out[] = [];
  const byId = new Map<number, Out>();
  const used = new Set<string>();
  const lastMainEnd = new Map<string, number>();
  const mainTurns = new Map<string, Out[]>(); // per bot, main-session turns in start order
  const byInv = new Map<string, Out>();        // run id -> its earliest turn (any bot, any session): confirmed parents
  for (const t of turns) {
    const f = facts.get(key(t.bot, t.invocation_id)) ?? emptyFacts();
    const sk = sessionKind(t.session_id, t.bot, owners);
    const start = ms(t.started_at);
    const end = Math.max(ms(t.last_seen_at), ms(t.last_step_at) || 0, start);
    let trig: Out['trig'] = { source: 'unknown', mechanism: 'unobserved', ref: null, at: null, attribution: 'unknown', coalesced: 0 };
    let parent: number | null = null;
    const named = parentInv.get(key(t.bot, t.invocation_id));
    const confirmed = named ? byInv.get(named) : undefined;
    if (confirmed && confirmed.start <= start) {
      // Confirmed: the subagent's own ab calls name the spawning turn's run id (the SUBAGENT ENV line of the brief it started from).
      parent = confirmed.t.id;
      trig = { source: 'agent', mechanism: 'subagent_spawn:confirmed', ref: 'turn:' + parent, at: confirmed.start, attribution: 'exact', coalesced: 0 };
    } else if (sk === 'subagent') {
      // Correlated: the same bot's latest main-session turn that started before this one (within SUBAGENT_PARENT_MS).
      const mains = mainTurns.get(t.bot) ?? [];
      for (let i = mains.length - 1; i >= 0; i--) { const m = mains[i]; if (start - m.start > SUBAGENT_PARENT_MS) break; if (m.start <= start) { parent = m.t.id; break; } }
      trig = { source: 'agent', mechanism: parent != null ? 'subagent_spawn' : 'subagent_spawn:no_parent_seen', ref: parent != null ? 'turn:' + parent : null, at: null, attribution: parent != null ? 'correlated' : 'unknown', coalesced: 0 };
    } else if (sk === 'other_bot_session') {
      trig = { source: 'agent', mechanism: 'acting_for_bot_in_session_of:' + (owners.get(t.session_id ?? '') ?? '?'), ref: null, at: null, attribution: 'exact', coalesced: 0 };
    } else {
      const list = deliveries.get(t.bot.toLowerCase()) ?? [];
      const cand = list.filter((d) => !used.has(d.ref) && d.at <= start + TRIGGER_RACE_MS && d.at >= start - TRIGGER_WINDOW_MS);
      if (cand.length) {
        for (const d of cand) used.add(d.ref);
        const best = [...cand].sort((a, b) => a.rank - b.rank || b.at - a.at)[0];
        const wake = [best, ...cand.filter((d) => d.rank === best.rank)].find((d) => d.wakeId != null);
        trig = { source: best.source, mechanism: best.mechanism, ref: best.ref, at: best.at, attribution: 'correlated', coalesced: cand.length, wakeId: wake?.wakeId, workItem: wake?.workItem };
      } else {
        const prevEnd = t.session_id ? lastMainEnd.get(t.session_id) : undefined;
        if (prevEnd !== undefined && start - prevEnd <= CONTINUATION_MS) trig = { source: 'native_grokbot', mechanism: 'session_continuation', ref: null, at: prevEnd, attribution: 'correlated', coalesced: 0 };
        else trig = { source: 'unknown', mechanism: sk === 'main' ? 'no_board_delivery:chat_or_peer_message' : 'unknown_session', ref: null, at: null, attribution: 'unknown', coalesced: 0 };
      }
      if (t.session_id) lastMainEnd.set(t.session_id, Math.max(end, lastMainEnd.get(t.session_id) ?? 0));
    }
    const o: Out = { t, f, sk, owner: t.session_id ? owners.get(t.session_id) ?? null : null, start, end, trig, parent, root: t.id, depth: 0,
      cat: { category: 'other', basis: '' }, del: { key: null, kind: null }, inherited: 0, repeatOf: null, repeatKind: null, ov: { any: 0, sameBot: 0, sameTarget: 0 } };
    if (parent != null) { const p = byId.get(parent); if (p) { o.root = p.root; o.depth = p.depth + 1; } }
    if (sk === 'main') mainTurns.set(t.bot, [...(mainTurns.get(t.bot) ?? []), o]);
    if (!byInv.has(t.invocation_id)) byInv.set(t.invocation_id, o);
    out.push(o); byId.set(t.id, o);
  }
  // A main turn right after its own subagents finished is their completion callback, not an unknown trigger.
  for (const o of out) {
    if (o.sk !== 'main' || o.trig.source !== 'unknown') continue;
    const sub = out.find((s) => s.sk === 'subagent' && s.t.bot === o.t.bot && s.end <= o.start && o.start - s.end <= CONTINUATION_MS && s.parent != null && s.parent !== o.t.id);
    if (sub) o.trig = { source: 'native_grokbot', mechanism: 'subagent_completion', ref: 'turn:' + sub.t.id, at: sub.end, attribution: 'correlated', coalesced: 0 };
  }
  // Category and deliverable; a subagent with no refs of its own works on its parent's.
  for (const o of out) {
    o.cat = workCategory(o.t.bot, o.f);
    o.del = deliverable(o.t.bot, o.f, o.cat.category);
    const p = o.parent != null ? byId.get(o.parent) : undefined;
    if (p && !o.del.key && p.del.key) { o.del = p.del; o.cat = { category: p.cat.category, basis: 'inherited:' + p.cat.basis }; o.inherited = 1; }
  }
  // Concurrency and repeats. Turns in one tree (parent and subagents) never count against each other.
  const targets = (o: Out) => new Set([...o.f.tickets.keys(), ...o.f.prs.keys(), ...o.f.cards.keys(), ...(o.del.key ? [o.del.key] : [])]);
  const tset = new Map<number, Set<string>>(out.map((o) => [o.t.id, targets(o)]));
  for (let i = 0; i < out.length; i++) {
    const a = out[i];
    for (let j = 0; j < out.length; j++) {
      if (i === j) continue;
      const b = out[j];
      if (a.root === b.root) continue;
      if (b.start < a.end && a.start < b.end) {
        a.ov.any++;
        if (a.t.bot === b.t.bot) a.ov.sameBot++;
        const ta = tset.get(a.t.id)!, tb = tset.get(b.t.id)!;
        if ([...ta].some((x) => tb.has(x))) a.ov.sameTarget++;
      }
      // Duplicate: an earlier turn of the same bot (another tree) on the same deliverable, and this turn made nothing. Either the two ran at
      // the same time, or the same kind of nudge (same root trigger mechanism, not a person) came back within REPEAT_MS and nothing changed.
      if (a.repeatOf == null && a.del.key && b.t.bot === a.t.bot && b.del.key === a.del.key && b.start < a.start && artifactTotal(a.f) === 0) {
        const ra = byId.get(a.root) ?? a, rb = byId.get(b.root) ?? b;
        const concurrent = b.end > a.start;
        // A repeated nudge needs a nudge: a board wake or timer of the same mechanism. Not a root with no trigger identity (a parentless
        // routine run, a session continuation, an unknown start) and not a worker result, where each result is its own event (Dec 29:
        // Grok Bot 8698 "repeated" 8690 on #2745, but they handled two different Claude launches).
        const nudge = (ra.trig.source === 'webhook' || ra.trig.source === 'scheduler') && !ra.trig.mechanism.startsWith('worker_result:');
        const sameNudge = nudge && a.start - b.start <= REPEAT_MS && !a.t.changed_in_turn && ra.trig.mechanism === rb.trig.mechanism;
        if (concurrent || sameNudge) { a.repeatOf = b.t.id; a.repeatKind = concurrent ? 'concurrent_same_deliverable' : 'repeat_same_trigger'; }
      }
    }
  }
  // Delegation: the subagents a turn spawned. A confirmed child always counts; a correlated one only when it started while the parent ran
  // (TRIGGER_RACE_MS after its last step: the spawning step can be its last). The 6 h correlation alone does not show who spawned it, and
  // routine runs look like subagents too (Dec 29: Planner main 8620 ended 20:08; the 20:12 routine run and its subagent were not its).
  const kids = new Map<number, { n: number; artifacts: number }>();
  for (const o of out) {
    const p = o.parent != null ? byId.get(o.parent) : undefined;
    if (!p || (o.trig.attribution !== 'exact' && o.start > p.end + TRIGGER_RACE_MS)) continue;
    const k = kids.get(p.t.id) ?? { n: 0, artifacts: 0 };
    k.n++; k.artifacts += artifactTotal(o.f);
    kids.set(p.t.id, k);
  }
  for (const o of out) o.outcome = outcomeOf(o.f, { repeatOf: o.repeatOf, repeatKind: o.repeatKind, changedInTurn: o.t.changed_in_turn, triggerSource: o.trig.source,
    delegated: kids.get(o.t.id)?.n ?? 0, delegatedArtifacts: kids.get(o.t.id)?.artifacts ?? 0 });
  // Root trigger: what started the tree.
  const rootOf = (o: Out) => byId.get(o.root) ?? o;

  // Planner's video jobs are their own pool; a subagent with no video signal of its own stays in its parent's pool (parents come first).
  for (const o of out) {
    const video = o.t.bot === 'Planner' && (o.f.videoJobs > 0 || o.f.artifacts.videos > 0 || o.f.videoMs > 0 || o.trig.mechanism === 'worker_result:video');
    const p = o.parent != null ? byId.get(o.parent) : undefined;
    o.pool = video ? 'video_production' : p?.pool === 'video_production' ? p.pool : o.cat.category === 'other' ? 'unattributed' : 'engineering';
  }

  const since = ms(opts.since), until = ms(opts.until);
  const rows = out.filter((o) => o.start >= since && o.start < until);
  const ins = db.prepare(`INSERT INTO turn_attribution (${COLS.join(', ')})
    VALUES (${COLS.map(() => '?').join(', ')})
    ON CONFLICT(turn_id) DO UPDATE SET ${COLS.filter((c) => c !== 'turn_id').map((c) => c + ' = excluded.' + c).join(', ')}
    WHERE turn_attribution.row_sha IS NOT excluded.row_sha`);
  let written = 0;
  const byTrigger: Record<string, number> = {};
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const o of rows) {
      const t = o.t, r = rootOf(o), A = o.f.artifacts;
      const arr = (m: Map<string, number>) => (m.size ? JSON.stringify([...m.keys()].sort()) : null);
      const workItem = r.trig.workItem ?? o.del.key;
      const usage = t.steps ? null : t.shared_request ? 'usage_on_shared_request' : 'usage_not_recorded';
      const prompt = usage ? null : (t.input_tokens ?? 0) + (t.cache_read_tokens ?? 0) + (t.cache_write_tokens ?? 0);
      const missing: Record<string, string> = {};
      if (r.trig.source === 'unknown') missing.trigger = r.trig.mechanism;
      if (r.trig.wakeId == null) missing.wake_id = r.trig.source === 'unknown' ? 'trigger_unknown' : 'not_a_board_wake';
      if (!workItem) missing.work_item = 'no_wake_item_ticket_pr_or_card';
      if (!t.session_id) missing.session_id = 'not_reported';
      if (usage) missing.usage = usage;
      else if (!t.model) missing.effective_model_id = 'provider_sent_no_model';
      const vals: (string | number | null)[] = [t.id, t.bot, o.sk, o.owner, o.parent, o.root, o.depth,
        o.trig.source, o.trig.mechanism, o.trig.ref, o.trig.at != null ? iso(o.trig.at) : null, o.trig.at != null ? o.start - o.trig.at : null, o.trig.attribution, o.trig.coalesced,
        r.trig.source, r.trig.mechanism, t.legacy, o.cat.category, o.cat.basis, arr(o.f.tickets), arr(o.f.prs), arr(o.f.cards), o.del.key, o.del.kind, o.inherited,
        o.outcome!.outcome, o.outcome!.basis, JSON.stringify(A), artifactTotal(o.f), A.commits, A.pushes, A.plans, A.reviews + A.review_drafts, A.videos, A.cards_raised, A.replies,
        A.claude_runs, Math.round(o.f.claudeCostUsd * 10000) / 10000, o.f.videoMs,
        o.ov.any, o.ov.sameBot, o.ov.sameTarget, o.repeatOf,
        t.started_at, iso(o.end), o.end - o.start, t.steps ?? 0,
        (t.input_tokens ?? 0) + (t.output_tokens ?? 0) + (t.cache_read_tokens ?? 0) + (t.cache_write_tokens ?? 0), t.cost_cents ?? 0, t.shared_request ?? 0, t.changed_in_turn, RULES_VERSION,
        r.trig.wakeId ?? null, workItem, t.session_id, activityClass(o.outcome!), o.pool!, usage ? null : t.model, usage ? null : t.steps, prompt, usage ? null : t.context_peak_tokens,
        Object.keys(missing).length ? JSON.stringify(missing) : null];
      const sha = hash(JSON.stringify(vals));
      const res = ins.run(...vals, sha, now);
      written += Number(res.changes);
      byTrigger[o.trig.source] = (byTrigger[o.trig.source] ?? 0) + 1;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return { since: opts.since, until: opts.until, turns: rows.length, written, by_trigger: byTrigger };
}

export const COLS = ['turn_id', 'bot', 'session_kind', 'session_owner', 'parent_turn_id', 'root_turn_id', 'depth',
  'trigger_source', 'trigger_mechanism', 'trigger_ref', 'trigger_at', 'trigger_lag_ms', 'trigger_attribution', 'triggers_coalesced', 'root_trigger_source', 'root_trigger_mechanism',
  'legacy_trigger', 'work_category', 'category_basis', 'tickets', 'prs', 'cards', 'deliverable_key', 'deliverable_kind', 'refs_inherited',
  'outcome', 'outcome_basis', 'artifacts', 'artifact_total', 'commits', 'pushes', 'plans', 'reviews', 'videos', 'cards_raised', 'replies', 'claude_runs', 'claude_cost_usd', 'video_ms',
  'overlap_turns', 'overlap_same_bot', 'overlap_same_target', 'duplicate_of_turn_id',
  'started_at', 'ended_at', 'duration_ms', 'steps', 'tokens', 'cost_cents', 'shared_request', 'changed_in_turn', 'rules_version',
  'wake_id', 'work_item', 'session_id', 'activity_class', 'consumption_pool', 'effective_model_id', 'inference_steps', 'context_tokens', 'context_tokens_peak', 'missing_attribution',
  'row_sha', 'computed_at'];
