// A notice that only reports CI is queued, pending or "not failed" tells Eric nothing: a bot sent him 10 of them in four minutes (Dec 10 2026, 3:46-3:50 PM ET).
// ab say / notify refuse that text. A notice that names a failing check is real news and is never caught here.

const CI_WORDS = /\b(?:ci|checks?|runners?|workflows?|github actions|jobs?)\b/i;
const WAITING = /\b(?:queued|pending|not (?:yet )?(?:failed|finished|started|run(?:ning)?)|still (?:running|waiting)|in progress|backlog|waiting (?:for|on) (?:a |an |the |any )?(?:github )?(?:runners?|checks?|ci))\b/i;
// "not failed", "no failures", "none failed", "nothing has failed": the failure word is denied, so it names no failing check.
const DENIED_FAILURE = /\b(?:not|no|none|nothing|never|without|hasn'?t|haven'?t|isn'?t|aren'?t|wasn'?t)\b(?:\s+\w+){0,3}?\s+(?:fail(?:ed|ing|ure|ures|s)?|errors?|red|broken)\b/gi;
const FAILURE = /\b(?:fail(?:ed|ing|ure|ures|s)?|errors?|red|broken|timed out|cancell?ed|crash(?:ed|es)?)\b/i;

/**
 * True when the texts (joined) are a CI-status update (queued, pending, "not failed", waiting for a runner) that names no failing check.
 *
 * @example
 * ```ts
 * import { ciStatusOnly } from './ci-status-notice.ts'
 * assert.equal(ciStatusOnly('CI is still queued, nothing has failed'), true)
 * assert.equal(ciStatusOnly('CI is queued', 'lint failed on #12'), false)
 * assert.equal(ciStatusOnly('Merged #12'), false)
 * ```
 */
export function ciStatusOnly(...texts: Array<string | undefined>): boolean {
  const text = texts.filter(Boolean).join('\n');
  if (!CI_WORDS.test(text) || !WAITING.test(text)) return false;
  return !FAILURE.test(text.replace(DENIED_FAILURE, ' '));
}

export const CI_STATUS_MESSAGE = 'the text only reports that CI is queued, pending or not failed, and names no failing check';
