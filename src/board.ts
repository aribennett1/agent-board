import type { DatabaseSync } from 'node:sqlite';
import { AUTHORS, BOTS, type Bot } from './db.ts';
import { taskEvent, wakeEvent } from './telemetry-board.ts';
import { wakeRowEvents } from './ticket-events.ts';

export const OWNERS = {
  planning: 'planner',
  plan_review: 'qa',
  building: 'engineer',
  qa_review: 'qa',
  waiting_human: null, // The human's turn: never wakes a bot
  merged: null,
  done: null,
} as const satisfies Record<string, Bot | null>;
export type State = keyof typeof OWNERS;

// Review ping-pong states → the side QA trades rounds with (hop limit).
const PAIR: Partial<Record<State, Bot>> = { planning: 'planner', plan_review: 'planner', building: 'engineer', qa_review: 'engineer' };

export const BATCH_MS = 30_000;
export const CHECKIN_MS = 2 * 60_000;
export const STUCK_MS = 20 * 60_000;
export const HOP_ROUNDS = 2;
/** An open liveness wake older than this is closed without a re-wake, so it cannot absorb a later wake for the same task. */
export const STALE_OPEN_WAKE_MS = 24 * 3_600_000;

export type Clock = { now: () => Date };
export type Wake = { id: number; task_id: string; bot: Bot; reason: string; cycle: number; rewake_of: number | null };
export type Sender = (wake: Wake) => boolean;
type Run = Clock & { send: Sender };

/**
 * Shadow mode: this build never calls a bot, it only logs who it would wake. Prints one "wake <bot> on <task> (<reason>)" line to stdout
 * and reports the send as delivered (true).
 *
 * @no-example prints to stdout
 */
