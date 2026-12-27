import {
  AFTER_MIN_WORDS, BOT_ID_PREFIX, CONTEXT_MAX, CONTEXT_MIN_WORDS, GLANCE_SUMMARY_MAX, GLANCE_SUMMARY_MIN_WORDS, ID_RE, PARA_MAX, PRIORITIES,
  TIERS, TITLE_MAX, allRaiseProblems, isPriority, lintRaise, raiseShapeError } from './raise-core.ts';
import { raiseError, refusalCatalog, type RaiseError } from './card-errors.ts';
import { normalizeSlack } from './slack-draft.ts';
import { UNDO_PASS_YES } from './card-lifecycle.ts';

// Typed card builders (Eric, Dec 10 2026 10:20 AM ET: "move mechanical formatting, field construction and validation into deterministic code").
// The bot writes only the prose: title, context, question, option labels and what each one does, a recommendation, details. The builder fills
// every mechanical field from the records it is given (bot, PR / ticket, the sha the CLI reads from git): id, group, card_ref, sha, priority,
// tier, estimate, option ids, glance and what_happens_after. Then it preflights with the SAME lint `ab raise` runs (lintRaise + raiseShapeError,
// all problems at once), so a built card can fail only on its prose, never on structure. `ab build` and `ab schema` use it; ab raise is unchanged.

type Json = Record<string, any>;
// No 'push': push cards are retired (spec sec. 5); `ab build push` is refused as push_card_retired before it gets here.
export const BUILD_KINDS = ['undo-pass', 'decision', 'review', 'slack'] as const;
export type BuildKind = typeof BUILD_KINDS[number];
export type BuildOption = { id?: string; label: string; happens: string; post_text?: string };
/** What the bot writes. Everything else is filled. */
export type Prose = {
  title: string; context: string; question?: string;
  options?: BuildOption[]; what_happens_after?: string; recommendation?: { id: string; reason: string };
  details?: any[]; svg?: string; ticket_summary?: string; asking?: string; joke?: string; severity?: string;
  post_comments?: any[]; post_happens?: string; dont_happens?: string;
  slack?: { channel_id: string; channel: string; text: string; thread_ts?: string; permalink?: string };
  // A reply in a teammate's review thread (decision cards): the comment answered and the exact text to post. The raise lint
  // (post_approval_fields) requires both on any card that asks to post, reply, approve or 👍 on GitHub, so the builder must carry
  // them (Engineer:build refused unknown prose field answers_comment, Dec 10 2026 12:08 PM ET).
  answers_comment?: Json; post_text?: string | null; fix_sha?: string; current_text?: string;
  // One plain-English sentence saying what the feature does. Required on Engineer's decision cards; the builder puts it first in context
  // (Eric, Dec 21 2026 1:28 PM ET, card eggbot-bots-engineer-card-context-lint-how: "Add a one-line feature summary field").
  feature_summary?: string;
};
/** Authoritative records: given by flags or read by the CLI (sha from git in --worktree), never typed into the prose. */
export type Records = { bot: string; topic?: string; pr?: number; repo?: string; ticket?: string; sha?: string; priority?: string; id?: string; hunks?: UndoHunk[] };
/** One hunk the undo check flagged (revert-check --json files[].hunks[]): where it is, and the lines revert-check matches a pass by. */
export type UndoHunk = { path: string; lines: string; sample_lines: string[] };
export type Built = { ok: true; card: Json } | { ok: false; card: Json; errors: RaiseError[] };

