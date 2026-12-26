// Telemetry for the three channels, authorization, message approval, card attempts and context reads (spec sec. 15 A, E, F, G, I).
// Ids, hashes, counts and categories only, into telemetry.db `events` (already in the hourly NDJSON backup). The text itself lives in
// board.db (activity_log, ui_notifications, message_approvals, authorizations), which the hourly board.sql backup keeps privately.
import { attribute, emit, fromEnv, normalizeBot } from './telemetry.ts';

type Fields = { bot?: unknown; refs?: unknown[]; outcome?: string; uid?: string; at?: string; meta?: Record<string, unknown>; metrics?: Record<string, number | null | undefined> };

/**
 * Emits one attention/authorization event to telemetry (source board_mutation). kind is dotted (notice.suppressed, auth.used,
 * message.delivered, card.attempt, context.read, ...). PR, ticket and repo are attributed from f.refs; the bot is f.bot, else the
 * caller's env (unless AB_TELEMETRY_SERVER=1). outcome defaults to "ok", at to now. Never throws.
 *
 * @no-example writes a telemetry event
 */
export function attentionEvent(kind: string, f: Fields = {}): void {
  try {
    const a = attribute({ refs: (f.refs ?? []).filter((x): x is string => typeof x === 'string') });
    const env = typeof process !== 'undefined' && process.env.AB_TELEMETRY_SERVER !== '1' ? fromEnv() : {};
    emit({
      ...env,
      source: 'board_mutation', kind, outcome: f.outcome ?? 'ok', ...(f.uid ? { event_uid: f.uid } : {}),
      occurred_at: f.at ?? new Date().toISOString(), bot: normalizeBot(f.bot) ?? (env as { bot?: string }).bot ?? null,
      pr: a.pr, ticket: a.ticket, repo: a.pr ? a.repo : null, attribution: a.attribution,
      metrics: f.metrics ?? null, meta: f.meta ?? null,
    });
  } catch { /* telemetry never breaks the board */ }
}
