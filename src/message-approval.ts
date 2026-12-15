// Approval of outgoing messages (spec sec. 7): every message posted as Eric needs his approval of the exact text. The board records
// that approval the moment he taps Post / Send (the text in the field, its sha256, the destination), and the posting paths
// (src/github-post.ts, src/review-auto-post.ts, src/slack-send.ts) post only a text whose hash he approved for that item.
// - Retries of the same text never ask again (status stays approved/failed, attempts counts).
// - A changed text is refused before any network call and needs a new approval (telemetry message.changed_after_approval).
// - A mechanical fill he approved in template form ({commit} -> the fix sha, src/fix-claim.ts) is accepted through `variants`.
// Independent of push authorization (src/authorization.ts): approving a message never authorizes code and vice versa.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { attentionEvent } from './attention-telemetry.ts';

export const contentHash = (text: string): string => createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim()).digest('hex');

export type ApprovalRow = { id: number; card_id: string; destination: string; content_sha256: string; text: string; approved_at: string; ask_id: string | null; status: string; attempts: number; last_error: string | null; last_attempt_at: string | null; delivered_url: string | null; delivered_at: string | null };

/** Records Eric's approval of `text` for `cardId` (idempotent on card + hash). Earlier approvals of other text for the card are superseded. */
export function approveMessage(db: DatabaseSync, a: { cardId: string; destination: string; text: string; askId?: string | null; at?: string }): ApprovalRow {
  const at = a.at ?? new Date().toISOString();
  const sha = contentHash(a.text);
  const had = db.prepare("SELECT content_sha256 FROM message_approvals WHERE card_id = ? AND status IN ('approved','failed') AND content_sha256 <> ?").all(a.cardId, sha) as { content_sha256: string }[];
  db.prepare("UPDATE message_approvals SET status = 'superseded' WHERE card_id = ? AND status IN ('approved','failed') AND content_sha256 <> ?").run(a.cardId, sha);
  db.prepare('INSERT OR IGNORE INTO message_approvals (card_id, destination, content_sha256, text, approved_at, ask_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)').run(a.cardId, a.destination, sha, a.text.trim(), at, a.askId ?? null, 'approved');
  const row = db.prepare('SELECT * FROM message_approvals WHERE card_id = ? AND content_sha256 = ?').get(a.cardId, sha) as ApprovalRow;
  if (row.status === 'superseded') db.prepare("UPDATE message_approvals SET status = 'approved' WHERE id = ?").run(row.id);
  attentionEvent('message.approved', { refs: [a.destination], at, uid: `msg-approval:${row.id}:${at}`, meta: { approval_id: row.id, card_id: a.cardId, destination: a.destination, content_sha256: sha, ask_id: a.askId ?? null, replaced_hashes: had.length }, metrics: { text_chars: a.text.length } });
  return { ...row, status: row.status === 'superseded' ? 'approved' : row.status };
}

/** The live approval whose text (or one of its mechanical variants) is exactly `text`, else null. */
export function approvedFor(db: DatabaseSync, cardId: string, text: string, variants: (approved: string) => string[] = () => []): ApprovalRow | null {
  const want = contentHash(text);
  const rows = db.prepare("SELECT * FROM message_approvals WHERE card_id = ? AND status IN ('approved','failed','delivered') ORDER BY approved_at DESC").all(cardId) as ApprovalRow[];
  return rows.find((r) => r.content_sha256 === want || variants(r.text).some((v) => contentHash(v) === want)) ?? null;
}

/** Approvals under keyPrefix (one comment's, any tap) marked delivered as comment commentId: superseded, because that comment is not theirs. */
export function supersedeDeliveredTo(db: DatabaseSync, keyPrefix: string, commentId: string): number {
  return Number(db.prepare("UPDATE message_approvals SET status = 'superseded' WHERE substr(card_id, 1, length(?)) = ? AND status = 'delivered' AND delivered_url LIKE ?").run(keyPrefix, keyPrefix, `%#discussion_r${commentId}`).changes);
}

export const hasAnyApproval = (db: DatabaseSync, cardId: string): boolean => !!db.prepare('SELECT 1 FROM message_approvals WHERE card_id = ? LIMIT 1').get(cardId);

export function markAttempt(db: DatabaseSync, id: number, r: { ok: boolean; error?: string; url?: string; at?: string }): void {
  const at = r.at ?? new Date().toISOString();
  if (r.ok) db.prepare("UPDATE message_approvals SET status = 'delivered', attempts = attempts + 1, delivered_url = ?, delivered_at = ?, last_attempt_at = ?, last_error = NULL WHERE id = ?").run(r.url ?? null, at, at, id);
  else db.prepare("UPDATE message_approvals SET status = CASE WHEN status = 'delivered' THEN status ELSE 'failed' END, attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE id = ?").run(at, (r.error ?? 'failed').slice(0, 300), id);
  const row = db.prepare('SELECT card_id, destination, attempts FROM message_approvals WHERE id = ?').get(id) as { card_id: string; destination: string; attempts: number } | undefined;
  attentionEvent(r.ok ? 'message.delivered' : 'message.delivery_failed', { refs: [row?.destination], at, outcome: r.ok ? 'ok' : 'failed', uid: `msg-approval:${id}:attempt:${row?.attempts ?? 0}`, meta: { approval_id: id, card_id: row?.card_id ?? null, destination: row?.destination ?? null }, metrics: { attempts: row?.attempts ?? null } });
}

/** A post refused because its text is not what Eric approved. */
export function changedAfterApproval(cardId: string, destination: string, text: string, at?: string): void {
  attentionEvent('message.changed_after_approval', { refs: [destination], at, outcome: 'refused', meta: { card_id: cardId, destination, content_sha256: contentHash(text) } });
}

/** Approvals whose delivery failed and whose backoff (1, 2, 4, ... minutes, capped at 30) is up, at most `maxAttempts` tries. For a sweep that retries mechanically. */
export function dueRetries(db: DatabaseSync, destinationPrefix: string, now: Date, maxAttempts = 8): ApprovalRow[] {
  const rows = db.prepare("SELECT * FROM message_approvals WHERE status = 'failed' AND destination LIKE ? AND attempts < ?").all(destinationPrefix + '%', maxAttempts) as ApprovalRow[];
  return rows.filter((r) => now.getTime() - Date.parse(r.last_attempt_at ?? r.approved_at) >= Math.min(30, 2 ** Math.max(0, r.attempts - 1)) * 60_000);
}

/** Before this instant no approval rows existed: a post Eric answered earlier (still queued) is approved as it stands, once. */
export const APPROVAL_ENFORCED_AT = '2026-12-11T05:00:00.000Z';