const PROSE_KEYS = new Set(['title', 'context', 'question', 'options', 'what_happens_after', 'recommendation', 'details', 'svg', 'ticket_summary', 'asking', 'joke', 'severity', 'post_comments', 'post_happens', 'dont_happens', 'slack', 'answers_comment', 'post_text', 'fix_sha', 'current_text', 'feature_summary']);
// Triage the builder fills per kind: how Eric sorts the card and how long it takes him to answer.
const TRIAGE: Record<BuildKind, { tier: string; estimate: string }> = {
  'undo-pass': { tier: 'quick', estimate: '1 min' }, decision: { tier: 'decision', estimate: '2 min' }, review: { tier: 'quick', estimate: '2 min' }, slack: { tier: 'quick', estimate: '1 min' },
};
// The undo-pass card's fixed options. "Pass once and push" is the one-time pass itself: revert-check reads it back through
// `ab undo-pass <sha>` and lets exactly these hunks through on exactly this commit, so nobody edits revert-check for it.
const UNDO_PASS_OPTIONS = (sha: string, n: number): BuildOption[] => [
  { id: UNDO_PASS_YES, label: 'Pass once and push', happens: 'The undo check lets ' + (n === 1 ? 'this hunk' : 'these ' + n + ' hunks') + ' through on ' + sha.slice(0, 9) + ' only, then the commit is checked, stamped and pushed' },
  { id: 'hold', label: 'Hold', happens: 'Nothing is passed or pushed; the commit stays local' },
];
/**
 * The flagged hunks of a `revert-check --json` report, for an undo-pass card. The report must be for this exact commit (head_oid),
 * so the card can only name hunks the check really flagged on it. A file flagged as a whole (no hunks) is one entry, lines "whole file".
 * Either sha may be a prefix of the other (case-insensitive). An error when the report is for another commit or flags nothing.
 *
 * @example
 * ```ts
 * import { undoHunksOf } from './card-builders.ts'
 * const report = { head_oid: 'abcdef1234567890', files: [
 *   { path: 'app/A.php', hunks: [{ old_start: 10, old_count: 2, new_start: 10, new_count: 0, sample_lines: ['- $x = 1;'] }] },
 *   { path: 'app/B.php' },
 * ] }
 * assert.deepEqual(undoHunksOf(report, 'abcdef1'), { hunks: [
 *   { path: 'app/A.php', lines: '-10,2 +10,0', sample_lines: ['- $x = 1;'] },
 *   { path: 'app/B.php', lines: 'whole file', sample_lines: [] },
 * ] })
 * assert.match(undoHunksOf(report, '1234567').error, /^the revert-check report is for abcdef123, not 1234567/)
 * ```
 */
export function undoHunksOf(report: Json, sha: string): { hunks: UndoHunk[] } | { error: string } {
  const head = String(report?.head_oid ?? '');
  if (!head || !sha || (!head.toLowerCase().startsWith(sha.toLowerCase()) && !sha.toLowerCase().startsWith(head.toLowerCase()))) return { error: 'the revert-check report is for ' + (head.slice(0, 9) || 'no commit') + ', not ' + String(sha).slice(0, 9) };
  const hunks = (Array.isArray(report.files) ? report.files : []).flatMap((f: Json) => Array.isArray(f.hunks) && f.hunks.length
    ? f.hunks.map((h: Json) => ({ path: String(f.path), lines: '-' + h.old_start + ',' + h.old_count + ' +' + h.new_start + ',' + h.new_count, sample_lines: (h.sample_lines ?? []).map(String) }))
    : [{ path: String(f.path), lines: 'whole file', sample_lines: [] }]);
  return hunks.length ? { hunks } : { error: 'revert-check flagged nothing on ' + String(sha).slice(0, 9) + '; no undo pass is needed: push it' };
}

export const slug = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
// The recommendation may name an option by its id, its label, or a unique piece of either ("share" for share-one-load): the builder
// writes the option's real id, so the raise lint's "recommendation.id must be one of the options" only fires when the pick matches no
// option or more than one (Engineer's #2027 accrual-load card, refused bad_triage twice, Dec 10 2026 3:52 PM ET).
export function recommendedId(raw: string, prose: BuildOption[], opts: { id: string; label: string }[]): string {
  const want = slug(raw);
  if (!want || opts.some((o) => o.id === want)) return want;
  const byName = opts.filter((o, i) => slug(o.label) === want || slug(prose[i]?.id ?? '') === want);
  if (byName.length === 1) return byName[0].id;
  const part = opts.filter((o) => o.id.includes(want) || slug(o.label).includes(want));
  return part.length === 1 ? part[0].id : want;
}
const repoOf = (repo?: string) => (repo && repo.toLowerCase() !== 'rows-backend' ? repo : 'rows-backend');
const prRepo = (r: Records) => repoOf(r.repo);
/** The group a PR's cards and stamp use: "#2374" for rows-backend, "repo#N" for any other repo. */
export const prGroupOf = (pr: number, repo?: string): string => (repoOf(repo) === 'rows-backend' ? '#' + pr : repoOf(repo) + '#' + pr);

