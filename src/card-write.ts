import type { DatabaseSync } from 'node:sqlite';
import { hydrateRows, storeRows } from './review-rows.ts';
import { reraise } from './card-lifecycle.ts';
import { logEvent } from './ticket-events.ts';
import { BOARD_BOTS, type BoardBot } from '../ui/src/raisedBy.ts';

// The card model for cards the SCRIPT writes (the stuck-item card to Eric from Grok Bot in src/rewake.ts, the placeholder card for a new PR
// comment in src/pr-watch.ts). It is the same store and lifecycle `ab raise` uses: the board document in ui_doc, shared reraise() so a bot
// re-raising the same id replaces the card, the same tombstone / archive refusal, the same created_at / updated_at / reraised_at stamps and the
// same ui_log row (op raise), and it enforces the field rules a raise checks (title, context, question, what_happens_after, options, priority).
// Script cards carry `by: 'script'` in the log, so a bot-write check never mistakes them for a bot's own.

type Json = Record<string, any>;

export type NewCard = {
  id: string;
  raised_by: BoardBot;
  title: string;
  context: string;
  question: string;
  what_happens_after: string;
  priority: 'high' | 'medium' | 'low';
  options?: { id: string; label: string }[];
  allowCustom?: boolean;
  card_ref?: string | null;
  /** A PR (`repo#1234`) or ticket group: a re-raise that leaves it out keeps it, which a ticket or PR link needs. */
  group?: string;
  /** 'statement': a card that needs no answer and is never on Eric's turn. A bot's re-raise of the id (no kind) turns it into a normal card. */
  kind?: 'statement';
};

export type WriteResult = { ok: true; created: boolean } | { ok: false; reason: 'invalid' | 'cleared' | 'archived' | 'exists'; detail?: string };

const ID_RE = /^[a-z0-9][a-z0-9-]{2,80}$/;
const PARA_MAX = 280;
const plainWords = (s: string, skip = /^$/) => (s.replace(/\b[A-Z][A-Z0-9]+-\d+\b|https?:\/\/\S+|[#/]\d+/g, ' ').match(/\p{L}+/gu) ?? []).filter((w) => !skip.test(w)).length;
const paragraphs = (t: string) => t.split(/\n\s*\n/).flatMap((b) => {
  const lines = b.split('\n').filter((l) => l.trim());
  return lines.length && lines.every((l) => /^\s*(?:[-*]|\d+\.)\s+/.test(l)) ? lines.map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim()) : [b.trim()];
}).filter(Boolean);

/** The field rules of a raise that apply to a script card; the first problem, or null. */
export function cardProblem(d: NewCard): string | null {
  if (!ID_RE.test(d.id)) return 'id must be lowercase-kebab, 3-81 chars';
  if (!BOARD_BOTS.includes(d.raised_by)) return 'raised_by must be a board bot';
  const prefix = ({ Planner: 'planner-', QA: 'qa-', Engineer: 'engineer-', 'dr eggbot': 'eggbot-', 'Grok Bot': 'grok-' } as Record<string, string>)[d.raised_by];
  if (!d.id.startsWith(prefix)) return `id must start with ${prefix} when the author is ${d.raised_by}`;
  const t = d.title.trim();
  if (!t || /[\r\n]/.test(t) || t.length > 60 || plainWords(t, /^(pr|ticket|issue)$/i) < 2) return 'title must be one line of 60 characters or fewer with plain words';
  const c = d.context.trim();
  if (c.length > 800 || plainWords(c) < 6) return 'context must be 6 plain words and 800 characters or fewer';
  for (const [f, v] of [['context', c], ['question', d.question], ['what_happens_after', d.what_happens_after]] as const) if (paragraphs(v).some((p) => p.length > PARA_MAX)) return `${f} has a paragraph over ${PARA_MAX} characters`;
  if (!d.question.trim()) return 'question is required';
  if (plainWords(d.what_happens_after) < 4) return 'what_happens_after needs at least 4 plain words';
  const opts = d.options ?? [];
  if (new Set(opts.map((o) => o.id)).size !== opts.length || opts.some((o) => !o.id || !o.label || o.id === 'custom')) return 'options need unique id and label';
  if (d.kind !== 'statement' && opts.length < 2 && !(d.allowCustom === true && !opts.length)) return 'need at least two options, or a free-text card';
  if (!['high', 'medium', 'low'].includes(d.priority)) return 'priority is required';
  return null;
}

const readBoard = (db: DatabaseSync): Json => {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  return row ? hydrateRows(JSON.parse(row.json)) : { decisions: [] };
};

/** True when the card id was ever on the board: live, cleared (tombstone) or answered and archived. */
export function cardEverExisted(db: DatabaseSync, id: string): boolean {
  return readBoard(db).decisions?.some((x: Json) => x.id === id) || !!db.prepare('SELECT 1 FROM ui_tombstones WHERE card_id = ?').get(id) || !!db.prepare('SELECT 1 FROM archive_cards WHERE card_id = ?').get(id);
}

/**
 * Writes the card like `ab raise`. A new id creates it. An id already on the board is left alone (`exists`) unless `replace` is set, which
 * re-raises it through the shared lifecycle. A cleared or archived id is never written again. Never throws on a bad board: it reports `invalid`.
 */
export function writeCard(db: DatabaseSync, d: NewCard, now: Date, opts: { replace?: boolean } = {}): WriteResult {
  const bad = cardProblem(d);
  if (bad) return { ok: false, reason: 'invalid', detail: bad };
  const at = now.toISOString();
  let b: Json;
  try {
    b = readBoard(db);
  } catch {
    return { ok: false, reason: 'invalid', detail: 'board is unreadable' };
  }
  const tomb = db.prepare('SELECT json FROM ui_tombstones WHERE card_id = ? ORDER BY id DESC LIMIT 1').get(d.id) as { json: string } | undefined;
  if (tomb && !JSON.parse(tomb.json).restored) return { ok: false, reason: 'cleared' };
  if (db.prepare('SELECT 1 FROM archive_cards WHERE card_id = ?').get(d.id)) return { ok: false, reason: 'archived' };
  b.decisions = Array.isArray(b.decisions) ? b.decisions : [];
  const k = b.decisions.findIndex((x: Json) => x.id === d.id);
  if (k >= 0 && !opts.replace) return { ok: false, reason: 'exists' };
  const next: Json = { ...d, title: d.title.trim(), context: d.context.trim(), options: d.options ?? [], card_ref: d.card_ref ?? null };
  const again = reraise(k >= 0 ? b.decisions[k] : undefined, next);
  if (!again.ok) return { ok: false, reason: 'invalid', detail: again.reason };
  const created = (k >= 0 && b.decisions[k].created_at) || at;
  const { id, title, ...rest } = next;
  const stored: Json = { id, title, ...rest, created_at: created, updated_at: k >= 0 ? at : created, ...(k >= 0 ? { reraised_at: at } : {}) };
  if (k >= 0) b.decisions[k] = stored;
  else b.decisions.push(stored);
  b.updated_at = at;
  storeRows(b);
  const json = JSON.stringify(b);
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at").run(json, at);
  const line = { at, op: 'raise', id: d.id, by: 'script', live: true };
  db.prepare('INSERT INTO ui_log (json) VALUES (?)').run(JSON.stringify(line));
  logEvent(db, line);
  return { ok: true, created: k < 0 };
}
