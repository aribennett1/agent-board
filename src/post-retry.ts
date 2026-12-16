// The board's one retry policy for posting Eric's approved text to GitHub (review comments: src/review-auto-post.ts; reply cards: src/github-post.ts).
// Eric, Dec 10 2026 12:08 PM ET: "I click post, so I gave you my approval ... if GitHub has an issue, it'll just retry and if there's an outage, it'll just
// back off and keep everything queued ... I don't want to see the card telling me there's an error."
//   transient (network, timeout, 5xx, 429 / secondary rate limit, anything with no HTTP status): retried forever, exponential backoff with jitter,
//              5 s doubling to a 15 min cap, never sooner than GitHub's Retry-After / rate-limit reset. Nothing is shown to Eric.
//   auth      (401, a 403 that is not a rate limit, gh not logged in): still queued and retried, plus one deduped notice, because only Eric can fix it.
//   permanent (any other 4xx, and the board's own refusals): handed back once to the bot that wrote the text. Never shown to Eric.
// Every attempt re-reads GitHub first and adopts a comment that already landed, so nothing posts twice (the callers do this).

import { isHeldError, readGithubWrites } from './github-writes.ts';

export type PostErrorKind = 'transient' | 'auth' | 'permanent';
export const BACKOFF_START_MS = 5_000;
export const BACKOFF_CAP_MS = 15 * 60_000;

const RATE = /rate limit|secondary rate|abuse detection|HTTP 429\b/i;
const AUTH = /gh auth login|Bad credentials|HTTP 401\b|authentication required|Requires authentication/i;

const textOf = (e: unknown) => String((e as any)?.message ?? e ?? '').replace(/\s+/g, ' ');

/** Which of the three a failed gh call is. Callers turn their own refusals (anchor moved, blank text) into permanent before asking. */
export function postErrorKind(e: unknown): PostErrorKind {
  const status: number | null = Number.isInteger((e as any)?.status) ? (e as any).status : null;
  const text = textOf(e);
  if (status === 429 || RATE.test(text)) return 'transient';
  if (status === 401 || status === 403 || AUTH.test(text)) return 'auth';
  if (status !== null && status >= 400 && status < 500) return 'permanent';
  return 'transient';
}

/** GitHub's own wait, when the error carries one: Retry-After seconds or an x-ratelimit-reset epoch. */
export function retryAfterHintMs(e: unknown, nowMs = Date.now()): number | null {
  const text = textOf(e);
  const after = /retry-after:?\s*(\d+)/i.exec(text);
  if (after) return Number(after[1]) * 1000;
  const reset = /x-ratelimit-reset:?\s*(\d{9,})/i.exec(text);
  if (reset) return Math.max(0, Number(reset[1]) * 1000 - nowMs);
  return null;
}

/** The wait before try number `attempt + 1`: 5 s, 10 s, 20 s ... capped at 15 min, ±20% jitter, never below GitHub's own hint. */
export function backoffMs(attempt: number, hintMs: number | null = null, rand: () => number = Math.random): number {
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_START_MS * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.round(base * (0.8 + 0.4 * rand()));
  return Math.max(jittered, hintMs ?? 0);
}

/** next_at of a post GitHub writes being off held (gh-guard exit 3): due the moment Eric turns writes back on, not after a backoff. */
export const HELD_NEXT_AT = '9999-12-31T00:00:00.000Z';

/** When the queued post is due again. */
export const nextTryAt = (nowMs: number, attempt: number, e: unknown, rand?: () => number): string => isHeldError(e) ? HELD_NEXT_AT :
  new Date(nowMs + backoffMs(attempt, retryAfterHintMs(e, nowMs), rand)).toISOString();

/** Whether a queued post is due: its next_at passed (an older row with no next_at is due after the plain backoff). */
export const isDue = (nowMs: number, q: { at?: string; next_at?: string; attempt?: number } | null | undefined, open?: boolean): boolean => {
  if (!q) return false;
  if (q.next_at === HELD_NEXT_AT) return open ?? readGithubWrites().on; // open: this PR is an exception to the switch
  if (q.next_at) return nowMs >= Date.parse(q.next_at);
  return nowMs - Date.parse(q.at ?? '') >= backoffMs(Number.isInteger(q.attempt) ? q.attempt! : 1, null, () => 0.5);
};

/** The one-per-day notice for an auth failure (only Eric can fix it). */
export const AUTH_NOTICE_PREFIX = 'GitHub sign-in needed:';
export const authNoticeText = (where: string) =>
  `${AUTH_NOTICE_PREFIX} the board can't post your approved GitHub replies (${where}) because gh is not signed in or lacks access. They stay queued and post once gh auth login works again.`;