/** The card id: <bot prefix><pr-N | rows-N | bots>-<topic>, kebab, 81 chars or fewer. */
export function cardId(kind: BuildKind, r: Records): string {
  if (r.id) return r.id;
  const where = r.pr ? 'pr-' + r.pr : r.ticket ? slug(r.ticket) : 'bots';
  const id = slug((BOT_ID_PREFIX[r.bot] ?? '') + where + '-' + (slug(r.topic ?? '') || kind));
  return id.slice(0, 81).replace(/-+$/, '');
}

/**
 * The Slack draft card: one shape for `ab slack-draft` flags and `ab build slack`. The slack object goes through normalizeSlack (SLACK_PREFIX added);
 * title defaults to "Slack message to <channel>", priority to medium. Does not validate (ab raise's lint does).
 *
 * @example
 * ```ts
 * import { slackDraftCard } from './card-builders.ts'
 * const d = slackDraftCard({ id: 'planner-rows-1-slack', bot: 'Planner', why: 'Product owns the retry count.', group: 'ticket:ROWS-1', card_ref: 'ROWS-1',
 *   slack: { channel_id: 'C0123456789', channel: '#product', text: 'How many retries?' } })
 * assert.deepEqual([d.kind, d.title, d.question, d.priority], ['slack_draft', 'Slack message to #product', 'Send this message to #product?', 'medium'])
 * assert.ok(d.slack.text.endsWith('How many retries?'))
 * ```
 */
export function slackDraftCard(o: { id: string; bot: string; why: string; group: string; card_ref: string; title?: string; priority?: string; slack: Json }): Json {
  const slack = normalizeSlack(o.slack as any);
  const name = slack.channel;
  return {
    id: o.id, raised_by: o.bot, kind: 'slack_draft',
    title: o.title?.trim() || ('Slack message to ' + name).slice(0, TITLE_MAX),
    context: o.why,
    question: 'Send this message to ' + name + '?',
    what_happens_after: 'If you send, the board posts this text (with your edits) to Slack as you, once, and tells ' + o.bot + ". If you don't, nothing is posted.",
    priority: o.priority ?? 'medium',
    group: o.group, card_ref: o.card_ref, options: [], slack,
  };
}

/** Engineer's decision cards need feature_summary: one line, one sentence, not a quote or "Bottom line". Returns the sentence or an error. */
function featureSummaryOf(prose: Prose): { summary?: string; error?: string } {
  const v = prose.feature_summary;
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return { error: 'feature_summary is required on Engineer decision cards: one plain-English sentence saying what the feature does (the builder puts it first in context)' };
  if (typeof v !== 'string') return { error: 'feature_summary must be a string: one plain-English sentence saying what the feature does' };
  const t = v.trim();
  if (/\n/.test(t)) return { error: 'feature_summary must be one line: one plain-English sentence saying what the feature does' };
  if (/^>/.test(t) || /^\**bottom line/i.test(t)) return { error: 'feature_summary must be your own plain-English sentence saying what the feature does, not a quote or "Bottom line"' };
  return { summary: t };
}
const withSummary = (summary: string, context: unknown) => {
  const c = typeof context === 'string' ? context : '';
  const lead = /[.!?]$/.test(summary) ? summary : summary + '.';
  return c.trimStart().startsWith(summary) ? c : lead + (c.trim() ? '\n\n' + c : '');
};

