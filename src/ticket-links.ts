// Write-time check: user-visible board text may not mention a Linear ticket or GitHub PR
// unless that mention is a markdown link (or already inside a URL). Existing stored cards
// are left alone; only new writes (ab raise, ab slack-draft, ab notify, and the same
// checks on re-raise) are refused.

export const LINEAR_ISSUE = 'https://linear.app/rows/issue';
export const GITHUB_PR = 'https://github.com/ROWSHR/<repo>/pull';

export type BareRef = { kind: 'ticket' | 'pr'; raw: string; key: string };

type Json = { [k: string]: unknown };

export const TICKET_RE = /\bROWS-\d+\b/gi;
const PR_WORD_RE = /\bPR\s*#?(\d+)\b/gi;
const REPO_PR_RE = /\b([A-Za-z0-9._-]+)#(\d+)\b/g;
const HASH_PR_RE = /#(\d{3,})\b/g;
const FINDING_BEFORE = /(?:finding|comment|fix|item|option|question)\s*$/i;

function maskLinked(text: string): string {
  return text
    .replace(/\[[^\]]*\]\([^)]*\)/g, (m) => ' '.repeat(m.length))
    .replace(/https?:\/\/[^\s)]+/gi, (m) => ' '.repeat(m.length));
}

export function bareRefs(text: string): BareRef[] {
  if (typeof text !== 'string' || !text) return [];
  const masked = maskLinked(text);
  const out: BareRef[] = [];
  const seen = new Set<string>();
  const add = (kind: BareRef['kind'], raw: string, key: string) => {
    const id = kind + ':' + key.toUpperCase();
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ kind, raw, key });
  };
  for (const m of masked.matchAll(TICKET_RE)) add('ticket', m[0], m[0].toUpperCase());
  for (const m of masked.matchAll(PR_WORD_RE)) add('pr', m[0], m[1]);
  for (const m of masked.matchAll(REPO_PR_RE)) add('pr', m[0], m[2]);
  for (const m of masked.matchAll(HASH_PR_RE)) {
    const start = m.index ?? 0;
    if (FINDING_BEFORE.test(masked.slice(Math.max(0, start - 24), start))) continue;
    add('pr', m[0], m[1]);
  }
  return out;
}

/** Turns each bare ticket id (ROWS-1234) outside a markdown link or URL into [ROWS-1234](linear link). Ticket links have one fixed
 *  shape, so a statement (ab say) is fixed instead of refused (Dec 1 2026: a Grok Bot say was refused for a bare ticket id).
 *
 * @example
 * ```ts
 * import { linkBareTickets } from './ticket-links.ts'
 * assert.equal(linkBareTickets('See ROWS-12.'), 'See [ROWS-12](https://linear.app/rows/issue/ROWS-12).')
 * assert.equal(linkBareTickets('[ROWS-12](x)'), '[ROWS-12](x)')
 * ```
 */
export function linkBareTickets(text: string): string {
  if (typeof text !== 'string' || !text) return text;
  const masked = maskLinked(text);
  let out = '', last = 0;
  for (const m of masked.matchAll(TICKET_RE)) {
    const i = m.index ?? 0, key = m[0].toUpperCase();
    out += text.slice(last, i) + `[${key}](${LINEAR_ISSUE}/${key})`;
    last = i + m[0].length;
  }
  return out + text.slice(last);
}

/**
 * Repo named by an `ab say --ref` (a github.com/ROWSHR PR link or a pr:/mypr:/prc:/chk: item key), else null.
 *
 * @example
 * ```ts
 * import { refRepo } from './ticket-links.ts'
 * assert.equal(refRepo('prc:api/12:34'), 'api')
 * assert.equal(refRepo('https://github.com/ROWSHR/rows-backend/pull/9'), 'rows-backend')
 * assert.equal(refRepo('ROWS-1'), null)
 * ```
 */
