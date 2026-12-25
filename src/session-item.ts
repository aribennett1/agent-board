import type { DatabaseSync } from 'node:sqlite';
import { gatherBrief } from './item-brief-facts.ts';
import { briefItemOfKey, type BriefFacts, type BriefItem } from './item-brief.ts';
import { cardPrIds } from './ticket-pr-link.ts';

// The one work item a wake is about, and that item's facts, for task-scoped sessions (docs/session-routing.md). Facts come from the same
// read-only gatherBrief that `ab brief` prints (the board feed, tied cards, work ledger, handoff notes, PR status note), so a packet and a
// checkpoint never see anything another item owns. No GitHub, no git, no network: changed files are left out (files: () => null).

type Json = Record<string, any>;

/**
 * The canonical work item of a key or card id: "<repo>#<n>" for anything PR-scoped, "ticket:<ID>" for a ticket, else "decision:<card id>".
 * A card tied to a PR (its card_ref, group or glance) is that PR's work. Null when the key names no item (pages, chat, unknown shapes).
 * @example
 * ```ts
 * import { canonicalWorkItem } from './session-item.ts'
 * assert.equal(canonicalWorkItem('prc:Rows-Backend/2095:11', null), 'rows-backend#2095')
 * assert.equal(canonicalWorkItem('decision:planner-plan-1', null), 'decision:planner-plan-1')
 * assert.equal(canonicalWorkItem('decision:planner-plan-1', { id: 'planner-plan-1', card_ref: 'https://github.com/o/widgets/pull/7' }), 'widgets#7')
 * assert.equal(canonicalWorkItem('ticket:ROWS-12', null), 'ticket:ROWS-12')
 * assert.equal(canonicalWorkItem('page:notes', null), null)
 * ```
 */
export function canonicalWorkItem(key: string | null | undefined, card: Json | null): string | null {
  if (card) {
    const pr = cardPrIds(card).find((x): x is string => !!x);
    if (pr) { const [repo, n] = pr.split('/'); return repo.toLowerCase() + '#' + n; }
  }
  const k = String(key ?? '').trim();
  const t = /^ticket:([A-Z][A-Z0-9]*-\d+)$/.exec(k);
  if (t) return 'ticket:' + t[1];
  const item = k ? briefItemOfKey(k) : null;
  if (!item) return card?.id ? 'decision:' + card.id : null;
  return item.includes('#') ? item : 'decision:' + item;
}

/**
 * The brief item for a canonical work item (null for a ticket: ab brief has no ticket form).
 * @example
 * ```ts
 * import { briefItemOfWorkItem } from './session-item.ts'
 * assert.deepEqual(briefItemOfWorkItem('widgets#7'), { kind: 'pr', repo: 'widgets', number: 7 })
 * assert.deepEqual(briefItemOfWorkItem('decision:planner-a'), { kind: 'card', id: 'planner-a' })
 * assert.equal(briefItemOfWorkItem('ticket:ROWS-1'), null)
 * ```
 */
export function briefItemOfWorkItem(w: string): BriefItem | null {
  const pr = /^([\w.-]+)#(\d+)$/.exec(w);
  if (pr) return { kind: 'pr', repo: pr[1], number: Number(pr[2]) };
  const card = /^decision:(.+)$/.exec(w);
  return card ? { kind: 'card', id: card[1] } : null;
}

/**
 * The item's argument as ab brief / ab handoff take it ("widgets#7", the card id, or the ticket).
 * @example
 * ```ts
 * import { itemArgOf } from './session-item.ts'
 * assert.deepEqual(['widgets#7', 'decision:planner-a', 'ticket:ROWS-1'].map(itemArgOf), ['widgets#7', 'planner-a', 'ROWS-1'])
 * ```
 */
export const itemArgOf = (w: string): string => w.replace(/^(decision|ticket):/, '');

/**
 * The board document (ui_doc 'board'), or an empty one.
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { boardDoc } from './session-item.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE ui_doc (key TEXT PRIMARY KEY, json TEXT, updated_at TEXT)')
 * assert.deepEqual(boardDoc(db), {})
 * ```
 */
export function boardDoc(db: DatabaseSync): Json {
  try {
    const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
    return r ? JSON.parse(r.json) : {};
  } catch { return {}; }
}