/**
 * Builds the full card from prose + records, then preflights it with the raise lint. Never drops prose: unknown prose keys are errors.
 * Fills id (cardId), raised_by, group and card_ref (from pr/repo or ticket, else group "bots"), priority (medium), tier, estimate, sha,
 * option ids, glance and what_happens_after; review cards get Post / Don't post outcomes; undo-pass cards get their fixed question,
 * options and flagged-hunk details; Engineer decision cards need feature_summary, which leads the context. Returns {ok: true, card}
 * (the linted, normalised copy) or {ok: false, card, errors} with every problem found (lintRaise + allRaiseProblems, or raiseShapeError). Pure.
 *
 * @example
 * ```ts
 * import { buildCard } from './card-builders.ts'
 * const b: any = buildCard('decision', { title: 'Vendor sync retry', context: 'x', extra: 1 } as any, { bot: 'QA', pr: 12, topic: 'retry' })
 * assert.equal(b.ok, false)
 * assert.equal(b.card.id, 'qa-pr-12-retry')
 * assert.equal(b.card.card_ref, 'https://github.com/ROWSHR/rows-backend/pull/12')
 * assert.ok(b.errors.some((e: any) => e.code === 'unknown_field'))
 * ```
 */
export function buildCard(kind: BuildKind, prose: Prose, r: Records): Built {
  const errors: RaiseError[] = [];
  for (const k of Object.keys(prose ?? {})) if (!PROSE_KEYS.has(k)) errors.push(raiseError('unknown_field', 'unknown prose field ' + k + ' (the builder fills it, or ab schema ' + kind + ' lists the prose fields)'));
  if (r.priority !== undefined && !isPriority(r.priority)) errors.push(raiseError('bad_priority', 'priority must be ' + PRIORITIES.join(', ')));
  const group = r.pr ? prGroupOf(r.pr, r.repo) : r.ticket ? r.ticket.toUpperCase() : 'bots';
  const card_ref = r.pr ? 'https://github.com/ROWSHR/' + prRepo(r) + '/pull/' + r.pr : r.ticket ? 'https://linear.app/rows/issue/' + r.ticket.toUpperCase() : undefined;
  const id = cardId(kind, r);
  let card: Json;
  if (kind === 'slack') {
    if (!prose.slack) errors.push(raiseError('bad_slack_draft', 'slack is required: {channel_id, channel, text, thread_ts?, permalink?}'));
    card = slackDraftCard({ id, bot: r.bot, why: prose.context, group, card_ref: card_ref ?? '', title: prose.title, priority: r.priority, slack: prose.slack ?? {} });
    if (!card_ref) delete card.card_ref;
  } else {
    const undo = kind === 'undo-pass';
    let featureSummary: string | undefined;
    if (kind === 'decision' && r.bot === 'Engineer') {
      const fs = featureSummaryOf(prose);
      if (fs.error) errors.push(raiseError('missing_feature_summary', fs.error)); else featureSummary = fs.summary;
    } else if (prose.feature_summary !== undefined && kind !== 'decision') errors.push(raiseError('unknown_field', 'feature_summary is only for decision cards'));
    else if (typeof prose.feature_summary === 'string' && prose.feature_summary.trim()) featureSummary = prose.feature_summary.trim();
    if (undo && !r.sha) errors.push(raiseError('bad_triage', kind + ' cards need the commit: pass --worktree <path> (the builder reads HEAD) or --sha'));
    if ((kind === 'review' || undo) && !r.pr) errors.push(raiseError('missing_group', kind + ' cards need --pr N'));
    if (undo && !r.hunks?.length) errors.push(raiseError('bad_triage', 'undo-pass cards need the flagged hunks: pass --worktree <path> (the builder runs revert-check --json there) or --flagged <revert-check --json file>'));
    if (undo && (prose.options || prose.question || prose.recommendation)) errors.push(raiseError('unknown_field', 'undo-pass cards have a fixed question and options (Pass once and push / Hold); write only title, context and details'));
    const options: BuildOption[] = kind === 'review' ? [] : undo ? (r.sha ? UNDO_PASS_OPTIONS(r.sha, r.hunks?.length ?? 0) : []) : (prose.options ?? []);
    const opts = options.map((o) => ({ id: o.id ? slug(o.id) : slug(o.label).slice(0, 40), label: o.label, happens: o.happens, ...(typeof o.post_text === 'string' ? { post_text: o.post_text } : {}) }));
    // A reply card (answers_comment + post_text, no options) is a Post / Don't post card like a review: it needs no options, so the builder
    // fills its outcomes and what_happens_after the same way (Engineer's #2519 reply card refused twice for glance.outcomes, Dec 18 2026).
    const reply = kind === 'decision' && !opts.length && prose.answers_comment !== undefined && prose.post_text !== undefined;
    const outcomes = kind === 'review'
      ? [{ id: 'post', happens: prose.post_happens ?? 'Each comment goes to the PR as written' }, { id: 'dont', happens: prose.dont_happens ?? 'Nothing is posted' }]
      : reply ? [{ id: 'post', happens: prose.post_happens ?? 'The reply above is posted on the review thread' }, { id: 'dont', happens: prose.dont_happens ?? 'Nothing is posted' }]
      : opts.map((o) => ({ id: o.id, happens: o.happens }));
    const after = prose.what_happens_after ?? (kind === 'review'
      ? 'Post sends the comments to the PR as written. Don\'t post drops them.'
      : reply ? 'Post sends the reply above to the review thread as written. Don\'t post drops it.'
      : opts.map((o) => 'If you pick "' + o.label + '": ' + String(o.happens ?? '').replace(/[.\s]+$/, '') + '.').join(' '));
    const n = r.hunks?.length ?? 0;
    const question = undo
      ? (r.sha && r.pr ? 'Let the undo check pass ' + (n === 1 ? 'this hunk' : 'these ' + n + ' hunks') + ' once and push ' + r.sha.slice(0, 9) + ' to [#' + r.pr + '](' + card_ref + ')?' : undefined)
      : prose.question;
    // The hunks Eric is passing, listed on the card (details), and kept whole in undo_pass for revert-check to match.
    const details = undo && n ? [...(prose.details ?? []), { label: 'Flagged hunks', items: r.hunks!.map((h) => h.path + ' (' + (h.lines === 'whole file' ? 'whole file' : 'lines ' + h.lines) + ')') }] : prose.details;
    card = {
      id, title: prose.title, raised_by: r.bot, ...(undo ? { kind: 'undo_pass' } : {}), group, ...(card_ref ? { card_ref } : {}), priority: r.priority ?? 'medium',
      tier: TRIAGE[kind].tier, estimate: TRIAGE[kind].estimate, ...(r.sha ? { sha: r.sha } : {}),
      context: featureSummary ? withSummary(featureSummary, prose.context) : prose.context, question, ...(details ? { details } : {}), what_happens_after: after,
      options: opts.map(({ id: oid, label, post_text }) => ({ id: oid, label, ...(post_text !== undefined ? { post_text } : {}) })),
      ...(prose.answers_comment !== undefined ? { answers_comment: prose.answers_comment } : {}),
      ...(prose.post_text !== undefined ? { post_text: prose.post_text } : {}), ...(prose.fix_sha !== undefined ? { fix_sha: prose.fix_sha } : {}), ...(prose.current_text !== undefined ? { current_text: prose.current_text } : {}),
      ...(prose.recommendation ? { recommendation: { id: recommendedId(prose.recommendation.id, options, opts), reason: prose.recommendation.reason } } : {}),
      ...(prose.svg ? { svg: prose.svg } : {}), ...(prose.joke ? { joke: prose.joke } : {}), ...(prose.severity ? { severity: prose.severity } : {}),
      ...(kind === 'review' ? { post_comments: prose.post_comments ?? [] } : {}),
      ...(undo && r.pr ? { undo_pass: { pr: r.pr, hunks: r.hunks ?? [] } } : {}),
      glance: {
        ...(r.ticket ? { ticket: { id: r.ticket.toUpperCase(), summary: prose.ticket_summary ?? '' } } : {}),
        asking: prose.asking ?? question ?? '', outcomes,
        ...(r.pr ? { pr: { number: r.pr, link: card_ref } } : {}),
      },
    };
  }
  // Preflight: the same lint the raise runs, on a copy, every problem at once.
  const probe = structuredClone(card);
  const lint = lintRaise(probe, kind === 'slack' ? 'slack-draft' : 'raise');
  if (lint) {
    for (const [code, msg] of allRaiseProblems(card)) errors.push(raiseError(code, msg));
    if (!errors.some((e) => e.code === lint.rule)) errors.push(raiseError(lint.rule ?? 'usage_build', lint.msg.split('\nab: ')[0]));
  } else {
    const shape = raiseShapeError(probe, 'build');
    if (shape) errors.push(raiseError(shape.rule, shape.msg));
  }
  return errors.length ? { ok: false, card, errors: dedupe(errors) } : { ok: true, card: probe };
}
const dedupe = (es: RaiseError[]) => es.filter((e, i) => es.findIndex((x) => x.code === e.code && x.message === e.message) === i);

