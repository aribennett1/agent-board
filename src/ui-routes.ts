import { clearNotices } from './notices.ts';
import { approveMessage } from './message-approval.ts';
import { attentionEvent } from './attention-telemetry.ts';
import { listActivity } from './activity.ts';
import { runAbRetrying } from './ab-retry.ts';
import { dismissNote, editNote, listNoteItems, listNotes, noteItemsError, restoreNote, setNoteItems, useBotVersion } from './page-notes.ts';
import { botStatus } from './bot-status.ts';
import { taskTableOf } from './task-table.ts';
import { readPhpCheckQueue, withPhpCheckPrs, withPhpCheckRows } from './php-check-queue.ts';
import { readBoxqQueue } from './boxq-queue.ts';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { OWNERS, addNote, getTask, type Clock } from './board.ts';
import type { PlannerGlanceConfig, WebhookConfig } from './config.ts';
import { hasOpenTickets, plannerGlance } from './planner-glance.ts';
import { MAX_NUDGE_TEXT, nudgeTask, nudgeTicket } from './board-nudge.ts';
import { ericEvent, payloadTickets, readTimeline, recordEvent } from './ticket-events.ts';
import { BOT_KEY, pausedBot, routeWebhook } from './routing.ts';
import { alertNoWakeLink } from './wake-alert.ts';
import { slimPayload } from './context.ts';
import { itemOfEvent, wakeOf, withWake } from './wake-kind.ts';
import { trackActWake } from './bot-wake.ts';
import { shadowBegin, shadowFinish, type LegacyTrace } from './disposition-log.ts';
import { hydrateRows } from './review-rows.ts';
import { markMergeOnly } from './merge-only-cards.ts';
import { markBaseGated } from './base-gate.ts';
import { deliveryLogEntry } from './deliver.ts';
import { ghExec, readFeed, refreshFeed, type FeedDeps } from './feed.ts';
import { makeTimelineFetcher, parsePrLink } from './pr-timeline.ts';
import { withMyStatus } from './my-pr-inputs.ts';
import { withTicketLinks } from './ticket-pr-link.ts';
import { boardDeltas, decisionDetail, doneView, liveView, prDetail } from './board-view.ts';
import { makeOriginalComments, withOriginal, withOriginals, type CommentGh } from './original-comment.ts';
import { ghRun } from './gh.ts';
import { claimClosesCard, closedCardNote, isRevise, NOT_RELEVANT_REASON, reviseAskId, storesAnswer } from './card-lifecycle.ts';
import { isBoardBot, raisedByOf, type BoardBot } from '../ui/src/raisedBy.ts';
import { randomUUID } from 'node:crypto';
import { subprocessEvent, webhookDelivery } from './telemetry-board.ts';
import { ENV_CORRELATION, ENV_PARENT } from './telemetry.ts';
import { handleDecline } from './review-decline.ts';
import { makeAutoPost, type GhRunner } from './review-auto-post.ts';
import { makeGithubSend } from './github-post.ts';
import { makeSlackSend, type SlackCall } from './slack-send.ts';
import { reportFailure } from './failure-hook.ts';
import { isTestRun, wakeFetch } from './test-run.ts';
import { routeSessionLazy } from './session-route-lazy.ts';

// The action board UI's server side, ported from the original local board's dev-server routes (/__ab/*):
// the live board feed, the webhook forwarder, the conversation record, delivery log, priority and "Not relevant".
// The board document is written by bin/ab.mjs into SQLite; tasks waiting on a person and open cards are merged in
// as decision cards, and answers to those go straight back to the task as notes.

type Json = Record<string, any>;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const AB_BIN = join(ROOT, 'bin', 'ab.mjs');
const MAX_BODY = 64 * 1024;
const MAX_LOG_BODY = 8 * 1024;
const MAX_AB_BODY = 1024;
export const WEBHOOK_EVENTS = new Set(['decision.answered', 'item.message', 'decision.clarify', 'decision.not_relevant', 'review.answer']);
const PRIORITY_LEVELS = new Set(['high', 'medium', 'low']);
// ab exit codes: 2 bad input, 4 answered, 5 unknown id. Anything else, or a timeout, is 502.
const AB_EXIT_STATUS: Record<number, number> = { 2: 400, 4: 409, 5: 404 };
const CLEAR_EXIT_STATUS: Record<number, number> = { 2: 400, 5: 404 };

export type UiOptions = {
  /** Where the Planner ticket glance reads its ticket list and plans (src/planner-glance.ts). Left out: no Planner rows. */
  planner?: PlannerGlanceConfig;
  dbPath?: string;
  webhook?: WebhookConfig | null;
  fetchImpl?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
  distDir?: string;
  repliesDir?: string;
  assistantName?: string;
  timeZone?: string;
  /** Override the ab runner (tests). */
  runAb?: (args: string[], stdin?: string) => Promise<{ code: number | null; timedOut?: boolean }>;
  /** Waits between retries of a board write that found the board busy (src/ab-retry.ts); tests shorten them. */
  abRetryDelaysMs?: readonly number[];
  /** The .env file re-read on every forward for the per-bot webhook keys (AB_WEBHOOK_URL_<BOT>, AB_WEBHOOK_SECRET_<BOT>). */
  envFile?: string;
  /** Override the GitHub / Linear fetchers behind the feed (tests). */
  feed?: FeedDeps;
  /** The gh read of a comment a reply card answers (src/original-comment.ts). Tests stub it; under a test run the default reads nothing. */
  originalGh?: CommentGh;
  /** The board's own Post of approved review drafts (src/review-auto-post.ts): the gh runner (tests mock it) and the environment read for AUTO_POST_REVIEWS. */
  autoPost?: { gh?: GhRunner; env?: Record<string, string | undefined>; netRetryMs?: number[] };
  /** The board's own Send of approved Slack drafts (src/slack-send.ts): the Slack caller (tests mock it) and the environment read for SLACK_USER_TOKEN. */
  slackSend?: { slack?: SlackCall; env?: Record<string, string | undefined> };
  /** The board's own Post of approved GitHub comments (src/github-post.ts): the gh runner (tests mock it). */
  githubSend?: { gh?: GhRunner; quickRetry?: boolean };
};

type RunAb = (args: string[], stdin?: string) => Promise<{ code: number | null; timedOut?: boolean }>;