export function refRepo(ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const m = /github\.com\/ROWSHR\/([A-Za-z0-9._-]+)\/pull\//i.exec(ref) ?? /^(?:pr|mypr|prc|chk):([A-Za-z0-9._-]+)\//.exec(ref);
  return m ? m[1] : null;
}

const ANY_PR_RE = /\b([A-Za-z0-9._-]+)#(\d+)\b|\bPR\s*#?(\d+)\b|#(\d{3,})\b/gi;

/** Turns bare PR mentions (#2015, PR 2015, repo#2015) outside links/URLs into [#2015](https://github.com/ROWSHR/<repo>/pull/2015).
 *  A bare number uses defaultRepo (the --ref's repo, else rows-backend, the same default raise uses for a repo-less PR group).
 *  "finding #123"-style numbers are left alone, as bareRefs does (Dec 1 2026: an Engineer say was refused for a bare #2015).
 *
 * @example
 * ```ts
 * import { linkBarePrs } from './ticket-links.ts'
 * assert.equal(linkBarePrs('Fixed in #2015 and api#7'),
 *   'Fixed in [#2015](https://github.com/ROWSHR/rows-backend/pull/2015) and [#7](https://github.com/ROWSHR/api/pull/7)')
 * assert.equal(linkBarePrs('see finding #123'), 'see finding #123')
 * ```
 */
export function linkBarePrs(text: string, defaultRepo = 'rows-backend'): string {
  if (typeof text !== 'string' || !text) return text;
  const masked = maskLinked(text);
  const url = (repo: string, n: string) => `[#${n}](https://github.com/ROWSHR/${repo}/pull/${n})`;
  let out = '', last = 0;
  for (const m of masked.matchAll(ANY_PR_RE)) {
    const i = m.index ?? 0;
    let rep: string;
    if (m[1] !== undefined) rep = m[1].toLowerCase() === 'pr' ? 'PR ' + url(defaultRepo, m[2]) : url(m[1], m[2]);
    else if (m[3] !== undefined) rep = 'PR ' + url(defaultRepo, m[3]);
    else {
      if (FINDING_BEFORE.test(masked.slice(Math.max(0, i - 24), i))) continue;
      rep = url(defaultRepo, m[4]);
    }
    out += text.slice(last, i) + rep;
    last = i + m[0].length;
  }
  return out + text.slice(last);
}

/** Ticket keys (ROWS-1234) and PR numbers this card already links via group or card_ref. */
export function ownRefKeys(d: Json): Set<string> {
  const keys = new Set<string>();
  const addTicket = (v: string) => keys.add(v.toUpperCase());
  const addPr = (v: string) => keys.add(v);
  const group = typeof d.group === 'string' ? d.group.trim() : '';
  let m = /^(?:ticket:)?(ROWS-\d+)$/i.exec(group);
  if (m) addTicket(m[1]);
  m = /^#(\d+)$/.exec(group);
  if (m) addPr(m[1]);
  m = /^([A-Za-z0-9._-]+)#(\d+)$/.exec(group);
  if (m) addPr(m[2]);
  const url = typeof d.card_ref === 'string' ? d.card_ref : typeof d.link === 'string' ? d.link : '';
  m = /linear\.app\/rows\/issue\/(ROWS-\d+)/i.exec(url);
  if (m) addTicket(m[1]);
  m = /github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/i.exec(url);
  if (m) addPr(m[1]);
  return keys;
}

/**
 * The refusal for bare ticket ids (ROWS-1234) and PR mentions (#2015, PR 2015, repo#2015) in text outside markdown links and URLs,
 * showing the link to write for each (PRs with a <repo> placeholder), prefixed with `field: ` when given; null when there are none.
 * Keys in ignore (the card's own ticket/PR) do not count.
 *
 * @example
 * ```ts
 * import { ticketLinkError } from './ticket-links.ts'
 * assert.equal(ticketLinkError('See ROWS-12', 'context'), 'context: link tickets as [ROWS-12](https://linear.app/rows/issue/ROWS-12)')
 * assert.equal(ticketLinkError('See ROWS-12', 'context', new Set(['ROWS-12'])), null)
 * ```
 */
