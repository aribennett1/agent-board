// Slack draft cards: a bot never posts to Slack until Eric taps Send on this card.
// The stored message must already start with the standing attribution line.

export const SLACK_PREFIX = "This is Eric's bot posting on his behalf.";

export type SlackDraftFields = {
  channel_id: string;
  channel: string;
  text: string;
  thread_ts?: string;
  permalink?: string;
};

const SLACK_KEYS = new Set(['channel_id', 'channel', 'text', 'thread_ts', 'permalink']);

/**
 * True for a Slack draft card: kind "slack_draft", or a slack object (not an array) on the card.
 *
 * @example
 * ```ts
 * import { isSlackDraft } from './slack-draft.ts'
 * assert.equal(isSlackDraft({ kind: 'slack_draft' }), true)
 * assert.equal(isSlackDraft({ slack: { text: 'x' } }), true)
 * assert.equal(isSlackDraft({}), false)
 * ```
 */
export function isSlackDraft(d: { kind?: unknown; slack?: unknown }): boolean {
  return d.kind === 'slack_draft' || (d.slack != null && typeof d.slack === 'object' && !Array.isArray(d.slack));
}

/**
 * The kind / slack field error of a card, or null. kind may only be slack_draft or undo_pass; a slack draft needs a slack object with only
 * the known keys, a C/G/D channel_id, a channel name, text that starts with SLACK_PREFIX, and a valid thread_ts / https permalink when set.
 *
 * @example
 * ```ts
 * import { slackDraftError, SLACK_PREFIX } from './slack-draft.ts'
 * assert.equal(slackDraftError({ kind: 'slack_draft', slack: { channel_id: 'C12345678', channel: '#qa', text: SLACK_PREFIX + ' Hi' } }), null)
 * assert.equal(slackDraftError({ kind: 'note' }), 'kind must be slack_draft or undo_pass when set')
 * assert.equal(slackDraftError({}), null)
 * ```
 */
export function slackDraftError(d: { kind?: unknown; slack?: unknown }): string | null {
  // undo_pass (ab build undo-pass) is the other kind a raise may carry; its own rules are undoPassError (src/raise-core.ts).
  if (d.kind !== undefined && d.kind !== 'slack_draft' && d.kind !== 'undo_pass') return 'kind must be slack_draft or undo_pass when set';
  if (d.kind === 'undo_pass' && d.slack != null) return 'an undo_pass card has no slack object';
  if (d.kind === 'slack_draft' && (d.slack == null || typeof d.slack !== 'object' || Array.isArray(d.slack))) {
    return 'slack_draft cards need a slack object: {channel_id, channel, text, thread_ts?, permalink?}';
  }
  if (!isSlackDraft(d)) return null;
  const s = d.slack as Record<string, unknown>;
  for (const k of Object.keys(s)) if (!SLACK_KEYS.has(k)) return 'unknown slack field ' + k;
  const id = typeof s.channel_id === 'string' ? s.channel_id.trim() : '';
  if (!id || !/^[CGD][A-Z0-9]{8,}$/i.test(id)) return 'slack.channel_id must be a Slack channel id (starts with C, G or D)';
  if (typeof s.channel !== 'string' || !s.channel.trim()) return 'slack.channel is required (the readable name, for example #qa)';
  if (typeof s.text !== 'string' || !s.text.trim()) return 'slack.text is required';
  if (!s.text.trimStart().startsWith(SLACK_PREFIX)) {
    return 'slack.text must start with "This is Eric\'s bot posting on his behalf."';
  }
  if (s.thread_ts !== undefined) {
    const ts = typeof s.thread_ts === 'string' || typeof s.thread_ts === 'number' ? String(s.thread_ts).trim() : '';
    if (!/^\d+\.\d+$/.test(ts)) return 'slack.thread_ts must look like a Slack timestamp (for example 1732650000.123456)';
  }
  if (s.permalink !== undefined) {
    if (typeof s.permalink !== 'string' || !/^https:\/\//.test(s.permalink.trim())) return 'slack.permalink must be an https URL';
  }
  return null;
}

/** Adds the standing attribution line when a non-empty draft lacks it, so a bot never gets refused for forgetting it. */
export function withSlackPrefix(text: string): string {
  if (!text || text.startsWith(SLACK_PREFIX)) return text;
  return `${SLACK_PREFIX}\n\n${text}`;
}

/**
 * A slack object cleaned for storing: channel_id, channel, thread_ts and permalink trimmed (numbers made strings; empty thread_ts and
 * permalink dropped), unknown keys dropped, and text trimmed with SLACK_PREFIX added when missing. Does not validate (see slackDraftError).
 *
 * @example
 * ```ts
 * import { normalizeSlack, SLACK_PREFIX } from './slack-draft.ts'
 * const s = normalizeSlack({ channel_id: ' C12345678 ', channel: '#qa', text: 'Hi', thread_ts: '' } as any)
 * assert.deepEqual(s, { channel_id: 'C12345678', channel: '#qa', text: SLACK_PREFIX + '\n\nHi' })
 * ```
 */
export function normalizeSlack(s: SlackDraftFields): SlackDraftFields {
  const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
  const out: SlackDraftFields = {
    channel_id: str(s.channel_id),
    channel: str(s.channel),
    text: withSlackPrefix(typeof s.text === 'string' ? s.text.trim() : ''),
  };
  if (str(s.thread_ts)) out.thread_ts = str(s.thread_ts);
  if (str(s.permalink)) out.permalink = str(s.permalink);
  return out;
}

/** Options or a question that treat this card as the Slack Send step. */
const SLACK_SEND_PROMPT =
  /\b(?:ok[,.]?\s+)?(?:please\s+)?(?:send|post)(?:\s+(?:it|this(?:\s+(?:message|question|draft|text))?))?\s+to\s+(?:slack|#)/i;

const QUOTE = /["'`“”‘’]/;

export type SlackDraftScan = {
  kind?: unknown;
  slack?: unknown;
  title?: unknown;
  context?: unknown;
  question?: unknown;
  what_happens_after?: unknown;
  draft?: unknown;
  text?: unknown;
  details?: unknown;
  options?: unknown;
  recommendation?: unknown;
};

function takeStrings(d: SlackDraftScan): { bodies: string[]; prompts: string[] } {
  const bodies: string[] = [];
  const prompts: string[] = [];
  const body = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) bodies.push(v);
  };
  const prompt = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) prompts.push(v);
  };
  body(d.title);
  body(d.context);
  body(d.what_happens_after);
  body(d.draft);
  body(d.text);
  prompt(d.question);
  body(d.question);
  if (d.recommendation && typeof d.recommendation === 'object' && !Array.isArray(d.recommendation)) {
    body((d.recommendation as { reason?: unknown }).reason);
  }
  const walk = (v: unknown) => {
    if (typeof v === 'string') body(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      body(o.label);
      if (Array.isArray(o.items)) o.items.forEach(walk);
    }
  };
  if (Array.isArray(d.details)) d.details.forEach(walk);
  if (Array.isArray(d.options)) {
    for (const o of d.options) {
      if (typeof o === 'string') prompt(o);
      else if (o && typeof o === 'object') {
        prompt((o as { label?: unknown }).label);
        body((o as { post_text?: unknown }).post_text);
      }
    }
  }
  return { bodies, prompts };
}

