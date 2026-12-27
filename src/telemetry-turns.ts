// Bot turns, derived from ab calls (docs/telemetry.md "Bot turns"). Bots do not announce turns, but every ab call a bot makes
// carries CURSOR_REQUEST_ID (one per turn) and CURSOR_CONVERSATION_ID, so (bot, invocation_id) is a turn. The first ab call
// of a turn records a snapshot hash of the board state that bot cares about; each later call moves the end snapshot, so
// start != end says whether anything changed during the turn and start vs the bot's previous turn's end says whether it
// changed while the bot was away (the cost of paying to wait). Hashes only: no card text. Purely observational: every step
// is wrapped, a failed read or write is dropped, and nothing here prints or changes a result.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { emit, fromEnv, hashOf, normalizeBot, withTelemetryDb, type CliHooks } from './telemetry.ts';
import { invocationConfig, type InvocationConfig } from './provenance.ts';
import { wakesBegin } from './telemetry-flow.ts';

type Json = Record<string, any>;
export type Snapshot = { cards: string; heads: string; ci: string; all: string };

const PREFIXES: Record<string, string[]> = { Planner: ['planner-'], QA: ['qa-'], Engineer: ['engineer-'], 'dr eggbot': ['eggbot-', 'dr-eggbot-'], 'Grok Bot': ['grok-', 'grok-bot-', 'grokbot-'] };
const h = (lines: string[]) => hashOf(lines.sort().join('\n')).slice(0, 16);
const isBotCard = (d: Json, bot: string) => d.raised_by === bot || (!d.raised_by && (PREFIXES[bot] ?? []).some((p) => String(d.id ?? '').startsWith(p)));
const parse = (s: unknown): Json => { try { return JSON.parse(String(s)); } catch { return {}; } };

/**
 * The state `bot` cares about, as three dimension hashes plus one overall: its cards (id, updated_at, answered, superseded,
 * number of asks), the PR head SHAs the board knows (board heads and stamps, review_push_seen) and the CI state of My PRs
 * (the feed's ci, else the board's glance; plus the failed-check rows pr-watch has seen). Reads only; null when the board is unreadable.
 */