/**
 * A card by id from the board document, else the archive; null when neither has it.
 * @example
 * ```ts
 * import { findCard } from './session-item.ts'
 * assert.deepEqual(findCard(null, { decisions: [{ id: 'a', title: 'A' }] }, 'a'), { id: 'a', title: 'A' })
 * ```
 */
export function findCard(db: DatabaseSync | null, board: Json, id: string): Json | null {
  const live = (Array.isArray(board.decisions) ? board.decisions : []).find((d: Json) => d?.id === id);
  if (live) return live;
  if (!db) return null;
  try {
    const r = db.prepare('SELECT json FROM archive_cards WHERE card_id = ?').get(id) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : null;
  } catch { return null; }
}

/**
 * The brief facts of one work item for one role (gatherBrief with no git and no card text), or null for a ticket or an unknown card.
 * @no-example reads the board's feed, ledger and notes tables; covered by test/session-routing.test.ts
 */
export function itemFacts(db: DatabaseSync, workItem: string, role: string, board: Json, now: Date): BriefFacts | null {
  const item = briefItemOfWorkItem(workItem);
  if (!item) return null;
  const card = item.kind === 'card' ? findCard(db, board, item.id) : null;
  if (item.kind === 'card' && !card) return null;
  return gatherBrief(db, item, role, board, card, { now, defaultRepo: 'rows-backend', files: () => null });
}

// ---- secrets ----

const SECRET_PATTERNS: RegExp[] = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/gi,                                   // URL with user:password@
  /\bhttps?:\/\/[^\s]*[?&#](?:[\w.-]*(?:token|key|secret|sig|signature|auth|password|passwd|pwd|credential|session|code)[\w.-]*)=[^\s]*/gi, // URL with a token-like parameter
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,      // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,                                                       // Slack tokens
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,                           // API keys
  /\bAKIA[0-9A-Z]{16}\b/g,                                                                   // AWS access key id
  /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi,                                    // Authorization values
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,                     // JWTs
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*\S+/gi, // key=value
];
export const REDACTED = '[redacted: secret]';

/**
 * The text with secrets replaced by REDACTED: URLs carrying credentials or token parameters, known token shapes, key=value secrets, and any
 * of the exact values in `known` (the board's own webhook secrets and URLs). Ordinary links (a PR URL) stay.
 * @example
 * ```ts
 * import { redactSecrets, REDACTED } from './session-item.ts'
 * assert.equal(redactSecrets('see https://github.com/o/r/pull/1'), 'see https://github.com/o/r/pull/1')
 * assert.equal(redactSecrets('hook https://x.test/h?token=abc123 now'), 'hook ' + REDACTED + ' now')
 * assert.equal(redactSecrets('use ghp_' + 'a'.repeat(36)), 'use ' + REDACTED)
 * assert.equal(redactSecrets('the key is hunter2hunter2', ['hunter2hunter2']), 'the key is ' + REDACTED)
 * ```
 */
export function redactSecrets(text: string, known: string[] = []): string {
  let out = String(text);
  for (const k of [...known].filter((s) => s && s.length >= 8).sort((a, b) => b.length - a.length)) out = out.split(k).join(REDACTED);
  for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

/**
 * Secret values the board itself holds (webhook URLs and auth values in the env), so a packet never echoes one even when a card quotes it.
 * @example
 * ```ts
 * import { knownSecrets } from './session-item.ts'
 * assert.deepEqual(knownSecrets({ AB_WEBHOOK_SECRET_PLANNER: 'abcdefgh123', AB_WEBHOOK_URL_PLANNER: 'https://h.test/x', PATH: '/bin' }), ['abcdefgh123', 'https://h.test/x'])
 * ```
 */
export function knownSecrets(env: Record<string, string | undefined> = process.env): string[] {
  return Object.keys(env).filter((k) => /^(AB_WEBHOOK_(URL|SECRET)_|AGENT_BOARD_WEBHOOK_(URL|AUTH)$|GITHUB_WEBHOOK_SECRET$|GH_TOKEN$|GITHUB_TOKEN$|SLACK_.*TOKEN)/.test(k))
    .sort().map((k) => String(env[k] ?? '').trim()).filter((v) => v.length >= 8);
}