/** The standing line is a message body, not a short quoted citation of the line itself. */
export function slackPrefixUsedAsDraft(text: string): boolean {
  let from = 0;
  while (true) {
    const i = text.indexOf(SLACK_PREFIX, from);
    if (i < 0) return false;
    let start = i;
    while (start > 0 && QUOTE.test(text[start - 1]!)) start--;
    let end = i + SLACK_PREFIX.length;
    while (end < text.length && QUOTE.test(text[end]!)) end++;
    const quoted = start < i && end > i + SLACK_PREFIX.length;
    if (quoted) {
      const inner = text.slice(start, end).replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '');
      if (inner === SLACK_PREFIX || inner === SLACK_PREFIX.slice(0, -1)) {
        from = end;
        continue;
      }
    }
    return true;
  }
}

export function isSlackSendPrompt(s: string): boolean {
  return SLACK_SEND_PROMPT.test(s);
}

const MISPLACED =
  'this looks like a Slack message draft (the standing "This is Eric\'s bot posting on his behalf." line used as the message, or a Send / Post to Slack option). Use ab slack-draft instead.';

/**
 * Refuse a Slack message draft on a regular decision card or reply. slack_draft cards are allowed. Returns the refusal text, or null.
 * A draft is the standing SLACK_PREFIX line used as message text (not just quoted), or a question / option label that is a Send / Post to Slack prompt.
 *
 * @example
 * ```ts
 * import { misplacedSlackDraftError, SLACK_PREFIX } from './slack-draft.ts'
 * assert.match(misplacedSlackDraftError({ title: 'Reply', context: SLACK_PREFIX + ' Shipped today.' }), /Use ab slack-draft instead/)
 * assert.equal(misplacedSlackDraftError({ kind: 'slack_draft', context: SLACK_PREFIX + ' Shipped.' }), null)
 * assert.equal(misplacedSlackDraftError({ title: 'Merge it?', question: 'Merge #12?' }), null)
 * ```
 */
export function misplacedSlackDraftError(d: SlackDraftScan): string | null {
  if (isSlackDraft(d)) return null;
  const { bodies, prompts } = takeStrings(d);
  if (bodies.some(slackPrefixUsedAsDraft) || prompts.some(isSlackSendPrompt)) return MISPLACED;
  return null;
}