export function boardSnapshot(boardDb: string, bot: string): Snapshot | null {
  let db: DatabaseSync | null = null;
  try {
    if (!existsSync(boardDb)) return null;
    db = new DatabaseSync(boardDb, { readOnly: true, timeout: 250 });
    const get = (sql: string, ...a: string[]) => db!.prepare(sql).get(...a) as Json | undefined;
    const all = (sql: string) => { try { return db!.prepare(sql).all() as Json[]; } catch { return []; } };
    const board = parse(get("SELECT json FROM ui_doc WHERE key = 'board'")?.json);
    const asks = new Map<string, number>();
    for (const a of Array.isArray(board.asks) ? board.asks : []) asks.set(String(a.item_key), (asks.get(String(a.item_key)) ?? 0) + 1);
    const cards = (Array.isArray(board.decisions) ? board.decisions : []).filter((d: Json) => isBotCard(d, bot))
      .map((d: Json) => `${d.id}|${d.updated_at ?? ''}|${d.answer ? 1 : 0}|${d.superseded_by ? 1 : 0}|${asks.get(`decision:${d.id}`) ?? 0}`);
    const heads = [
      ...Object.entries(board.heads ?? {}).map(([k, v]) => `head:${k}=${v}`),
      ...Object.entries(board.stamps ?? {}).map(([k, v]) => `stamp:${k}=${v}`),
      ...all('SELECT repo, pr, last_sha FROM review_push_seen').map((r) => `push:${r.repo}#${r.pr}=${r.last_sha}`),
    ];
    const feed = parse(get("SELECT json FROM ui_feed WHERE key = 'feed'")?.json);
    const mine: Json[] = Array.isArray(feed.mine) ? feed.mine : Array.isArray(board.glance?.mine) ? board.glance.mine : [];
    const failed = all("SELECT count(*) AS n, max(first_seen) AS last FROM pr_watch_seen WHERE kind = 'failed_check'")[0];
    const ci = [...mine.map((p) => `${p.repo}#${p.number}=${p.ci ?? ''}`), `failed:${failed?.n ?? 0}:${failed?.last ?? ''}`];
    const snap = { cards: h(cards), heads: h(heads), ci: h(ci) };
    return { ...snap, all: hashOf(`${snap.cards}|${snap.heads}|${snap.ci}`).slice(0, 16) };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Write one ab call into its turn: a new (bot, invocation_id) inserts the row (start = the snapshot taken when the call began), a later call moves the end. */
export function recordTurn(db: DatabaseSync, t: { bot: string; session: string | null; invocation: string; at: string; start: Snapshot; end: Snapshot }): { isNew: boolean; prevStartedAt: string | null } {
  let out: { isNew: boolean; prevStartedAt: string | null } = { isNew: false, prevStartedAt: null };
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM bot_turns WHERE bot = ? AND invocation_id = ?').get(t.bot, t.invocation) as Json | undefined;
    const diff = (a: string, b: string) => (a === b ? 0 : 1);
    if (row) {
      const s = { cards: row.start_cards_hash, heads: row.start_heads_hash, ci: row.start_ci_hash, all: row.start_hash };
      db.prepare(`UPDATE bot_turns SET last_seen_at = ?, calls = calls + 1, end_hash = ?, end_cards_hash = ?, end_heads_hash = ?, end_ci_hash = ?,
        changed_in_turn = ?, cards_changed = ?, heads_changed = ?, ci_changed = ? WHERE id = ?`)
        .run(t.at, t.end.all, t.end.cards, t.end.heads, t.end.ci, diff(s.all, t.end.all), diff(s.cards, t.end.cards), diff(s.heads, t.end.heads), diff(s.ci, t.end.ci), row.id);
    } else {
      const prev = db.prepare('SELECT id, started_at, end_hash, end_cards_hash, end_heads_hash, end_ci_hash FROM bot_turns WHERE bot = ? ORDER BY id DESC LIMIT 1').get(t.bot) as Json | undefined;
      out = { isNew: true, prevStartedAt: prev?.started_at ?? null };
      const s = t.start, e = t.end;
      db.prepare(`INSERT INTO bot_turns (bot, session_id, invocation_id, started_at, last_seen_at, calls, start_hash, end_hash,
        start_cards_hash, start_heads_hash, start_ci_hash, end_cards_hash, end_heads_hash, end_ci_hash,
        changed_in_turn, cards_changed, heads_changed, ci_changed, prev_turn_id, changed_since_prev_turn, cards_changed_prev, heads_changed_prev, ci_changed_prev)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(t.bot, t.session, t.invocation, t.at, t.at, s.all, e.all, s.cards, s.heads, s.ci, e.cards, e.heads, e.ci,
          diff(s.all, e.all), diff(s.cards, e.cards), diff(s.heads, e.heads), diff(s.ci, e.ci),
          prev?.id ?? null, prev ? diff(s.all, prev.end_hash) : null, prev ? diff(s.cards, prev.end_cards_hash) : null, prev ? diff(s.heads, prev.end_heads_hash) : null, prev ? diff(s.ci, prev.end_ci_hash) : null);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return out;
}

/** Wakes delivered to `bot` after `since` and up to `until` (board wake_outbox, read-only): the wakes a new turn may answer. */
export function wakesBefore(boardDb: string, bot: string, since: string | null, until: string): { id: number; task: string; kind: string | null; completed_at?: string | null }[] {
  let db: DatabaseSync | null = null;
  try {
    if (!existsSync(boardDb)) return [];
    db = new DatabaseSync(boardDb, { readOnly: true, timeout: 250 });
    const from = since ?? new Date(Date.parse(until) - 24 * 3_600_000).toISOString();
    return db.prepare("SELECT id, task, kind, completed_at FROM wake_outbox WHERE lower(bot) = lower(?) AND state = 'completed' AND completed_at > ? AND completed_at <= ? ORDER BY id DESC LIMIT 20")
      .all(bot, from, until) as { id: number; task: string; kind: string | null; completed_at: string | null }[];
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * One event when a bot turn starts (its first ab call): the wakes delivered since its previous turn started (correlated by bot and time: the runtime
 * gives a turn no wake id, so this link cannot be exact), and the content hashes of the instructions and skills it ran with (exact).
 */
export function turnStartedEvent(f: { bot: string; session: string | null; invocation: string; at: string; wakes: { id: number; task: string; kind: string | null }[]; config: InvocationConfig | null }): void {
  try {
    emit({
      source: 'ab_cli', kind: 'turn.started', outcome: f.wakes.length ? 'woken' : 'unprompted',
      event_uid: `turn:${f.bot}:${f.invocation}`, occurred_at: f.at, bot: f.bot, session_id: f.session, invocation_id: f.invocation,
      trigger: f.wakes[0]?.task ?? null, attribution: f.wakes.length ? 'correlated' : 'exact',
      metrics: { wakes: f.wakes.length, skill_files: f.config?.skill_files ?? null },
      meta: {
        wake_outbox_ids: f.wakes.map((w) => w.id), wake_tasks: f.wakes.map((w) => w.task),
        instructions_sha: f.config?.instructions_sha ?? null, skill_tree_sha: f.config?.skill_tree_sha ?? null, lesson_tree_sha: f.config?.lesson_tree_sha ?? null,
        config_snapshots: f.config?.snapshots ?? null,
      },
    });
  } catch { /* observational only */ }
}

/**
 * Hooks for instrumentCli: snapshot when the bot is known (once), record the turn at exit. Needs CURSOR_REQUEST_ID; nothing otherwise.
 * @no-example reads the board DB at `boardDb` and writes bot_turns telemetry at exit
 */
export function turnHooks(boardDb: string, env: Record<string, string | undefined> = process.env): CliHooks {
  let bot: string | null = null;
  let start: Snapshot | null = null;
  return {
    botKnown(name) {
      if (start) return;
      const b = normalizeBot(name);
      const ids = fromEnv(env);
      if (!b || !ids.invocation_id) return;
      bot = b;
      start = boardSnapshot(boardDb, b);
    },
    exit() {
      if (!bot || !start) return;
      const ids = fromEnv(env);
      const end = boardSnapshot(boardDb, bot) ?? start;
      const at = new Date().toISOString();
      const r = withTelemetryDb((db) => recordTurn(db, { bot: bot!, session: ids.session_id ?? null, invocation: ids.invocation_id!, at, start: start!, end }));
      if (!r?.isNew) return;
      let config: InvocationConfig | null = null;
      // Text copies go to the live snapshot dir only outside a test runner (a test names its own AB_CONFIG_SNAPSHOT_DIR).
      const snapshotDir = env.AB_CONFIG_SNAPSHOT_DIR?.trim() || (env.NODE_TEST_CONTEXT || env.VITEST ? null : undefined);
      try { config = invocationConfig(bot, { snapshotDir }); } catch { /* hashes unavailable this turn */ }
      const wakes = wakesBefore(boardDb, bot, r.prevStartedAt, at);
      turnStartedEvent({ bot, session: ids.session_id ?? null, invocation: ids.invocation_id!, at, wakes: wakes.map(({ completed_at: _c, ...w }) => w), config });
      wakesBegin({ bot, invocation: ids.invocation_id!, at, wakes });
    },
  };
}