// ---- the one card schema: generated from the validator's constants and the builders, so it cannot drift ----

const EXAMPLES: Record<BuildKind, { prose: Prose; records: Records }> = {
  'undo-pass': {
    records: { bot: 'Engineer', pr: 1234, ticket: 'ROWS-1000', topic: 'undo-pass', sha: 'a1b2c3d4e5', hunks: [{ path: 'app/Services/VendorSync.php', lines: '-40,3 +40,5', sample_lines: ['-         $page = $this->fetch($cursor);'] }] },
    prose: {
      title: 'Vendor sync fix needs a one-time undo pass',
      context: 'The undo check flagged the old single fetch call, which the retry fix replaces on purpose. Nothing else on the branch is flagged.',
      ticket_summary: 'Nightly vendor sync stops after one failed page',
    },
  },
  decision: {
    records: { bot: 'Engineer', ticket: 'ROWS-1000', topic: 'retry-count' },
    prose: {
      title: 'How many times the vendor sync retries',
      feature_summary: 'The nightly vendor sync retries a failed page before it gives up.',
      context: 'The nightly vendor sync can retry a failed page. More retries finish more syncs but make a bad night run longer.',
      question: 'How many times should the nightly vendor sync retry a failed page?',
      options: [{ label: 'Twice', happens: 'The sync retries twice and then skips the page' }, { label: 'Five times', happens: 'The sync retries five times and then skips the page' }],
      recommendation: { id: 'twice', reason: 'Two retries cover the short outages seen so far.' },
      ticket_summary: 'Nightly vendor sync stops after one failed page',
    },
  },
  review: {
    records: { bot: 'QA', pr: 1234, topic: 'drafts', sha: 'a1b2c3d4e5' },
    prose: {
      title: 'Vendor sync: one missing test',
      context: 'The vendor sync change retries a failed page, but no test covers the case where every retry fails.',
      question: 'Post the missing-test comment on [#1234](https://github.com/ROWSHR/rows-backend/pull/1234)?',
      post_comments: [{ n: 1, label: '#1 Missing all-fail test', path: 'tests/Unit/VendorSyncTest.php', line: 40, body: 'Could we add a test where every retry fails?', context: 'Only the retry-then-success path is tested today.', severity: 'medium' }],
    },
  },
  slack: {
    records: { bot: 'Planner', ticket: 'ROWS-1000', topic: 'ask-retry-count' },
    prose: {
      title: 'Ask product about the sync retry count',
      context: 'Product owns how long the nightly vendor sync may run, so the retry count is their call before the fix ships.',
      slack: { channel_id: 'C0123456789', channel: '#product', text: 'How many times should the nightly vendor sync retry a failed page?' },
    },
  },
};
export const exampleOf = (kind: BuildKind) => buildCard(kind, EXAMPLES[kind].prose, EXAMPLES[kind].records);