/** Runs bin/ab.mjs against dbPath for the server (actor human); the ab event nests under this subprocess event. Code null when there is no dbPath, a timeout or a crash. */
export function makeRunAb(dbPath?: string): RunAb {
  return (args, stdin) => new Promise<{ code: number | null; timedOut?: boolean }>((done) => {
    if (!dbPath) return done({ code: null });
    const uid = randomUUID();
    const startedAt = Date.now();
    const env: NodeJS.ProcessEnv = { ...process.env, AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_TELEMETRY_ACTOR: 'human', [ENV_CORRELATION]: uid, [ENV_PARENT]: uid };
    delete env.AB_FILE;
    delete env.AB_URL;
    const child = execFile(process.execPath, [AB_BIN, ...args], { env, timeout: 15000 }, (err, stdout) => {
      const code = !err ? 0 : typeof err.code === 'number' && !err.killed ? err.code : null;
      subprocessEvent({ category: `ab.${args[0] ?? ''}`, startedAt, code, uid, outBytes: typeof stdout === 'string' ? Buffer.byteLength(stdout) : null, meta: { actor: 'human', timed_out: !!err?.killed } });
      done({ code, ...(err?.killed ? { timedOut: true } : {}) });
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

const EMPTY_BOARD = () => ({ updated_at: new Date(0).toISOString(), decisions: [] as Json[], glance: { waiting: [], tickets: [], others: [], mine: [] } });
const REPLY_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4' };

/** Parse a single-range `bytes=` header. Invalid syntax is ignored (full body). An unsatisfiable range is 416. */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | 'all' | 'unsatisfiable' {
  if (!header) return 'all';
  const raw = header.trim();
  if (!raw.toLowerCase().startsWith('bytes=')) return 'all';
  const spec = raw.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) return 'all';
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m || (m[1] === '' && m[2] === '')) return 'all';
  if (m[1] === '') {
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) return 'unsatisfiable';
    if (size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

function replyFileBody(file: string, start: number, end: number): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>;
}

const EMPTY_PROJECT = () => ({ title: '', updated_at: new Date(0).toISOString(), parent: { id: '', url: '' }, milestones: [] });

function doc(db: DatabaseSync, key: 'board' | 'project'): Json | null {
  const row = db.prepare('SELECT json FROM ui_doc WHERE key = ?').get(key) as { json: string } | undefined;
  if (!row) return null;
  try {
    // A drafted review is one record: its Home card is derived from it on read (src/review-rows.ts).
    return key === 'board' ? hydrateRows(JSON.parse(row.json)) : JSON.parse(row.json);
  } catch {
    return null;
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isId = (v: unknown): v is string => isStr(v) && v.length > 0;
const isStrOrList = (v: unknown) => isStr(v) || (Array.isArray(v) && v.every(isStr));

const BOT_OF_AUTHOR: Record<string, string> = { planner: 'Planner', engineer: 'Engineer', qa: 'QA', ops: 'dr eggbot', chief: 'Grok Bot' };

/** Task questions and open cards, as decision cards. Ids: task:<task>:<note>, card:<card>. */
export function derivedDecisions(db: DatabaseSync): Json[] {
  const state = new Map((db.prepare('SELECT decision_id, priority, cleared_at, answered_at FROM ui_derived_state').all() as Json[]).map((r) => [r.decision_id, r]));
  const out: Json[] = [];
  const questions = db.prepare(`SELECT n.*, t.title, t.state, t.ticket, t.pr FROM notes_latest n JOIN tasks t ON t.id = n.task_id
    WHERE n.kind = 'question' AND t.state NOT IN ('merged','done')
      AND NOT EXISTS (SELECT 1 FROM notes a WHERE a.task_id = n.task_id AND a.author = 'human' AND a.id > n.id)
    ORDER BY n.id`).all() as Json[];
  for (const n of questions) {
    const id = `task:${n.task_id}:${n.id}`;
    const s = state.get(id);
    if (s?.cleared_at || s?.answered_at) continue;
    const owner = OWNERS[n.state as keyof typeof OWNERS] ?? n.author;
    out.push({
      id, title: String(n.title).slice(0, 60), card_ref: null,
      context: `${n.author} asked this on task ${n.task_id}${n.ticket ? ` (${n.ticket})` : ''}. The task is in ${n.state}.`,
      question: n.body, what_happens_after: `Your answer is added to task ${n.task_id} as a note and wakes ${owner}.`,
      options: [], tier: 'decision', group: `task:${n.task_id}`, ...(BOT_OF_AUTHOR[n.author] ? { raised_by: BOT_OF_AUTHOR[n.author] } : {}),
      priority: s?.priority ?? (n.state === 'waiting_human' ? 'high' : 'medium'),
      created_at: n.created_at, updated_at: n.created_at,
    });
  }
  const cards = db.prepare(`SELECT c.*, t.title, t.state FROM cards c JOIN tasks t ON t.id = c.task_id WHERE c.resolved_at IS NULL ORDER BY c.id`).all() as Json[];
  for (const c of cards) {
    const id = `card:${c.id}`;
    const s = state.get(id);
    if (s?.cleared_at || s?.answered_at) continue;
    let facts: string;
    try {
      facts = Object.entries(JSON.parse(c.body)).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
    } catch {
      facts = String(c.body);
    }
    out.push({
      id, title: `${String(c.kind).replace(/_/g, ' ')}: ${c.title}`.slice(0, 60), card_ref: null,
      context: `The board raised a ${String(c.kind).replace(/_/g, ' ')} card on task ${c.task_id}, which is in ${c.state}.`,
      question: `What should happen next on task ${c.task_id}?`, details: facts ? facts.split('\n') : undefined,
      what_happens_after: `Your answer is added to task ${c.task_id} as a note and the card is closed.`,
      options: [], tier: 'blocking', group: `task:${c.task_id}`,
      priority: s?.priority ?? 'high', created_at: c.created_at, updated_at: c.created_at,
    });
  }
  return out;
}

/** The id `ab ask` gives the ask a webhook payload becomes (see askOf in bin/ab.mjs); null for events that are not asks. */
export function askIdOf(p: Json): string | null {
  if (p.event === 'item.message') return isId(p.message_id) ? p.message_id : null;
  if (!isId(p.decision_id)) return null;
  if (p.event === 'decision.answered') return isRevise(p) ? reviseAskId(p) : `${p.decision_id}:answer`;
  if (p.event === 'decision.clarify') return `${p.decision_id}:clarify:${p.clicked_at}`;
  if (p.event === 'decision.not_relevant') return `${p.decision_id}:not-relevant`;
  return null;
}

/** Each ask with its check state: read (the assistant ran ab answer/reply/read on the item after it), delivered (webhook 2xx), else sent. */
function asksWithStatus(db: DatabaseSync, asks: Json[]): Json[] {
  const delivered = new Set((db.prepare('SELECT ask_id FROM ui_ask_delivered').all() as Json[]).map((r) => r.ask_id));
  const read = new Map((db.prepare('SELECT item_key, read_at FROM ui_item_read').all() as Json[]).map((r) => [r.item_key, r.read_at]));
  return asks.map((a) => ({ ...a, status: (read.get(a.item_key) ?? '') >= a.at ? 'read' : delivered.has(a.id) ? 'delivered' : 'sent' }));
}

/** Every card the board holds: the ab-written ones and those derived from task notes. */
const storedDecisions = (db: DatabaseSync, b: Json): Json[] => [...(Array.isArray(b.decisions) ? b.decisions : []), ...derivedDecisions(db)];

/**
 * The board the UI renders: the ab-written document plus derived task decisions and the project tab, the Notes tab's notes
 * (page_notes) and their saved sub-card flag/collapse state (note_items: note id -> item key -> {flagged, collapsed}).
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { boardFeed } from './ui-routes.ts'
 * import { postNote, setNoteItems } from './page-notes.ts'
 * const db = open(':memory:')
 * postNote(db, { id: 'grok-prep', bot: 'Grok Bot', title: 'Prep', body: '- One\n  - Links: ROWS-1' }, '2026-12-01T00:00:00Z')
 * setNoteItems(db, 'grok-prep', ['ROWS-1'], { flagged: true }, '2026-12-01T01:00:00Z')
 * const b = boardFeed(db)
 * assert.deepEqual(b.page_notes.map((n) => n.id), ['grok-prep'])
 * assert.deepEqual(b.note_items, { 'grok-prep': { 'ROWS-1': { flagged: true, collapsed: false } } })
 * ```
 */
export function boardFeed(db: DatabaseSync, planner?: PlannerGlanceConfig, now: Date = new Date()): Json {
  const b: Json = doc(db, 'board') ?? EMPTY_BOARD();
  markMergeOnly(b, db);
  // QA review-comment cards for teammate PRs not targeting dev are held off Home and In flight (src/base-gate.ts).
  try { markBaseGated(b, db); } catch { /* base unreadable: nothing held */ }
  const notifications = db.prepare('SELECT id, bot, text, next_update, link, title, created_at, cleared_at FROM ui_notifications WHERE cleared_at IS NULL ORDER BY created_at DESC, id DESC').all();
  // My tickets, My PRs and Others' PRs come only from the server's own fetch (src/feed.ts), never from the ab document.
  const f = readFeed(db);
  // Planner tickets (stage and last bot touch, src/planner-glance.ts) come first; a Linear feed ticket with the same id is left out.
  const stages = planner ? plannerGlance(db, planner, b, now, [...(f?.mine ?? []), ...(f?.others ?? [])]) : [];
  const tickets = [...stages.filter((s) => s.received), ...(f?.tickets ?? []).filter((t: Json) => !stages.some((s) => s.id === t.id))];
  // My PRs get what each one waits on, worked out on this read (src/my-pr-status.ts); nothing of it is stored.
  // The php-check queue (src/php-check-queue.ts): the strip's jobs, plus a chip on the My PRs and In flight rows that have one. Unreadable means none.
  // The boxq queue (src/boxq-queue.ts): heavy host-side jobs, shown under php-check in the Engineer box; absent when idle or unreadable.
  const boxq = readBoxqQueue();
  const phpCheck = readPhpCheckQueue([...(f?.mine ?? []), ...(f?.others ?? [])] as { number: number; branch?: string }[], undefined, now);
  const glance = { ...(b.glance ?? {}), tickets, mine: withPhpCheckPrs(withTicketLinks(withMyStatus(db, b, f?.mine ?? [], f?.others ?? [], stages, now), stages), phpCheck, now), others: f?.others ?? [], ...(planner ? { planner: stages, planner_linear: hasOpenTickets(planner) } : {}) };
  const watchSynced = (db.prepare("SELECT value FROM pr_watch_meta WHERE key = 'last_sync'").get() as { value: string } | undefined)?.value ?? null;
  const feed = f ? { fetched_at: f.fetched_at, github: f.github, linear: f.linear, watch_synced_at: watchSynced } : null;
  const decisions = storedDecisions(db, b);
  return { ...b, ...(Array.isArray(b.reviews) ? { reviews: b.reviews.map(({ card: _card, ...r }: Json) => r) } : {}), glance, feed, ...(Array.isArray(b.asks) ? { asks: asksWithStatus(db, b.asks) } : {}), decisions, project: doc(db, 'project') ?? EMPTY_PROJECT(), notifications, page_notes: listNotes(db), note_items: listNoteItems(db),bot_status: botStatus(db, undefined, glance.mine), task_table: withPhpCheckRows(taskTableOf(db, { decisions: decisions.filter((d: Json) => !b.base_gated?.[String(d?.id)]), details: b.details, asks: b.asks, stamps: b.stamps, heads: b.heads }, glance, now), phpCheck, now), ...(phpCheck.jobs.length || phpCheck.history?.length ? { php_check_queue: phpCheck } : {}), ...(boxq.jobs.length ? { boxq_queue: boxq } : {}) };
}

export { deliveryLogEntry };

/** The text a person typed or picked, from any board payload. */
export function payloadText(p: Json): string {
  if (p.event === 'decision.answered') {
    if ((p.action === 'send' || isRevise(p)) && isStr(p.text)) return p.text;
    return isStr(p.custom_text) ? p.custom_text : Array.isArray(p.answer_label) ? p.answer_label.join(', ') : String(p.answer_label ?? '');
  }
  if (p.event === 'decision.clarify') return 'Please explain this better.';
  if (p.event === 'decision.not_relevant') return 'Not relevant anymore.';
  return String(p.text ?? '');
}

/** Delivery-log outcome for Eric's answer on a closed card, sent to its owner as a note. */
const CLOSED_CARD_NOTE = 'closed_card_note';

function derivedTarget(db: DatabaseSync, id: unknown): { task: string; card?: number } | null {
  if (!isStr(id)) return null;
  let m = /^task:(.+):(\d+)$/.exec(id);
  if (m && getTask(db, m[1])) return { task: m[1] };
  m = /^card:(\d+)$/.exec(id);
  if (m) {
    const c = db.prepare('SELECT task_id FROM cards WHERE id = ?').get(Number(m[1])) as { task_id: string } | undefined;
    if (c) return { task: c.task_id, card: Number(m[1]) };
  }
  return null;
}

function markDerived(db: DatabaseSync, id: string, col: 'cleared_at' | 'answered_at' | 'priority', value: string) {
  db.prepare(`INSERT INTO ui_derived_state (decision_id, ${col}) VALUES (?, ?) ON CONFLICT(decision_id) DO UPDATE SET ${col} = excluded.${col}`).run(id, value);
}

/** The built UI's main script path (/assets/index-<hash>.js) from dist/index.html, or null when the UI is not built.
 * An open tab compares it with the script it loaded, so a tab left open across a deploy knows it runs old code. */
export function uiBuild(distDir = join(ROOT, 'ui', 'dist')): string | null {
  const file = join(distDir, 'index.html');
  if (!existsSync(file)) return null;
  return /\/assets\/[\w.-]+\.js/.exec(readFileSync(file, 'utf8'))?.[0] ?? null;
}

/**
 * Mount the board UI's /__ab/* routes on the app: the live board, the webhook forwarder (answers go through task-session routing,
 * src/session-route-lazy.ts, unchanged unless AB_SESSION_ROUTING=fresh), the conversation record and the delivery log.
 * @no-example mounts HTTP routes that read and write the board DB; covered by test/ui-routes.test.ts and test/session-routing.test.ts
 */
export function mountUi(app: Hono, db: DatabaseSync, clock: Clock, o: UiOptions = {}) {
  const fetchImpl = o.fetchImpl ?? wakeFetch(fetch as unknown as NonNullable<UiOptions['fetchImpl']>);
  const distDir = o.distDir ?? join(ROOT, 'ui', 'dist');
  const repliesDir = o.repliesDir ?? (o.dbPath ? join(resolve(o.dbPath, '..'), 'replies') : null);
  const runAb = o.runAb ?? makeRunAb(o.dbPath);
  // `ab ask` stores his answer on the card: a busy board (lock exit 5, timeout) is retried, and a write still lost is logged loudly (src/ab-retry.ts, GB-340).
  const recordAsk = (body: string) => {
    let what = 'ab ask';
    try { const p = JSON.parse(body); const id = p?.decision_id ?? p?.card_id ?? p?.item_id ?? p?.id; if (isStr(id)) what = `storing his answer on ${id}`; } catch { /* ab refuses it */ }
    return runAbRetrying(runAb, ['ask', '-'], { stdin: body, delays: o.abRetryDelaysMs, db, what, now: () => clock.now() });
  };
  // /__ab/ask is only the browser re-sending history it already delivered (ui/src/App.tsx); a new answer is stored by
  // /__ab/webhook. One at a time, so a page load (or a tab still running an older UI, which sends everything at once)
  // never puts dozens of `ab ask` on the board lock ahead of a real answer.
  let replays: Promise<unknown> = Promise.resolve();
  const replayAsk = (body: string): Promise<boolean> => {
    const r = replays.then(() => recordAsk(body));
    replays = r.catch(() => undefined);
    return r;
  };

  // Sends a board payload to the bot it is for (or the default hook) with the server-side URL and auth. The bot gets the
  // answer and the card it is about, not the browser's whole payload; the full payload is already recorded (recordAsk) and
  // the bot reads the rest with `ab context`. Records the delivery; status is null when nothing reached the receiver.
  // Shadow disposition (src/disposition-log.ts): one wake_dispositions row per forwarded event, next to what the forward did. Never changes it.
  const forward = async (p: Json, how: { msgId?: string | null; local?: boolean; outcome?: string } = {}): Promise<{ status: number | null; hook: boolean }> => {
    const trace: LegacyTrace = { outcome: 'unknown', items: new Map() };
    let shadow: ReturnType<typeof shadowBegin> = null;
    try {
      const item = itemOfEvent(p);
      const answer = isStr(p.answer) ? p.answer : isStr(p.action) ? p.action : null;
      shadow = shadowBegin({ db, task: 'forward', bot: isStr(p.to_bot) ? p.to_bot : 'unknown', at: clock.now().toISOString(), event: isStr(p.event) ? p.event : null, status: answer ? answer.slice(0, 40) : null, items: item ? [{ key: item.key, kind: item.kind }] : [] });
    } catch { /* shadow only */ }
    let r: { status: number | null; hook: boolean } | undefined;
    try {
      r = await forwardLegacy(p, how, trace);
      return r;
    } finally {
      try {
        if (trace.outcome === 'unknown') trace.outcome = r?.status == null ? 'not_sent' : r.status < 300 ? 'sent' : 'http_' + r.status;
        shadowFinish(shadow, trace, trace.outcome === 'sent');
      } catch { /* never reaches the caller */ }
    }
  };
  const forwardLegacy = async (p: Json, how: { msgId?: string | null; local?: boolean; outcome?: string }, trace: LegacyTrace): Promise<{ status: number | null; hook: boolean }> => {
    const route = routeWebhook(db, p, () => derivedDecisions(db), o.webhook ?? null, o.envFile);
    trace.bot = route.bot ?? (route.via === 'default' ? 'Grok Bot' : null);
    const hook = route.webhook;
    // A paused bot: his answer is already stored on the board; hold the wake (rewake sends it once the bot is unpaused).
    if (route.bot && pausedBot(db, route.bot)) {
      const at = clock.now().toISOString();
      const ref = String(p.decision_id ?? p.item_key ?? p.item_id ?? p.event);
      db.prepare("INSERT INTO wake_outbox (idem_key, task, bot, kind, refs, state, attempts, last_error, created_at, updated_at, completed_at) VALUES (?, 'forward', ?, ?, ?, 'paused', 0, 'held: bot paused', ?, ?, ?)")
        .run(`forward:${route.bot}:${ref}:${at}`, route.bot, wakeOf(p), JSON.stringify([ref]), at, at, at);
      webhookDelivery({ kind: `forward.${String(p.event)}`, event: p.event, recipient: route.bot, via: route.via, http: null, ok: null, startedAt: Date.now(), outcome: 'paused', refs: [p.item_key, p.link, p.card_ref], meta: { actor: 'human', decision_id: isStr(p.decision_id) ? p.decision_id : null, local: !!how.local } });
      trace.outcome = 'paused';
      return { status: 202, hook: true };
    }
    // The answer fell back to Grok Bot's hook because the bot has no key: keep the fallback, but say so loudly.
    if (route.via === 'default' && route.bot && BOT_KEY[route.bot]) {
      try { alertNoWakeLink(db, route.bot, clock.now()); } catch (e) { console.error(`wake-alert failed: ${(e as Error).message}`); }
    }
    const fwdStarted = Date.now();
    const fwd = (http: number | null, ok: boolean | null, outcome?: string) => webhookDelivery({
      kind: `forward.${String(p.event)}`, event: p.event, recipient: route.bot ?? (route.via === 'default' ? 'Grok Bot' : null), via: route.via, http, ok, startedAt: fwdStarted, outcome: outcome ?? how.outcome,
      refs: [p.item_key, p.link, p.card_ref], meta: { actor: 'human', decision_id: isStr(p.decision_id) ? p.decision_id : null, local: !!how.local },
    });
    if (!hook) { fwd(null, null, how.local ? 'stored_local' : 'no_route'); return { status: null, hook: false }; }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hook.auth) headers.Authorization = hook.auth;
    let status: number | null = null;
    // Eric's answer is an act wake: the header, its item line and `items` go out with it (src/wake-kind.ts). trackActWake starts the 30-minute re-wake clock and In flight auto-nudge at delivery.
    const item = itemOfEvent(p);
    const kind = wakeOf(p);
    // Task-scoped session routing (docs/session-routing.md): unchanged unless AB_SESSION_ROUTING=fresh; never throws.
    const sent = JSON.stringify(await routeSessionLazy(db, slimPayload(withWake(p, kind, item ? [item] : [], route.bot ?? null), route.bot), route.via === 'bot' ? route.bot : null));
    try {
      const up = await fetchImpl(hook.url, { method: 'POST', headers, body: sent, signal: AbortSignal.timeout(15000) });
      status = up.status;
      const askId = askIdOf(p);
      const at = clock.now().toISOString();
      recordEvent(db, { ticket: payloadTickets(db, p).tickets, bot: route.bot, kind: 'answer.delivered', at, detail: { http: up.status, ok: up.ok, event: p.event }, source_key: askId ? `deliv:${askId}${up.ok ? '' : `:${up.status}`}` : undefined });
      if (up.ok) {
        if (askId) db.prepare('INSERT OR IGNORE INTO ui_ask_delivered (ask_id, delivered_at) VALUES (?, ?)').run(askId, at);
        if (how.msgId) db.prepare('INSERT OR IGNORE INTO ui_delivered (message_id) VALUES (?)').run(how.msgId);
        const bot = isBoardBot(route.bot) ? route.bot : route.via === 'default' ? 'Grok Bot' : null;
        if (kind === 'act' && item && bot) trackActWake(db, { bot, item, askId, at });
      }
    } catch {
      status = null;
    }
    fwd(status, status !== null && status < 300);
    return { status, hook: true };
  };

  // Post on a QA review draft: the board posts the stored comment itself and wakes QA only when that fails.
  const autoPost = makeAutoPost({ db, runAb, gh: o.autoPost?.gh, env: o.autoPost?.env, netRetryMs: o.autoPost?.netRetryMs, now: () => clock.now(), wake: (p) => forward(p) });

  // Send on a Slack draft: the board posts Eric's text to Slack itself; the bot only hears that it is done (or nothing when it failed).
  const slackSend = makeSlackSend({ db, runAb, abRetryDelaysMs: o.abRetryDelaysMs, slack: o.slackSend?.slack, env: o.slackSend?.env, now: () => clock.now() });
  const githubSend = makeGithubSend({ db, runAb, abRetryDelaysMs: o.abRetryDelaysMs, gh: o.githubSend?.gh, now: () => clock.now(), quickRetry: o.githubSend?.quickRetry, wake: (p) => forward(p) });
  // Every destination the board posts to itself: its Send / Post is posted before anything is recorded; the bot is told afterwards (notice) or not at all.
  type Sent = { ok: boolean | null; duplicate?: boolean; error?: string; held?: string };
  const senders: { name: string; target: (p: Json) => { cardId: string; text: string } | null; post: (id: string, text: string) => Promise<any>; notice?: (sent: any, p: Json) => Json; declinesQuietly?: (p: Json) => boolean }[] = [
    { name: 'slack', target: slackSend.target, post: slackSend.post, notice: slackSend.notice },
    { name: 'github', target: githubSend.target, post: githubSend.post, declinesQuietly: githubSend.declinesQuietly },
  ];
  const jsonOnly = (ct: string | undefined) => String(ct ?? '').startsWith('application/json');
  async function body(req: Request, limit: number): Promise<string | null> {
    const text = await req.text();
    return Buffer.byteLength(text) > limit ? null : text;
  }

  // The live board: only what Eric sees without opening Show done (src/board-view.ts), and with ?since=<rev> only what
  // changed since that one. ?view=all is the whole board, unchanged, for bin/ab.mjs and anything else that reads it.
  // Server-Timing says how long the feed, the slim view and the delta took, so a slow request is visible in DevTools.
  const deltas = boardDeltas();
  const fullFeed = () => ({ ...boardFeed(db, o.planner), webhook_configured: Boolean(o.webhook) });
  // The comment each review-reply card answers, for the page only (src/original-comment.ts): ?view=all, bots and posting see the stored cards.
  const originals = makeOriginalComments(db, { gh: o.originalGh ?? (isTestRun() ? async () => { throw new Error('no GitHub reads in tests'); } : (args) => ghRun(args, 'original-comment', 'api')) });
  const shown = (d: Json | null) => (d ? withOriginal(d, originals.get) : d);
  const boardHeaders = (parts: string[]) => ({
    'Cache-Control': 'no-store',
    'Server-Timing': parts.join(', '),
  });
  app.get('/__ab/board', (c) => {
    const t0 = performance.now();
    const full = fullFeed();
    const t1 = performance.now();
    const feed = `feed;dur=${(t1 - t0).toFixed(1)}`;
    if (c.req.query('view') === 'all') return c.json(full, 200, boardHeaders([feed, `total;dur=${(t1 - t0).toFixed(1)}`]));
    const body = deltas(withOriginals(liveView(full), originals, full), c.req.query('since') ?? null);
    const t2 = performance.now();
    return c.json(body, 200, boardHeaders([feed, `slim;dur=${(t2 - t1).toFixed(1)}`, `total;dur=${(t2 - t0).toFixed(1)}`]));
  });
  // Done topics the live board leaves out, a page at a time, for one bot section's Show done.
  app.get('/__ab/board/done', (c) => {
    const offset = Number(c.req.query('offset')) || 0;
    const limit = Number(c.req.query('limit')) || 20;
    const full = fullFeed();
    return c.json(withOriginals(doneView(full, { bot: c.req.query('bot') || undefined, offset, limit }), originals, full), 200, { 'Cache-Control': 'no-store' });
  });
  // One card whole, which the live board leaves as a stub once it is answered, fetched when its line in a topic's history opens. A card no
  // longer on the board reads back as kept: archived, else as cleared (its last ui_tombstones row). Read only: it stays closed.
  app.get('/__ab/decision', (c) => {
    const id = c.req.query('id') ?? '';
    const kept = (): Json | null => {
      try {
        const a = db.prepare('SELECT json FROM archive_cards WHERE card_id = ?').get(id) as { json: string } | undefined;
        if (a) return JSON.parse(a.json);
        const t = db.prepare('SELECT json FROM ui_tombstones WHERE card_id = ? ORDER BY id DESC LIMIT 1').get(id) as { json: string } | undefined;
        const row = t ? JSON.parse(t.json) : null;
        return row?.card && !row.restored ? { ...row.card, cleared: { at: row.at, reason: row.reason } } : null;
      } catch { return null; }
    };
    const d = shown(decisionDetail(storedDecisions(db, doc(db, 'board') ?? EMPTY_BOARD()), id) ?? (id ? kept() : null));
    return d ? c.json(d, 200, { 'Cache-Control': 'no-store' }) : c.json({ error: 'no such card' }, 404);
  });
  // A PR row's description and open comments, which the live board leaves out until the row is opened.
  app.get('/__ab/pr-detail', (c) => {
    const d = prDetail(fullFeed(), c.req.query('link') ?? '');
    return d ? c.json(d, 200, { 'Cache-Control': 'no-store' }) : c.json({ error: 'no such PR row' }, 404);
  });

  // One of Eric's PRs' timeline (opens, reviews, comments, replies, pushes, CI, labels), fetched when its row's Timeline opens; cached ~60s.
  const timeline = makeTimelineFetcher(o.feed?.gh ?? ghExec);
  app.get('/__ab/pr-timeline', async (c) => {
    const link = c.req.query('link') ?? '';
    const feed = readFeed(db);
    if (!parsePrLink(link) || !(feed?.mine ?? []).some((p: Json) => p.link === link)) return c.json({ error: 'no such PR row' }, 404);
    try {
      return c.json({ link, events: await timeline(link, String(feed?.github?.login ?? '')) }, 200, { 'Cache-Control': 'no-store' });
    } catch (e) {
      void reportFailure(db, { kind: 'request', ref: 'GET /__ab/pr-timeline', error: e });
      return c.json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 200) }, 502, { 'Cache-Control': 'no-store' });
    }
  });

  // Closed cards, asks and details the daily prune moved out of the live board, newest first. Read only.
  app.get('/__ab/archive', (c) => {
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit')) || 100));
    const item = c.req.query('item_key');
    const cards = (db.prepare('SELECT card_id, json, details_json, answered_at, archived_at FROM archive_cards ORDER BY archived_at DESC, card_id LIMIT ?').all(limit) as Json[]).map((r) => shown({ ...JSON.parse(r.json), archived_at: r.archived_at, details: r.details_json ? JSON.parse(r.details_json) : undefined }));
    const asks = (item
      ? db.prepare('SELECT json FROM archive_asks WHERE item_key = ? ORDER BY at LIMIT ?').all(item, limit)
      : db.prepare('SELECT json FROM archive_asks ORDER BY at DESC LIMIT ?').all(limit)) as Json[];
    return c.json({ cards, asks: asks.map((r) => JSON.parse(r.json)) }, 200, { 'Cache-Control': 'no-store' });
  });

  app.get('/__ab/config', (c) => c.json({ assistantName: o.assistantName ?? 'your assistant', timeZone: o.timeZone ?? 'America/New_York', webhookConfigured: Boolean(o.webhook) }));

  // Fetch tickets and PRs now (the timer does it every two minutes). Rate limited to one run per 15 seconds.
  let lastFeedRun = 0;
  app.post('/__ab/feed/refresh', async (c) => {
    if (Date.now() - lastFeedRun < 15_000) return c.json({ ok: true, skipped: true });
    lastFeedRun = Date.now();
    const f = await refreshFeed(db, o.feed);
    return c.json({ ok: true, github: f.github.ok, linear: f.linear.ok });
  });

  // Nudge a bot about a ticket (src/board-nudge.ts). Takes {ticket, bot?}: the bot Eric picked, else the one the server's own row waits on.
  app.post('/__ab/tickets/nudge', async (c) => {
    if (!jsonOnly(c.req.header('Content-Type'))) return c.json({ error: 'JSON only' }, 415);
    const raw = await body(c.req.raw, MAX_AB_BODY);
    let b: Json | null = null;
    try {
      b = raw === null ? null : JSON.parse(raw);
    } catch { /* bad JSON */ }
    if (!b || !isStr(b.ticket)) return c.json({ error: 'Send {ticket}' }, 400);
    const now = clock.now();
    const r = await nudgeTicket(db, boardFeed(db, o.planner, now), b.ticket, b.bot ?? undefined, now, { envFile: o.envFile, fetchImpl: o.fetchImpl });
    return c.json(r.body, r.status as 200);
  });

  // Nudge from a stuck Home In flight row (src/board-nudge.ts nudgeTask). Takes {id, text}: the row id and Eric's text, sent as written.
  app.post('/__ab/tasks/nudge', async (c) => {
    if (!jsonOnly(c.req.header('Content-Type'))) return c.json({ error: 'JSON only' }, 415);
    const raw = await body(c.req.raw, MAX_NUDGE_TEXT * 4 + 1024);
    let b: Json | null = null;
    try {
      b = raw === null ? null : JSON.parse(raw);
    } catch { /* bad JSON */ }
    if (!b || !isStr(b.id)) return c.json({ error: 'Send {id, text}' }, 400);
    const now = clock.now();
    const r = await nudgeTask(db, boardFeed(db, o.planner, now), b.id, b.text, now, { envFile: o.envFile, fetchImpl: o.fetchImpl });
    return c.json(r.body, r.status as 200);
  });

  // A ticket's ledger, oldest first (src/ticket-events.ts), loaded when its row is opened.
  app.get('/__ab/tickets/:id/events', (c) => c.json({ events: readTimeline(db, c.req.param('id')) }));

  // Clear a notification. Takes {id}, {ids: [...]} (at most MAX_CLEAR_IDS) or {all: true}. Never forwards to the wake webhook: this is only for the human's feed.
  const MAX_CLEAR_IDS = 500;
  const MAX_CLEAR_BODY = 16 * 1024; // 500 ids need more than the 1 KB the other ab routes allow
  app.post('/__ab/notifications/clear', async (c) => {
    const fail = (code: number) => c.json({ ok: false }, code as 200);
    if (!jsonOnly(c.req.header('Content-Type'))) return fail(415);
    const raw = await body(c.req.raw, MAX_CLEAR_BODY);
    if (raw === null) return fail(400);
    let b: Json;
    try {
      b = JSON.parse(raw);
    } catch {
      return fail(400);
    }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(400);
    const now = clock.now().toISOString();
    if (b.all === true) {
      clearNotices(db, 'all', now);
      return c.json({ ok: true }, 200);
    }
    // A list of ids clears exactly those. An id that is unknown or already cleared is fine and keeps its first cleared_at.
    if (b.ids !== undefined) {
      const ids = b.ids as unknown;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_CLEAR_IDS || !ids.every((x) => Number.isInteger(x) && x > 0)) return fail(400);
      clearNotices(db, ids as number[], now);
      return c.json({ ok: true }, 200);
    }
    if (!Number.isInteger(b.id) || b.id <= 0) return fail(400);
    clearNotices(db, b.id, now);
    return c.json({ ok: true }, 200);
  });


  // Human-attention telemetry from the browser (ui/src/attention.ts): card shown/opened, notifications on screen, active time. Ids only.
  const ATTENTION_KINDS = new Set(['card.displayed', 'card.opened', 'notice.displayed', 'attention.active']);
  app.post('/__ab/attention', async (c) => {
    const raw = await body(c.req.raw, 32 * 1024);
    let b: Json;
    try { b = JSON.parse(raw ?? ''); } catch { return c.json({ ok: false }, 400); }
    const evs = Array.isArray(b?.events) ? (b.events as Json[]).slice(0, 200) : [];
    let decisions: Json[] = [];
    try { decisions = (JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{}').decisions ?? []) as Json[]; } catch { /* ids only then */ }
    for (const e of evs) {
      if (!e || !ATTENTION_KINDS.has(String(e.kind))) continue;
      const id = typeof e.id === 'string' ? e.id.slice(0, 200) : null;
      const ids = Array.isArray(e.ids) ? (e.ids as unknown[]).filter((x) => Number.isInteger(x)).slice(0, 200) : null;
      const at = typeof e.at === 'string' && !Number.isNaN(Date.parse(e.at)) ? new Date(e.at).toISOString() : clock.now().toISOString();
      const ms = Number.isFinite(e.ms) ? Math.max(0, Math.min(Number(e.ms), 3_600_000)) : null;
      const d = id ? decisions.find((x) => x?.id === id) : undefined;
      const card = d ? { bot: raisedByOf(d) ?? null, created_at: typeof d.created_at === 'string' ? d.created_at : typeof d.raised_at === 'string' ? d.raised_at : undefined } : undefined;
      attentionEvent(String(e.kind), { bot: 'Eric', at, meta: { id, ids, section: typeof e.section === 'string' ? e.section.slice(0, 40) : null, card_bot: card?.bot ?? null }, metrics: { active_ms: ms, card_age_ms: card?.created_at ? Date.parse(at) - Date.parse(card.created_at) : null } });
    }
    return c.json({ ok: true }, 200);
  });

  // The activity log (src/activity.ts): what bots did that is not a card and not an answer to one of his questions.
  app.get('/__ab/activity', (c) => c.json({ activity: listActivity(db, { bot: c.req.query('bot') ?? undefined, pr: c.req.query('pr') ?? undefined, since: c.req.query('since') ?? undefined, limit: Math.min(Number(c.req.query('limit') ?? 200) || 200, 1000) }) }));

  // The Notes tab (src/page-notes.ts): Eric edits a note's body, uses the bot's version again, dismisses it or restores it. Takes {id} (and {body} for edit).
  // Writes the note table directly and never forwards to the wake webhook: a note is not a card and nobody waits on it.
  const NOTE_ACTIONS: Record<string, (id: string, b: Json, at: string) => boolean> = {
    edit: (id, b, at) => editNote(db, id, String(b.body), at) !== null,
    reset: (id) => useBotVersion(db, id) !== null,
    dismiss: (id, _b, at) => dismissNote(db, id, at, NOT_RELEVANT_REASON),
    restore: (id, _b, at) => restoreNote(db, id, at),
  };
  // A sub-card's flag (important or not) and collapse state: {id, key, flagged?, collapsed?}, or {id, keys: [...], collapsed} for
  // Expand all / Collapse all. Saved in ui_page_note_items only: the note's posted_at / edited_at stay, it is never a turn, and
  // like the routes below it never forwards to the wake webhook. 404 when the note does not exist. Registered before /:action.
  app.post('/__ab/notes/item', async (c) => {
    const fail = (code: number) => c.json({ ok: false }, code as 200);
    if (!jsonOnly(c.req.header('Content-Type'))) return fail(415);
    let b: Json;
    try {
      b = JSON.parse(await c.req.raw.text());
    } catch {
      return fail(400);
    }
    if (!b || typeof b !== 'object' || Array.isArray(b) || noteItemsError(b)) return fail(400);
    const keys: string[] = b.keys ?? [b.key];
    return setNoteItems(db, b.id, keys, { flagged: b.flagged, collapsed: b.collapsed }, clock.now().toISOString()) ? c.json({ ok: true }, 200) : fail(404);
  });
  app.post('/__ab/notes/:action', async (c) => {
    const fail = (code: number) => c.json({ ok: false }, code as 200);
    const act = NOTE_ACTIONS[c.req.param('action')];
    if (!act) return fail(404);
    if (!jsonOnly(c.req.header('Content-Type'))) return fail(415);
    let b: Json;
    try {
      b = JSON.parse(await c.req.raw.text());
    } catch {
      return fail(400);
    }
    if (!b || typeof b !== 'object' || Array.isArray(b) || !isId(b.id)) return fail(400);
    if (c.req.param('action') === 'edit' && (!isStr(b.body) || !b.body.trim())) return fail(400);
    return act(b.id, b, clock.now().toISOString()) ? c.json({ ok: true }, 200) : fail(404);
  });

  // Is the card this write is about closed (answered, archived, cleared, superseded or gone from the task list)? Such a write is
  // never applied to the card: it reaches the owner as a note (handleWrite). A card the board has never heard of is not closed:
  // the write goes through as it always did.
  // `message`: a message (a reply box note, or his answer to a question the bot asked on the card's thread) never stores an
  // answer, so a card that is only answered still takes it as conversation; replaced, cleared and archived cards stay closed
  // (Dec 9 2026: his "OK, send to Engineer" to Planner's follow-up on planner-rows-6296-plan-qa1 became a closed-card note,
  // lost its link to the question, and the card sat on his list as open).
  const closedCard = (id: string, clientId: string | null, finding: number | null = null, message = false): boolean => {
    const d = ((doc(db, 'board')?.decisions ?? []) as Json[]).find((x) => x?.id === id);
    if (message && d) return Boolean(d.superseded_by);
    // Answered by someone else through this route, whose answer the board document may not show yet. A claim made on an
    // earlier copy of the card (before a re-raise) is history, not an answer to this one (claimClosesCard).
    const claims = db.prepare('SELECT created_at, finding FROM client_writes WHERE decision_id = ? AND final = 1 AND client_id != ?').all(id, clientId ?? '') as { created_at: string; finding: number | null }[];
    // A claim on one finding of a per-finding review card closes only that finding (and card-wide writes), not its siblings.
    if (claims.some((r) => (finding === null || r.finding === null || r.finding === finding) && claimClosesCard(r.created_at, d))) return true;
    if (d) return Boolean(d.superseded_by || d.answer);
    if (derivedTarget(db, id)) return !derivedDecisions(db).some((x) => x.id === id);
    return Boolean(db.prepare('SELECT 1 FROM archive_cards WHERE card_id = ?').get(id));
  };
  // A closed card's title and owner bot: from the board document, else the archive, else the task behind a derived card.
  const closedCardInfo = (id: string): { title: string; bot: BoardBot | null } => {
    const board = doc(db, 'board');
    const arch = db.prepare('SELECT json FROM archive_cards WHERE card_id = ?').get(id) as { json: string } | undefined;
    const d = ((board?.decisions ?? []) as Json[]).find((x) => x?.id === id) ?? (arch ? JSON.parse(arch.json) : null);
    const task = derivedTarget(db, id);
    return { title: String(d?.title ?? (task ? getTask(db, task.task)?.title : null) ?? id), bot: d ? raisedByOf(d, board?.details) ?? null : null };
  };
  const cardOf = (p: Json): string | null => {
    if (p.event === 'review.answer') return isId(p.card_id) ? p.card_id : null;
    if (p.event === 'item.message') return p.item_section === 'decision' && isId(p.item_id) ? p.item_id : null;
    return p.event === 'decision.answered' || p.event === 'decision.not_relevant' ? (isId(p.decision_id) ? p.decision_id : null) : null;
  };
  const isFinalWrite = (p: Json) => storesAnswer(p) || p.event === 'decision.not_relevant' || (p.event === 'review.answer' && (p.action === 'post' || p.action === 'skip'));
  // The browser's outbox sends its id in X-Client-Id; a client_id field in the payload works too.
  const clientIdOf = (p: Json, header?: string): string | null => {
    const id = header || p.client_id;
    return isId(id) && id.length <= 100 ? id : null;
  };
  const inFlight = new Map<string, Promise<Response>>();

  // Forwards a board payload to the wake webhook with the server-side URL and auth. Replies only {status}.
  // A write with a client_id (the browser's outbox) is applied once: the same id again gets the first reply back. A write for a
  // closed card is not applied to it (it stays closed, no answer stored): it goes to the card's owner as a note and gets 200.
  app.post('/__ab/webhook', async (c) => {
    const reply = (code: number, status: number | null) => c.json({ status }, code as 200);
    if (!jsonOnly(c.req.header('Content-Type'))) return reply(415, null);
    const raw = await body(c.req.raw, MAX_BODY);
    if (raw === null) return reply(400, null);
    let p: Json;
    try {
      p = JSON.parse(raw);
      if (!p || typeof p !== 'object' || !WEBHOOK_EVENTS.has(String(p.event ?? ''))) return reply(400, null);
    } catch {
      return reply(400, null);
    }
    const cid = clientIdOf(p, c.req.header('X-Client-Id'));
    if (!cid) return handleWrite(c, p, raw, null);
    const seen = db.prepare('SELECT code, reply FROM client_writes WHERE client_id = ?').get(cid) as { code: number | null; reply: string | null } | undefined;
    if (seen?.code != null) return c.json(JSON.parse(seen.reply ?? 'null'), seen.code as 200);
    const running = inFlight.get(cid);
    if (running) return (await running).clone();
    const job = handleWrite(c, p, raw, cid, Boolean(seen));
    inFlight.set(cid, job);
    try {
      return (await job).clone();
    } finally {
      inFlight.delete(cid);
    }
  });

  async function handleWrite(c: any, p: Json, raw: string, cid: string | null, retry = false): Promise<Response> {
    const finish = (code: number, json: Json) => {
      // 5xx means nothing reached the receiver: leave the write open so a retry forwards again (the local part is not redone).
      if (cid && code < 500) db.prepare('UPDATE client_writes SET code = ?, reply = ? WHERE client_id = ?').run(code, JSON.stringify(json), cid);
      return c.json(json, code as 200);
    };
    const reply = (code: number, status: number | null) => finish(code, { status });
    const msgOf = (x: Json) => (x.event === 'item.message' && isId(x.message_id) ? x.message_id : null);
    let msgId = msgOf(p);
    if (msgId && db.prepare('SELECT 1 FROM ui_delivered WHERE message_id = ?').get(msgId)) return reply(200, 200);

    const card = cardOf(p);
    // A retry keeps what the first try decided: the card is closed by then if that try answered it.
    const finding = p.event === 'review.answer' && Number.isInteger(p.finding) ? (p.finding as number) : null;
    const closed = cid !== null && card !== null && (retry ? Boolean(db.prepare('SELECT 1 FROM client_writes WHERE client_id = ? AND closed = 1').get(cid)) : closedCard(card, cid, finding, p.event === 'item.message'));
    if (cid && !retry) {
      // The claim is written before anything awaits, so two clients racing for one card cannot both get through.
      db.prepare('INSERT INTO client_writes (client_id, decision_id, event, final, closed, finding, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(cid, card ?? (isStr(p.decision_id) ? p.decision_id : null), String(p.event), !closed && isFinalWrite(p) ? 1 : 0, closed ? 1 : 0, finding, clock.now().toISOString());
    }
    const logClosedNote = (http: number | null, via: 'direct' | null, ok: boolean) => db.prepare('INSERT INTO ui_delivery_log (json) VALUES (?)').run(JSON.stringify({
      ...deliveryLogEntry({ event: 'item.message', message_id: msgId, item_id: card, item_section: 'decision', http, via, attempt: retry ? 2 : 1, status: ok ? 'delivered' : 'failed', at: clock.now().toISOString() }), outcome: CLOSED_CARD_NOTE,
    }));
    // Eric's answer on a closed card is not lost and does not touch the card: it becomes a note on it for the owner bot.
    if (closed && card !== null) {
      const info = closedCardInfo(card);
      const when = isStr(p.answered_at) ? p.answered_at : isStr(p.sent_at) ? p.sent_at : clock.now().toISOString();
      p = { event: 'item.message', message_id: `closed:${cid}`, item_id: card, item_section: 'decision', item_title: info.title, text: closedCardNote({ id: card, title: info.title }, payloadText(p) || `(no text, ${p.event}${p.action ? ` ${p.action}` : ''})`), sent_at: when, to_bot: isBoardBot(p.to_bot) ? p.to_bot : info.bot ?? undefined };
      raw = JSON.stringify(p);
      msgId = msgOf(p);
      if (db.prepare('SELECT 1 FROM ui_delivered WHERE message_id = ?').get(msgId)) return reply(200, 200);
    }

    if (!retry && p.event !== 'decision.clarify') ericEvent(db, p, payloadText(p), isStr(p.answered_at) ? p.answered_at : isStr(p.sent_at) ? p.sent_at : clock.now().toISOString(), `ask:${askIdOf(p) ?? msgId ?? randomUUID()}`);
    // A closed task card has no bot webhook: the note on its task wakes the owner, as a normal answer does.
    if (closed && card !== null) {
      const task = derivedTarget(db, card);
      if (task) {
        if (!retry) addNote(db, { task: task.task, author: 'human', kind: 'info', body: p.text }, clock);
        webhookDelivery({ kind: 'forward.item.message', event: p.event, recipient: null, via: null, http: null, ok: null, startedAt: Date.now(), outcome: CLOSED_CARD_NOTE, refs: [`decision:${card}`], meta: { actor: 'human', decision_id: card, local: true } });
        logClosedNote(null, null, true);
        return reply(200, 200);
      }
    }
    // Task questions and cards are answered on the board itself: the answer becomes a note that wakes the owner.
    const target = derivedTarget(db, p.decision_id);
    let local = false;
    if (target && (p.event === 'decision.answered' || p.event === 'decision.clarify' || p.event === 'decision.not_relevant')) {
      if (!retry) {
        const text = payloadText(p);
        if (text.trim()) addNote(db, { task: target.task, author: 'human', kind: p.event === 'decision.answered' ? 'answer' : 'info', body: text }, clock);
        // A revise note never gives the card an answer (src/card-lifecycle.ts); everything else he answers does.
        const final = storesAnswer(p);
        if (final) markDerived(db, p.decision_id, 'answered_at', clock.now().toISOString());
        if (target.card && p.event !== 'decision.clarify' && (p.event !== 'decision.answered' || final)) db.prepare('UPDATE cards SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').run(clock.now().toISOString(), target.card);
      }
      local = true;
    }

    // The board keeps what he said the moment it arrives, whether or not the wake webhook is up: an answer sitting only in
    // the browser would show as open again in another browser, after a refresh, or after a bot re-raises the card.
    // For a card answer this also stores the answer on the card (ab ask). Same id twice is a no-op.
    // Send on a Slack draft is posted before anything is recorded: a failed post leaves the card open, shows the error on it, and
    // tells the bot nothing. The write is refused (422) so the browser does not count it as delivered; he taps Send again.
    for (const sender of senders) {
      const target = sender.target(p);
      if (!target) continue;
      // His tap is the approval of exactly this text (src/message-approval.ts); posting paths refuse any other text.
      approveMessage(db, { cardId: target.cardId, destination: sender.name, text: target.text, askId: isStr(p.id) ? p.id : null, at: clock.now().toISOString() });
      const sent: Sent = await sender.post(target.cardId, target.text);
      const log = (outcome: string) => webhookDelivery({ kind: `${sender.name}.send`, event: p.event, recipient: null, via: null, http: null, ok: sent.ok === true, startedAt: Date.now(), outcome, refs: [p.decision_id ?? target.cardId], meta: { actor: 'human', decision_id: target.cardId, local } });
      if (sent.ok === null) return reply(200, 200); // another tap for this card is posting
      if (!sent.ok) {
        if (cid) db.prepare('UPDATE client_writes SET final = 0 WHERE client_id = ?').run(cid);
        log(`${sender.name}_send_failed`);
        return finish(422, { status: null, error: `${sender.name}_send_failed`, message: sent.error });
      }
      await recordAsk(raw);
      log(sent.duplicate ? `${sender.name}_send_duplicate` : `${sender.name}_send`);
      if (!sent.duplicate && sender.notice) await forward(sender.notice(sent, p), { local });
      return reply(200, 200);
    }

    // Don't post on a GitHub comment card is saved on the card and wakes nobody.
    if (senders.some((s) => s.declinesQuietly?.(p))) {
      await recordAsk(raw);
      webhookDelivery({ kind: 'github.send', event: p.event, recipient: null, via: null, http: null, ok: null, startedAt: Date.now(), outcome: 'github_declined', refs: [p.decision_id], meta: { actor: 'human', decision_id: p.decision_id, local } });
      return reply(200, 200);
    }

    await recordAsk(raw);

    // His last answer on a PR's QA comments may be this Don't post: the ones he marked Post are posted now, each as its own comment.
    if (p?.action === 'skip') autoPost.release(p);
    // Don't post is saved on the row and wakes nobody; a note sent with it is forwarded below.
    if (handleDecline(db, p).engaged) {
      webhookDelivery({ kind: 'forward.review.answer', event: p.event, recipient: null, via: null, http: null, ok: null, startedAt: Date.now(), outcome: 'declined', refs: [p.link], meta: { actor: 'human', decision_id: isStr(p.decision_id) ? p.decision_id : null, local } });
      return reply(200, 200);
    }
    if (autoPost.handle(p).engaged) {
      webhookDelivery({ kind: 'forward.review.answer', event: p.event, recipient: null, via: null, http: null, ok: null, startedAt: Date.now(), outcome: 'auto_post', refs: [p.link], meta: { actor: 'human', decision_id: isStr(p.decision_id) ? p.decision_id : null, local } });
      return reply(200, 200);
    }
    const r = await forward(p, { msgId, local, outcome: closed ? CLOSED_CARD_NOTE : undefined });
    if (closed) logClosedNote(r.status, r.hook ? 'direct' : null, r.status !== null && r.status < 300);
    if (!r.hook) return local ? reply(200, 200) : reply(503, null);
    if (local && (r.status === null || r.status >= 400)) return reply(200, 200); // the board already took it; the assistant copy failed
    return r.status === null ? reply(502, null) : reply(200, r.status);
  }

  app.post('/__ab/ask', async (c) => {
    if (!jsonOnly(c.req.header('Content-Type'))) return c.body(null, 415);
    const raw = await body(c.req.raw, MAX_BODY);
    if (raw === null) return c.body(null, 400);
    try {
      JSON.parse(raw);
    } catch {
      return c.body(null, 400);
    }
    const a = JSON.parse(raw);
    if (isStr(a?.id) && isStr(a.at) && isStr(a.text)) ericEvent(db, a, a.text, a.at, `ask:${a.id}`);
    return c.body(null, (await replayAsk(raw)) ? 204 : 400);
  });

  app.post('/__ab/delivery-log', async (c) => {
    if (!jsonOnly(c.req.header('Content-Type'))) return c.body(null, 415);
    const raw = await body(c.req.raw, MAX_LOG_BODY);
    if (raw === null) return c.body(null, 400);
    let entry: Json | null;
    try {
      entry = deliveryLogEntry(JSON.parse(raw));
    } catch {
      return c.body(null, 400);
    }
    if (!entry) return c.body(null, 400);
    db.prepare('INSERT INTO ui_delivery_log (json) VALUES (?)').run(JSON.stringify(entry));
    return c.body(null, 204);
  });

  async function abRoute(c: any, parse: (b: Json) => { args: string[]; ok: Json } | null, exits: Record<number, number>, derived: (id: string, b: Json) => Json | null) {
    const fail = (code: number) => c.json({ ok: false }, code as 200);
    if (!jsonOnly(c.req.header('Content-Type'))) return fail(415);
    const raw = await body(c.req.raw, MAX_AB_BODY);
    if (raw === null) return fail(400);
    let b: Json;
    try {
      b = JSON.parse(raw);
    } catch {
      return fail(400);
    }
    if (!b || typeof b !== 'object' || Array.isArray(b) || !isId(b.id)) return fail(400);
    const cmd = parse(b);
    if (!cmd) return fail(400);
    if (derivedTarget(db, b.id)) {
      const ok = derived(b.id, b);
      return ok ? c.json(ok, 200) : fail(400);
    }
    const r = await runAb(cmd.args);
    if (r.code === 0) return c.json(cmd.ok, 200);
    const code = (r.code !== null && exits[r.code]) || 502;
    if (code >= 500) void reportFailure(db, { kind: 'request', ref: `ab ${cmd.args[0]} ${b.id}`, error: `ab exited ${r.code}` });
    return fail(code);
  }

  app.post('/__ab/priority', (c) => abRoute(c,
    (b) => (isStr(b.priority) && PRIORITY_LEVELS.has(b.priority) ? { args: ['priority', b.id, b.priority], ok: { ok: true, priority: b.priority } } : null),
    AB_EXIT_STATUS,
    (id, b) => (markDerived(db, id, 'priority', b.priority), { ok: true, priority: b.priority }),
  ));

  app.post('/__ab/clear', (c) => abRoute(c,
    (b) => ({ args: ['clear', b.id, '--reason', NOT_RELEVANT_REASON], ok: { ok: true } }),
    CLEAR_EXIT_STATUS,
    (id) => {
      markDerived(db, id, 'cleared_at', clock.now().toISOString());
      const t = derivedTarget(db, id);
      if (t?.card) db.prepare('UPDATE cards SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').run(clock.now().toISOString(), t.card);
      return { ok: true };
    },
  ));

  // Images and videos attached to cards and bot replies (ab raise --video / ab reply --image / --svg / --video).
  app.get('/replies/:name', (c) => {
    const name = c.req.param('name');
    if (!repliesDir || !/^[\w.-]+$/.test(name)) return c.notFound();
    const file = normalize(join(repliesDir, name));
    if (!file.startsWith(normalize(repliesDir) + sep) || !existsSync(file)) return c.notFound();
    const type = REPLY_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const size = statSync(file).size;
    const headers: Record<string, string> = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" };
    const range = parseByteRange(c.req.header('Range'), size);
    if (range === 'unsatisfiable') {
      return c.body(null, 416, { ...headers, 'Content-Range': `bytes */${size}` });
    }
    if (range === 'all') {
      return c.body(replyFileBody(file, 0, Math.max(0, size - 1)), 200, { ...headers, 'Content-Length': String(size) });
    }
    const len = range.end - range.start + 1;
    return c.body(replyFileBody(file, range.start, range.end), 206, {
      ...headers,
      'Content-Length': String(len),
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
    });
  });

  // The built UI (npm run build). index.html gets the display settings injected; never the webhook URL or auth.
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
  const indexHtml = () => {
    const file = join(distDir, 'index.html');
    if (!existsSync(file)) return null;
    const cfg = JSON.stringify({ assistantName: o.assistantName ?? 'your assistant', timeZone: o.timeZone ?? 'America/New_York', webhookConfigured: Boolean(o.webhook) }).replace(/</g, '\\u003c');
    return readFileSync(file, 'utf8').replace('</head>', `<script>window.__AB_CONFIG__=${cfg}</script></head>`);
  };
  app.get('/', (c) => {
    const html = indexHtml();
    return html ? c.html(html, 200, { 'Cache-Control': 'no-cache' }) : c.text('UI not built. Run: npm run build', 503);
  });
  app.get('/*', (c, next) => {
    const rel = decodeURIComponent(new URL(c.req.url).pathname);
    if (rel.startsWith('/api/') || rel.startsWith('/__ab/') || rel.startsWith('/webhooks/')) return next();
    const file = normalize(join(distDir, rel));
    if (!file.startsWith(normalize(distDir) + sep) || !existsSync(file)) return next();
    const immutable = rel.startsWith('/assets/');
    return c.body(readFileSync(file), 200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
  });
  return { autoPost, githubSend, slackSend };
}