export const printSender: Sender = (w) => {
  console.log(`wake ${w.bot} on ${w.task_id} (${w.reason})${w.rewake_of ? ` re-wake of #${w.rewake_of}` : ''}`);
  return true;
};

type Task = { id: string; title: string; ticket: string | null; pr: number | null; state: State; cycle: number };
type Event = { id: number; task_id: string; source: string; type: string; payload: string };
type WakeRow = Wake & { checkin_at: string | null; done_at: string | null };
type Outcome = 'real_work' | 'pass_through' | 'nothing';

const OUTCOME: Record<string, Outcome | undefined> = {
  work: 'real_work', review_pass: 'real_work', review_changes: 'real_work', answer: 'real_work', question: 'real_work',
  pass_through: 'pass_through', info: 'pass_through',
};

const iso = (c: Clock) => c.now().toISOString();
const ago = (c: Clock, ms: number) => new Date(c.now().getTime() - ms).toISOString();
const sourceOf = (author: string) => (author === 'human' || author === 'script' ? author : 'bot');

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function getTask(db: DatabaseSync, id: string): Task | undefined {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Task | undefined;
}

function mustTask(db: DatabaseSync, id: string): Task {
  const t = getTask(db, id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
}

function mustState(s: string): asserts s is State {
  if (!Object.hasOwn(OWNERS, s)) throw new Error(`unknown state ${s}`);
}

/**
 * Creates a task row (state defaults to planning) and emits task.create telemetry. Throws on an unknown state or an existing id.
 *
 * @no-example writes the tasks table and telemetry
 */
export function addTask(db: DatabaseSync, t: { id: string; title: string; ticket?: string; pr?: number; state?: string }, c: Clock): void {
  const state = t.state ?? 'planning';
  mustState(state);
  const now = iso(c);
  db.prepare('INSERT INTO tasks (id, title, ticket, pr, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(t.id, t.title, t.ticket ?? null, t.pr ?? null, state, now, now);
  taskEvent('task.create', { task: { ticket: t.ticket, pr: t.pr, cycle: 1 }, taskId: t.id, to: state, at: now, uid: `task:${t.id}:create` });
}

/** Intake for every event; returns false when the dedup_key was already seen. */
export function ingest(
  db: DatabaseSync,
  e: { task_id: string; source: string; type: string; dedup_key: string; payload?: Record<string, unknown> },
  c: Clock,
): boolean {
  return tx(db, () => {
    const task = mustTask(db, e.task_id);
    const payload: Record<string, unknown> = { ...e.payload, cycle: task.cycle };
    const r = db.prepare('INSERT OR IGNORE INTO events (task_id, source, type, dedup_key, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e.task_id, e.source, e.type, e.dedup_key, JSON.stringify(payload), iso(c));
    if (r.changes === 0) return false;
    // A normal push is a new diff: new cycle, fresh review rounds. Merge-only keeps the pass.
    if (e.source === 'github' && e.type === 'synchronize' && payload.merge_only !== true) {
      db.prepare('UPDATE tasks SET cycle = cycle + 1, updated_at = ? WHERE id = ?').run(iso(c), e.task_id);
    }
    return true;
  });
}

function closeWake(db: DatabaseSync, task: string, bot: string, outcome: Outcome, now: string): void {
  const open = db.prepare('SELECT * FROM wakes WHERE task_id = ? AND bot = ? AND done_at IS NULL ORDER BY id DESC LIMIT 1').get(task, bot);
  if (open) wakeEvent('wake.closed', open as Record<string, unknown>, { boardOutcome: outcome, at: now, reason: 'bot_work' });
  db.prepare(`UPDATE wakes SET done_at = ?, outcome = ? WHERE id =
    (SELECT id FROM wakes WHERE task_id = ? AND bot = ? AND done_at IS NULL ORDER BY id DESC LIMIT 1)`)
    .run(now, outcome, task, bot);
}

/**
 * Adds a note to a task in one transaction: stores it at the task's cycle, ingests a note:<kind> event, and closes the author's open wake
 * when the kind counts as work (work, review_pass, review_changes, answer, question) or pass-through (pass_through, info). Emits telemetry.
 * Returns the note id. Throws on an empty body or an unknown task.
 *
 * @no-example writes notes, events and wakes
 */
export function addNote(
  db: DatabaseSync,
  n: { task: string; author: string; kind: string; body: string; supersedes?: number },
  c: Clock,
): number {
  if (!n.body.trim()) throw new Error('empty note');
  return tx(db, () => {
    mustTask(db, n.task);
    const now = iso(c);
    const r = db.prepare(`INSERT INTO notes (task_id, author, kind, body, supersedes_id, cycle, created_at)
      VALUES (?, ?, ?, ?, ?, (SELECT cycle FROM tasks WHERE id = ?), ?)`)
      .run(n.task, n.author, n.kind, n.body, n.supersedes ?? null, n.task, now);
    const id = Number(r.lastInsertRowid);
    taskEvent(`task.note.${n.kind}`, { task: getTask(db, n.task), taskId: n.task, by: n.author, noteKind: n.kind, bodyBytes: Buffer.byteLength(n.body), at: now, uid: `note:${id}` });
    ingest(db, { task_id: n.task, source: sourceOf(n.author), type: `note:${n.kind}`, dedup_key: `note:${id}`, payload: { by: n.author, note_id: id } }, c);
    const outcome = OUTCOME[n.kind];
    if (outcome) closeWake(db, n.task, n.author, outcome, now);
    return id;
  });
}

/**
 * Moves a task to another state in one transaction (newCycle bumps its cycle), logs a state_changes row and a state:<to> event, and
 * closes the caller's open wake as real work. Emits telemetry. Throws on an unknown state or task, or when the task is already in it.
 *
 * @no-example writes tasks, state_changes, events and wakes
 */
export function setState(db: DatabaseSync, s: { task: string; by: string; to: string; newCycle?: boolean }, c: Clock): void {
  mustState(s.to);
  tx(db, () => {
    const t = mustTask(db, s.task);
    if (t.state === s.to) throw new Error(`${s.task} is already ${s.to}`);
    const now = iso(c);
    const cycle = t.cycle + (s.newCycle ? 1 : 0);
    db.prepare('UPDATE tasks SET state = ?, cycle = ?, updated_at = ? WHERE id = ?').run(s.to, cycle, now, s.task);
    const r = db.prepare('INSERT INTO state_changes (task_id, from_state, to_state, by, cycle, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s.task, t.state, s.to, s.by, cycle, now);
    taskEvent('task.transition', { task: t, taskId: s.task, by: s.by, from: t.state, to: s.to, at: now, uid: `state:${r.lastInsertRowid}` });
    ingest(db, { task_id: s.task, source: sourceOf(s.by), type: `state:${s.to}`, dedup_key: `state:${r.lastInsertRowid}`, payload: { by: s.by, from: t.state, to: s.to } }, c);
    closeWake(db, s.task, s.by, 'real_work', now);
  });
}

/**
 * First thing a bot runs on wake. Returns the wake it checked in to, if any. Adds a "started" note, stamps checkin_at on the bot's newest
 * open wake and emits wake.ack. Throws when bot is not one of BOTS.
 *
 * @no-example writes notes, events and wakes
 */
export function checkin(db: DatabaseSync, task: string, bot: string, c: Clock): number | null {
  if (!(BOTS as readonly string[]).includes(bot)) throw new Error(`not a bot: ${bot}`);
  return tx(db, () => {
    addNote(db, { task, author: bot, kind: 'started', body: 'checked in' }, c);
    const w = db.prepare('SELECT id FROM wakes WHERE task_id = ? AND bot = ? AND done_at IS NULL ORDER BY id DESC LIMIT 1').get(task, bot) as { id: number } | undefined;
    if (!w) return null;
    db.prepare('UPDATE wakes SET checkin_at = ? WHERE id = ?').run(iso(c), w.id);
    wakeEvent('wake.ack', db.prepare('SELECT * FROM wakes WHERE id = ?').get(w.id) as Record<string, unknown>, { outcome: 'ack', at: iso(c) });
    wakeRowEvents(db, w.id);
    return w.id;
  });
}

function raiseCard(db: DatabaseSync, task: string, kind: string, body: object, wakeId: number | null, now: string): void {
  db.prepare('INSERT INTO cards (task_id, kind, body, wake_id, created_at) VALUES (?, ?, ?, ?, ?)').run(task, kind, JSON.stringify(body), wakeId, now);
  console.log(`card ${kind} on ${task}: ${JSON.stringify(body)}`);
}

function isRealWork(db: DatabaseSync, e: Event): boolean {
  const p = JSON.parse(e.payload);
  if (e.type.startsWith('state:')) return OWNERS[p.to as State] != null;
  if (e.source === 'human') return e.type === 'note:answer';
  if (e.source === 'bot') return p.by === 'qa' && (e.type === 'note:review_pass' || e.type === 'note:review_changes');
  if (e.source !== 'github') return false; // linear status → drift only
  if (e.type === 'review_comment' || e.type === 'bugbot_comment') return true;
  if (e.type !== 'check_failed') return false; // e.g. synchronize only syncs status
  const before = db.prepare(`SELECT 1 FROM events WHERE task_id = ? AND source = 'github' AND type = 'check_failed' AND id < ?
    AND payload ->> '$.check' IS ? AND payload ->> '$.cycle' = ?`).get(e.task_id, e.id, p.check ?? null, p.cycle);
  // shortcut: the rerun itself (gh run rerun) is not wired in this build; wire it when leaving shadow mode
  if (!before) console.log(`rerun CI ${p.check ?? ''} on ${e.task_id} (script, no wake)`);
  return !!before;
}

/**
 * Closes open liveness wakes that have been sitting longer than STALE_OPEN_WAKE_MS, without sending a late re-wake.
 * planWake absorbs a new wake when an open send_ok wake exists for that task+bot; a days-old leftover would swallow every later wake.
 * `only` narrows it to one task with its own age limit (dev-merge: 2 h, src/dev-merge.ts report). Returns how many it closed.
 */
export function expireStaleOpenWakes(db: DatabaseSync, c: Clock, only?: { task: string; olderThanMs: number }): number {
  const cutoff = ago(c, only?.olderThanMs ?? STALE_OPEN_WAKE_MS);
  const rows = (only
    ? db.prepare(`SELECT id FROM wakes WHERE done_at IS NULL AND sent_at <= ? AND task_id = ?`).all(cutoff, only.task)
    : db.prepare(`SELECT id FROM wakes WHERE done_at IS NULL AND sent_at <= ?`).all(cutoff)) as { id: number }[];
  const now = iso(c);
  for (const r of rows) giveUp(db, r.id, now);
  return rows.length;
}

function planWake(db: DatabaseSync, taskId: string, c: Clock): Wake | null {
  expireStaleOpenWakes(db, c);
  const now = iso(c);
  const task = mustTask(db, taskId);
  const events = db.prepare('SELECT * FROM events WHERE task_id = ? AND processed_at IS NULL ORDER BY id').all(taskId) as Event[];
  db.prepare('UPDATE events SET processed_at = ? WHERE task_id = ? AND processed_at IS NULL').run(now, taskId);

  const real = events.filter((e) => isRealWork(db, e));
  const bot = OWNERS[task.state];
  if (!real.length || !bot) return null;
  const authors = new Set(events.map((e) => JSON.parse(e.payload).by));
  if (authors.size === 1 && authors.has(bot)) return null; // no self-wake
  if (db.prepare('SELECT 1 FROM wakes WHERE task_id = ? AND bot = ? AND done_at IS NULL AND send_ok = 1').get(taskId, bot)) return null; // absorbed

  const side = PAIR[task.state];
  // The human's own input overrides the cap; otherwise stop the ping-pong after HOP_ROUNDS.
  if (side && !events.some((e) => e.source === 'human')) {
    const r = db.prepare(`SELECT count(*) FILTER (WHERE kind = 'review_changes') AS changes, count(*) FILTER (WHERE kind = 'review_pass') AS passes
      FROM notes WHERE task_id = ? AND author = 'qa' AND cycle = ?`).get(taskId, task.cycle) as { changes: number; passes: number };
    if (r.changes >= HOP_ROUNDS && r.passes === 0) {
      const latest = (author: string, kind: string) =>
        (db.prepare(`SELECT body FROM notes_latest WHERE task_id = ? AND author = ? AND kind LIKE ? AND kind != 'started' ORDER BY id DESC LIMIT 1`)
          .get(taskId, author, kind) as { body: string } | undefined)?.body ?? null;
      raiseCard(db, taskId, 'hop_limit', { cycle: task.cycle, rounds: r.changes, qa: latest('qa', 'review_changes'), [side]: latest(side, '%') }, null, now);
      setState(db, { task: taskId, by: 'script', to: 'waiting_human' }, c);
      return null;
    }
  }

  const reason = [...new Set(real.map((e) => `${e.source}:${e.type}`))].join(',');
  const r = db.prepare('INSERT INTO wakes (task_id, bot, reason, event_ids, cycle, sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(taskId, bot, reason, JSON.stringify(events.map((e) => e.id)), task.cycle, now, now);
  return { id: Number(r.lastInsertRowid), task_id: taskId, bot, reason, cycle: task.cycle, rewake_of: null };
}

export function deliver(db: DatabaseSync, w: Wake, send: Sender): void {
  let ok = false;
  try {
    ok = send(w);
  } catch (e) {
    console.error(`send failed for wake #${w.id}:`, e);
  }
  db.prepare('UPDATE wakes SET send_ok = ? WHERE id = ?').run(ok ? 1 : 0, w.id);
  wakeRowEvents(db, w.id);
  wakeEvent('wake.sent', w, { outcome: ok ? 'delivered' : 'failed', reason: w.reason });
}

/**
 * The save/event script: one wake per task per settled batch, owner only, real work only. A batch is settled when the task's newest
 * unprocessed event is at least BATCH_MS old. Each planned wake is sent with c.send. Returns the wakes sent.
 *
 * @no-example sends wakes and writes the board database
 */
export function runWake(db: DatabaseSync, c: Run): Wake[] {
  const due = db.prepare('SELECT task_id FROM events WHERE processed_at IS NULL GROUP BY task_id HAVING max(created_at) <= ?')
    .all(ago(c, BATCH_MS)) as { task_id: string }[];
  const woken: Wake[] = [];
  for (const { task_id } of due) {
    const w = tx(db, () => planWake(db, task_id, c));
    if (!w) continue;
    deliver(db, w, c.send);
    woken.push(w);
  }
  return woken;
}

const giveUp = (db: DatabaseSync, id: number, now: string) => {
  // Telemetry records this 'nothing' as expired_no_ack / work_result unknown (src/telemetry-board.ts wakeEvent).
  const w = db.prepare('SELECT * FROM wakes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (w && !w.done_at && !w.outcome) wakeEvent('wake.closed', w, { boardOutcome: 'nothing', at: now, reason: 'liveness_give_up' });
  return db.prepare(`UPDATE wakes SET done_at = coalesce(done_at, ?), outcome = coalesce(outcome, 'nothing') WHERE id = ?`).run(now, id);
};

/** Missed check-in (2 min) or stuck after check-in (20 min): one re-wake, then a card. */
export function runLiveness(db: DatabaseSync, c: Run): Wake[] {
  const late = db.prepare(`SELECT * FROM wakes WHERE done_at IS NULL AND send_ok = 1
    AND ((checkin_at IS NULL AND sent_at <= ?) OR checkin_at <= ?) ORDER BY id`).all(ago(c, CHECKIN_MS), ago(c, STUCK_MS)) as WakeRow[];
  const rewakes: Wake[] = [];
  for (const w of late) {
    const problem = w.checkin_at ? 'stuck' : 'no_checkin';
    const rewake = tx(db, () => {
      const now = iso(c);
      giveUp(db, w.id, now);
      if (w.rewake_of !== null) {
        // the re-wake failed too: card kind is the original problem
        raiseCard(db, w.task_id, w.reason, { bot: w.bot, wake: w.rewake_of, rewake: w.id, last: problem }, w.id, now);
        return null;
      }
      const r = db.prepare('INSERT INTO wakes (task_id, bot, reason, cycle, rewake_of, sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(w.task_id, w.bot, problem, w.cycle, w.id, now, now);
      return { id: Number(r.lastInsertRowid), task_id: w.task_id, bot: w.bot, reason: problem, cycle: w.cycle, rewake_of: w.id };
    });
    if (!rewake) continue;
    deliver(db, rewake, c.send);
    rewakes.push(rewake);
  }
  return rewakes;
}

/** A wake whose send failed gets one card. */
export function runFailedWakes(db: DatabaseSync, c: Clock): void {
  const failed = db.prepare('SELECT * FROM wakes w WHERE send_ok = 0 AND NOT EXISTS (SELECT 1 FROM cards WHERE wake_id = w.id)').all() as WakeRow[];
  for (const w of failed) {
    tx(db, () => {
      const now = iso(c);
      giveUp(db, w.id, now);
      raiseCard(db, w.task_id, 'wake_failed', { bot: w.bot, wake: w.id, reason: w.reason }, w.id, now);
    });
  }
}

export type DriftRow = { task: string; linear: { status: string; labels?: string[] }; github: { state: string; checks?: unknown } };

// Expected [Linear status, PR state] per task state; null = anything goes.
const EXPECT: Record<State, [string[], string[]] | null> = {
  planning: [['Todo', 'In Progress'], ['none']],
  plan_review: [['Todo', 'In Progress'], ['none']],
  building: [['In Progress'], ['none', 'draft']],
  qa_review: [['In Review', 'In Progress'], ['draft', 'open', 'approved']],
  waiting_human: null,
  merged: [['Done'], ['merged']],
  done: [['Done'], ['merged']],
};

/**
 * Compare DB state with Linear + GitHub; returns the number of mismatches. Logs a drift_checks row per known task and raises one drift
 * card per distinct mismatch (an identical one is not raised again). Unknown tasks are skipped with a warning; a malformed row throws.
 *
 * @no-example writes drift_checks and cards
 */
export function runDrift(db: DatabaseSync, rows: DriftRow[], c: Clock): number {
  let mismatches = 0;
  for (const row of rows) {
    if (typeof row?.task !== 'string' || typeof row.linear?.status !== 'string' || typeof row.github?.state !== 'string') {
      throw new Error(`bad drift row: ${JSON.stringify(row)}`);
    }
    const task = getTask(db, row.task);
    if (!task) {
      console.warn(`drift: unknown task ${row.task}, skipped`);
      continue;
    }
    const exp = EXPECT[task.state];
    const mismatch = !!exp && (!exp[0].includes(row.linear.status) || !exp[1].includes(row.github.state));
    tx(db, () => {
      const now = iso(c);
      db.prepare('INSERT INTO drift_checks (task_id, db_state, linear, github, mismatch, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(task.id, task.state, JSON.stringify(row.linear), JSON.stringify(row.github), mismatch ? 1 : 0, now);
      if (!mismatch) return;
      mismatches++;
      const body = { db_state: task.state, linear: row.linear.status, github: row.github.state };
      const seen = db.prepare(`SELECT 1 FROM cards WHERE task_id = ? AND kind = 'drift' AND body = ?`).get(task.id, JSON.stringify(body));
      if (!seen) raiseCard(db, task.id, 'drift', body, null, now);
    });
  }
  return mismatches;
}

/**
 * Hourly backstop. Safe to run repeatedly. Runs runWake, runLiveness, runFailedWakes and (with drift rows) runDrift, and returns the
 * counts {wakes, rewakes, cards (new card rows), mismatches}.
 *
 * @no-example sends wakes and writes the board database
 */
export function runTick(db: DatabaseSync, c: Run, drift?: DriftRow[]) {
  const cards = () => (db.prepare('SELECT count(*) AS n FROM cards').get() as { n: number }).n;
  const before = cards();
  const wakes = runWake(db, c);
  const rewakes = runLiveness(db, c);
  runFailedWakes(db, c);
  const mismatches = drift ? runDrift(db, drift, c) : 0;
  return { wakes: wakes.length, rewakes: rewakes.length, cards: cards() - before, mismatches };
}

export const isAuthor = (s: string | undefined): s is string => (AUTHORS as readonly string[]).includes(s ?? '');