/**
 * The card contract ("docblock") printed by `ab brief <item> --bot <name>` and `ab schema`, so a bot sees the exact limits right before it
 * raises a card without running `ab rules --full` (Eric, Dec 21 2026: bots should follow the rules deterministically, and it should not be hard).
 * Returns the lines; the limits come from the raise validator's constants.
 *
 * @example
 * ```ts
 * import { cardContract } from './card-builders.ts'
 * const lines = cardContract()
 * assert.equal(lines[0], 'CARD CONTRACT (the raise rules, checked the same way by ab build and ab raise)')
 * assert.match(lines[1], /^  title: \d+ characters or fewer$/)
 * ```
 */
export const cardContract = (): string[] => [
  'CARD CONTRACT (the raise rules, checked the same way by ab build and ab raise)',
  '  title: ' + TITLE_MAX + ' characters or fewer',
  '  context: ' + CONTEXT_MAX + ' prose characters or fewer; paragraphs: ' + PARA_MAX + ' characters or fewer each (long prose is split at sentence ends)',
  '  quoted lines (starting with >) and fenced code blocks do not count toward the context or paragraph limits',
  '  engineer-prc-* cards: quote the reviewer comment as a blockquote (>) and show a code block or a Today: / Proposed: pair',
  "  free pre-flight, no strike and no wake: ab build <kind> --bot <name> ... --check < prose.json   or   ab raise --bot <name> --check '<json>'",
  '  Planner: a generic plan card (planner-<ticket>-plan, "OK, send to QA then Engineer" + changes) on a ticket whose intake Eric approved is not raised; the board sends the plan straight to QA and exits 0. Add --changed (or --force-card) when the plan changed or needs his call.',
  '  a card id is never blocked: fix the listed errors and raise it again; only the exact same refused payload is refused again (identical_resubmit)',
];

