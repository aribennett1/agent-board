// The optimization loop (Eric, Dec 23 2026 3:55 PM ET: "Sure"): any bot files `ab idea` when code could prevent a miss or save a turn; once a
// day the board puts at most one "Optimization idea" card per bot on Eric's Home, with a notification. Quiet days raise nothing, the same
// idea from two bots shows once, and an idea Eric already declined never comes back. Nothing is built until he OKs a card.
import type { DatabaseSync } from 'node:sqlite';
import { writeCard } from './card-write.ts';
import { NOTICE_TAIL } from './bot-wake.ts';
import { postNotice } from './notices.ts';
import { withTelemetryDb } from './telemetry.ts';
import { workflowRun } from './workflow-log.ts';

type Json = Record<string, any>;
/** What kind of fix an idea proposes: the values `ab idea --fix` accepts. */
export const FIX_KINDS = ['command', 'check', 'board-rule', 'prompt'] as const;
export const IDEA_HOUR_ET = 17;
const SAID = 'Eric, Dec 23 2026 3:55 PM ET: "Sure" (daily optimization idea card and notification)';
const PER_CARD = 5;

export type Idea = { id: number; at: string; bot: string; text: string; ref: string | null; fix: string | null; card_id: string | null; status: string };

export function ensureIdeas(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS ideas (id INTEGER PRIMARY KEY, at TEXT NOT NULL, bot TEXT NOT NULL, text TEXT NOT NULL, ref TEXT, fix TEXT, card_id TEXT, status TEXT NOT NULL DEFAULT 'new')");
}

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2));
/** Two ideas say the same thing: 60% of their words are shared. */
export function sameIdea(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  const both = [...x].filter((w) => y.has(w)).length;
  return both > 0 && both / (x.size + y.size - both) >= 0.6;
}

/**
 * Files an `ab idea` (whitespace collapsed, cut to 600 chars) in the ideas table (created when missing), unless one of the last 500
 * ideas says the same thing (sameIdea): then it returns that idea's id as {id, duplicate_of} and stores nothing. Logs an idea workflow run.
 *
 * @no-example writes the ideas table and the workflow log
 */
export function addIdea(db: DatabaseSync, i: { bot: string; text: string; ref?: string | null; fix?: string | null }, at: string): { id: number; duplicate_of?: number } {
  ensureIdeas(db);
  const text = i.text.replace(/\s+/g, ' ').trim();
  const dup = (db.prepare('SELECT id, text FROM ideas ORDER BY id DESC LIMIT 500').all() as { id: number; text: string }[]).find((x) => sameIdea(x.text, text));
  if (dup) return { id: dup.id, duplicate_of: dup.id };
  const id = Number(db.prepare('INSERT INTO ideas (at, bot, text, ref, fix) VALUES (?, ?, ?, ?, ?)').run(at, i.bot, text.slice(0, 600), i.ref ?? null, i.fix ?? null).lastInsertRowid);
  workflowRun({ name: 'idea', outcome: 'filed', key: `idea:${id}` });
  return { id };
}

/**
 * The newest `limit` ideas (default 50), newest first. Creates the ideas table when missing.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { listIdeas } from './ideas.ts'
 * assert.deepEqual(listIdeas(new DatabaseSync(':memory:')), [])
 * ```
 */
export const listIdeas = (db: DatabaseSync, limit = 50): Idea[] => { ensureIdeas(db); return db.prepare('SELECT * FROM ideas ORDER BY id DESC LIMIT ?').all(limit) as Idea[]; };

const etDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
const etHour = (d: Date) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(d));
const NO = /^\s*(no\b|not |don'?t|skip|decline|drop)/i;

function cardsOf(db: DatabaseSync): Json[] {
  const parse = (s: string) => { try { return JSON.parse(s); } catch { return null; } };
  const live = parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{}')?.decisions ?? [];
  let old: Json[] = [];
  try { old = (db.prepare('SELECT json FROM archive_cards').all() as { json: string }[]).map((r) => parse(r.json)).filter(Boolean); } catch { /* no archive yet */ }
  return [...live, ...old];
}

/** Records Eric's No on idea cards, then returns the titles of every decision he said no to. */
function declinedTexts(db: DatabaseSync): string[] {
  const cards = cardsOf(db).filter((d) => d.answer && NO.test(String(d.answer.answer_label ?? d.answer.answer ?? '')));
  for (const d of cards) if (String(d.id).startsWith('grok-idea-')) db.prepare("UPDATE ideas SET status = 'declined' WHERE card_id = ? AND status = 'carded'").run(d.id);
  const ideas = (db.prepare("SELECT text FROM ideas WHERE status = 'declined'").all() as { text: string }[]).map((r) => r.text);
  return [...ideas, ...cards.filter((d) => !String(d.id).startsWith('grok-idea-')).map((d) => String(d.title ?? ''))];
}

function costToday(bot: string, since: string): number | null {
  return withTelemetryDb((t) => Number((t.prepare('SELECT COALESCE(SUM(cost_cents), 0) AS c FROM bot_turn_costs WHERE lower(bot) = lower(?) AND first_step_at >= ?').get(bot, since) as { c: number }).c)) ?? null;
}

/** One pass of the daily roll-up; safe to run any number of times. Returns the card ids raised. */
export function rollupIdeas(db: DatabaseSync, now: Date, o: { hour?: number; cost?: (bot: string, since: string) => number | null } = {}): string[] {
  ensureIdeas(db);
  if (etHour(now) < (o.hour ?? IDEA_HOUR_ET)) return [];
  const day = etDay(now);
  const fresh = db.prepare("SELECT * FROM ideas WHERE status = 'new' ORDER BY id").all() as Idea[];
  if (!fresh.length) return [];
  const declined = declinedTexts(db);
  const out: string[] = [];
  for (const bot of [...new Set(fresh.map((i) => i.bot))]) {
    const id = `grok-idea-${bot.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${day}`;
    const mine = fresh.filter((i) => i.bot === bot).filter((i) => {
      if (!declined.some((d) => sameIdea(d, i.text))) return true;
      db.prepare("UPDATE ideas SET status = 'declined_before' WHERE id = ?").run(i.id);
      return false;
    }).slice(0, PER_CARD);
    if (!mine.length) continue;
    const cents = (o.cost ?? costToday)(bot, new Date(now.getTime() - 24 * 3600_000).toISOString());
    const list = mine.map((i) => `- ${i.text}${i.fix ? ` (fix: ${i.fix})` : ''}${i.ref ? ` [from ${i.ref}]` : ''}`).join('\n');
    const n = `${mine.length} idea${mine.length === 1 ? '' : 's'}`;
    const r = writeCard(db, {
      id, raised_by: 'Grok Bot', priority: 'low', tier: 'quick', group: 'bots', card_ref: null,
      title: `Optimization idea from ${bot}: ${n}`,
      context: `${bot} filed ${n} to turn bot work into code.${cents ? ` ${bot} cost $${(cents / 100).toFixed(2)} in the last 24 hours.` : ''}\n\n${list}\n\nNothing is built unless you say so.\n\n${NOTICE_TAIL}`,
      question: `Build the optimization ${mine.length === 1 ? 'idea' : 'ideas'} from ${bot}?`,
      what_happens_after: 'Build: Grok Bot or dr eggbot builds it. No: the board never suggests it again.',
      options: [{ id: 'build', label: 'Build it' }, { id: 'no', label: 'No' }],
    }, now);
    if (!r.ok) {
      // Today's card already went out (or Eric cleared it): these ideas wait for tomorrow's.
      if (r.reason === 'invalid') console.error(`ideas: card ${id} refused: ${r.detail}`);
      continue;
    }
    for (const i of mine) db.prepare("UPDATE ideas SET status = 'carded', card_id = ? WHERE id = ?").run(id, i.id);
    postNotice(db, { bot: 'Grok Bot', text: `New optimization idea card from ${bot}: ${id}`, ericSaid: SAID, at: now.toISOString() });
    workflowRun({ name: 'idea_rollup', outcome: 'carded', key: id });
    out.push(id);
  }
  return out;
}