export function ticketLinkError(text: string, field?: string, ignore?: Set<string>): string | null {
  const refs = bareRefs(text).filter((r) => !ignore || (!ignore.has(r.key) && !ignore.has(r.key.toUpperCase())));
  if (!refs.length) return null;
  const parts: string[] = [];
  const tickets = [...new Set(refs.filter((r) => r.kind === 'ticket').map((r) => r.key))];
  const prs = [...new Set(refs.filter((r) => r.kind === 'pr').map((r) => r.key))];
  if (tickets.length) {
    parts.push('link tickets as ' + tickets.map((k) => `[${k}](${LINEAR_ISSUE}/${k})`).join(' or '));
  }
  if (prs.length) {
    parts.push('link PRs as ' + prs.map((n) => `[#${n}](${GITHUB_PR}/${n})`).join(' or '));
  }
  return (field ? field + ': ' : '') + parts.join('. ');
}

function push(out: [string, string][], field: string, v: unknown): void {
  if (typeof v === 'string' && v) out.push([field, v]);
}

/** User-visible text on a card, for the write-time link check. Skips group, card_ref, ids. */
export function visibleFields(d: Json): [string, string][] {
  const out: [string, string][] = [];
  for (const k of ['title', 'text', 'context', 'question', 'what_happens_after', 'joke', 'draft', 'post_text', 'current_text'] as const) {
    push(out, k, d[k]);
  }
  const slack = d.slack && typeof d.slack === 'object' && !Array.isArray(d.slack) ? (d.slack as Json) : null;
  if (slack) push(out, 'slack.text', slack.text);
  const rec = d.recommendation && typeof d.recommendation === 'object' && !Array.isArray(d.recommendation) ? (d.recommendation as Json) : null;
  if (rec) push(out, 'recommendation.reason', rec.reason);
  const glance = d.glance && typeof d.glance === 'object' && !Array.isArray(d.glance) ? (d.glance as Json) : null;
  if (glance) {
    push(out, 'glance.asking', glance.asking);
    const ticket = glance.ticket && typeof glance.ticket === 'object' && !Array.isArray(glance.ticket) ? (glance.ticket as Json) : null;
    if (ticket) push(out, 'glance.ticket.summary', ticket.summary);
    if (Array.isArray(glance.outcomes)) {
      glance.outcomes.forEach((o, i) => {
        if (o && typeof o === 'object' && !Array.isArray(o)) push(out, `glance.outcomes[${i}].happens`, (o as Json).happens);
      });
    }
  }
  if (Array.isArray(d.details)) {
    d.details.forEach((x, i) => {
      if (typeof x === 'string') push(out, `details[${i}]`, x);
      else if (x && typeof x === 'object') {
        const block = x as Json;
        push(out, `details[${i}].label`, block.label);
        if (Array.isArray(block.items)) block.items.forEach((it, j) => push(out, `details[${i}].items[${j}]`, it));
      }
    });
  }
  if (Array.isArray(d.options)) {
    d.options.forEach((o, i) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return;
      const opt = o as Json;
      push(out, `options[${i}].label`, opt.label);
      push(out, `options[${i}].post_text`, opt.post_text);
      push(out, `options[${i}].summary`, opt.summary);
    });
  }
  const comment = d.answers_comment && typeof d.answers_comment === 'object' && !Array.isArray(d.answers_comment) ? (d.answers_comment as Json) : null;
  if (comment) push(out, 'answers_comment.body', comment.body);
  if (Array.isArray(d.post_comments)) {
    d.post_comments.forEach((c, i) => {
      if (!c || typeof c !== 'object' || Array.isArray(c)) return;
      const row = c as Json;
      push(out, `post_comments[${i}].body`, row.body);
      push(out, `post_comments[${i}].summary`, row.summary);
    });
  }
  return out;
}