/**
 * `ab schema [kind]` as data: the limits from the validator's constants, the prose the bot writes, and a built example that passes lint.
 * Keys: limits, required, exit_codes, refusals, kinds (one entry per BUILD_KINDS kind, or only `kind`).
 *
 * @example
 * ```ts
 * import { cardSchema } from './card-builders.ts'
 * const s = cardSchema('slack')
 * assert.deepEqual(Object.keys(s.kinds), ['slack'])
 * assert.equal(s.kinds.slack.example.card.kind, 'slack_draft')
 * assert.ok(s.required.includes('raised_by'))
 * ```
 */
export function cardSchema(kind?: BuildKind): Json {
  const limits = {
    title: 'one line, ' + TITLE_MAX + ' characters or fewer, at least two plain words besides ids',
    context: CONTEXT_MAX + ' visible prose characters or fewer (quoted lines starting with > and fenced code blocks are not counted), at least ' + CONTEXT_MIN_WORDS + ' plain words besides ids; paragraphs over ' + PARA_MAX + ' are split at sentence ends, then at clause breaks',
    paragraphs: 'question, what_happens_after, recommendation.reason, glance.asking and glance outcomes are split at sentence ends too; a sentence over ' + PARA_MAX + ' is split at its clause breaks (; : — –), and only one with no such break is refused. Option labels are never split',
    question: 'names the thing in plain words (no "it", no bare "this PR" / "the ticket")',
    what_happens_after: 'at least ' + AFTER_MIN_WORDS + ' plain words (built from the options when left out)',
    priority: PRIORITIES.join(' | ') + ' (filled: medium)', tier: TIERS.join(' | ') + ' (filled per kind)',
    'glance.ticket': '{id, summary} (not {ticket: {id, summary}}); summary is one line, ' + GLANCE_SUMMARY_MAX + ' characters or fewer, at least ' + GLANCE_SUMMARY_MIN_WORDS + ' plain words (ticket cards)',
    raised_by: 'required: which bot wrote the card. Filled from --bot, else AGENT_BOT, else the id prefix (engineer-, qa-, planner-, eggbot-, grok-); refused (no_bot, nothing written) only when none says',
    id: 'filled: <bot prefix><pr-N | rows-N | bots>-<topic>, ' + String(ID_RE),
    links: 'ticket and PR mentions in text are markdown links',
    fix_replies: 'a reply to a reviewer that says the fix is done (Done, Fixed, Addressed, pushed) needs fix_sha (the commit; on a post_comments finding, post_comments[i].fix_sha), or {commit} in the text when the fix is not built yet. The board never posts it until that commit is on the PR branch on GitHub, then posts it by itself with "Fixed in <sha>". After you push, run ab fix-sha <card id> <sha> [--finding N]',
    resolve_threads: 'a reply in a review thread on one of Eric\'s own PRs resolves the thread once it posts; set answers_comment.resolve (or post_comments[i].resolve) to false only when the reply asks the reviewer a question. A teammate\'s thread is never resolved',
    options: 'at least two, unique ids, none preselected, no bulk accept (or free text: allowCustom true and no options); glance outcomes cover every option; an option may set hands_to (another bot) so that a plain pick of it goes straight to the bot that does the work, not back to you',
  };
  const kinds = kind ? [kind] : [...BUILD_KINDS];
  return {
    limits,
    required: ['id', 'raised_by', 'title', 'context', 'question', 'what_happens_after', 'priority', 'options (or allowCustom)'],
    exit_codes: { 0: 'posted', 2: 'fix every listed error in ONE retry; the second refusal of the same card (or the same say, reply, note or build) wakes Grok Bot, logs it in the activity log; later failing tries still print their own errors, and the card id is never blocked', 4: 'terminal: do not retry or re-ask under another id (answered / cleared / archived / duplicate)' },
    refusals: refusalCatalog(),
    kinds: Object.fromEntries(kinds.map((k) => [k, { prose: proseFields(k), filled: filledFields(k), triage: TRIAGE[k], example: { prose: EXAMPLES[k].prose, records: EXAMPLES[k].records, card: exampleOf(k).card } }])),
  };
}
const proseFields = (k: BuildKind) => k === 'slack' ? ['title', 'context (why)', 'slack {channel_id, channel, text, thread_ts?, permalink?}']
  : k === 'review' ? ['title', 'context', 'question', 'post_comments', 'post_happens?', 'dont_happens?', 'ticket_summary (ticket cards)']
  : k === 'undo-pass' ? ['title', 'context (why the flagged hunks are on purpose)', 'ticket_summary (ticket cards)', 'details? (the flagged hunks are listed for you)']
  : ['title', 'context', 'question', 'options [{label, happens, id?}] (2 or more)', 'recommendation? {id, reason}', 'details?', 'svg? (flows and timelines)', 'ticket_summary (ticket cards)', 'feature_summary (required on Engineer decision cards: one plain-English sentence saying what the feature does; the builder puts it first in context, before any quote or Bottom line)', 'answers_comment? {author, pr, repo?, path?, line?, severity?, url, body, resolve? (false keeps the thread open for a question)} + post_text? + fix_sha? (reply in a review thread; a reply that says "fixed" needs fix_sha, a pushed commit; options may carry post_text for a new top-level PR comment)', 'current_text? (editing a posted comment)'];
const filledFields = (k: BuildKind) => k === 'slack' ? ['id', 'raised_by', 'kind', 'question', 'what_happens_after', 'priority', 'group', 'card_ref']
  : k === 'undo-pass' ? ['id', 'raised_by', 'kind', 'group', 'card_ref', 'priority', 'tier', 'estimate', 'sha', 'question', 'options (Pass once and push / Hold)', 'details (flagged hunks)', 'undo_pass', 'glance', 'what_happens_after']
  : ['id', 'raised_by', 'group', 'card_ref', 'priority', 'tier', 'estimate', ...(k === 'decision' ? [] : ['sha']), 'option ids', 'glance', 'what_happens_after'];