/** Card text, including the GitHub and Slack text Eric reviews before Post / Send, gets bare ticket ids and PR numbers linked instead of refused.
 *  A bare PR number takes the card's own repo (group repo#N or card_ref), else rows-backend (Dec 1 2026: an Engineer raise was refused for a bare #2035). */
export function linkCardRefs(d: Json): void {
  const groupRepo = typeof d.group === 'string' ? /^([A-Za-z0-9._-]+)#\d+$/.exec(d.group.trim())?.[1] : undefined;
  const repo = refRepo(typeof d.card_ref === 'string' ? d.card_ref : typeof d.link === 'string' ? d.link : '') ?? groupRepo ?? 'rows-backend';
  const set = (o: Json, k: string) => { if (typeof o[k] === 'string') o[k] = fix(o[k]); };
  const fix = (v: unknown) => (typeof v === 'string' && v ? linkBarePrs(linkBareTickets(v), repo) : v);
  const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
  for (const k of ['title', 'text', 'context', 'question', 'what_happens_after', 'joke']) set(d, k);
  const rec = obj(d.recommendation);
  if (rec) set(rec, 'reason');
  const glance = obj(d.glance);
  if (glance) {
    set(glance, 'asking');
    const t = obj(glance.ticket);
    if (t) set(t, 'summary');
    if (Array.isArray(glance.outcomes)) for (const o of glance.outcomes) { const r = obj(o); if (r) set(r, 'happens'); }
  }
  if (Array.isArray(d.details)) {
    d.details = d.details.map((x) => {
      if (typeof x === 'string') return fix(x);
      const b = obj(x);
      if (b) { set(b, 'label'); if (Array.isArray(b.items)) b.items = b.items.map(fix); }
      return x;
    });
  }
  if (Array.isArray(d.options)) for (const o of d.options) { const r = obj(o); if (r) { set(r, 'label'); set(r, 'summary'); set(r, 'post_text'); } }
  // GitHub comment text Eric posts with one tap: a markdown link renders the same as GitHub's own #N autolink, so it is linked,
  // not refused (Engineer build refused ticket_link for a bare #2091 in options[0].post_text on rows-backend#2378, Dec 10 2026 12:44 PM ET).
  set(d, 'post_text');
  // The quoted review comment a reply answers is someone else's GitHub text shown on the card, so it is linked too, not refused
  // (Engineer build refused ticket_link for a bare #1868 in answers_comment.body, Dec 10 2026 3:49 PM ET).
  const answered = obj(d.answers_comment);
  if (answered) set(answered, 'body');
  if (Array.isArray(d.post_comments)) for (const c of d.post_comments) { const r = obj(c); if (r) { set(r, 'body'); set(r, 'summary'); } }
  // Slack draft text is linked the same way: Eric reviews it on the card before Send, and the rule wants links there anyway
  // (Engineer slack-draft refused ticket_link for bare ROWS-4404 / ROWS-4403 / #1821, Dec 2 2026 3:16 PM ET).
  const slack = obj(d.slack);
  if (slack) set(slack, 'text');
}

/**
 * ticketLinkError for each user-visible field of a card (visibleFields), ignoring the ticket/PR its group or card_ref already links
 * (except in slack.text, which is posted off the board). Returns the first refusal, or null. Raise runs linkCardRefs first, so this
 * only catches what that could not link.
 *
 * @example
 * ```ts
 * import { cardTicketLinkError } from './ticket-links.ts'
 * assert.equal(cardTicketLinkError({ group: 'ROWS-12', context: 'About ROWS-12' }), null)
 * assert.equal(cardTicketLinkError({ context: 'About #2015' }), 'context: link PRs as [#2015](https://github.com/ROWSHR/<repo>/pull/2015)')
 * ```
 */
export function cardTicketLinkError(d: Json): string | null {
  const own = ownRefKeys(d);
  for (const [field, text] of visibleFields(d)) {
    // Slack message text is posted off the board, so the card's own link does not count there.
    const e = ticketLinkError(text, field, field === 'slack.text' ? undefined : own);
    if (e) return e;
  }
  return null;
}
