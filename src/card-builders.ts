import {
  AFTER_MIN_WORDS, BOT_ID_PREFIX, CONTEXT_MAX, CONTEXT_MIN_WORDS, GLANCE_SUMMARY_MAX, GLANCE_SUMMARY_MIN_WORDS, ID_RE, PARA_MAX, PRIORITIES,
  TIERS, TITLE_MAX, allRaiseProblems, isPriority, lintRaise, raiseShapeError,
} from './raise-core.ts';
import { raiseError, refusalCatalog, type RaiseError } from './card-errors.ts';
import { normalizeSlack } from './slack-draft.ts';
import { UNDO_PASS_YES } from './card-lifecycle.ts';

// Typed card builders (Eric, Dec 10 2026 10:20 AM ET: "move mechanical formatting, field construction and validation into deterministic code").
// The bot writes only the prose: title, context, question, option labels and what each one does, a recommendation, details. The builder fills
// every mechanical field from the records it is given (bot, PR / ticket, the sha the CLI reads from git): id, group, card_ref, sha, priority,
// tier, estimate, option ids, glance and what_happens_after. Then it preflights with the SAME lint `ab raise` runs (lintRaise + raiseShapeError,
// all problems at once), so a built card can fail only on its prose, never on structure. `ab build` and `ab schema` use it; ab raise is unchanged.

type Json = Record<string, any>;
export const BUILD_KINDS = ['push', 'undo-pass', 'decision', 'review', 'slack'] as const;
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
};
/** Authoritative records: given by flags or read by the CLI (sha from git in --worktree), never typed into the prose. */
export type Records = { bot: string; topic?: string; pr?: number; repo?: string; ticket?: string; sha?: string; priority?: string; id?: string; hunks?: UndoHunk[] };
/** One hunk the undo check flagged (revert-check --json files[].hunks[]): where it is, and the lines revert-check matches a pass by. */
export type UndoHunk = { path: string; lines: string; sample_lines: string[] };
export type Built = { ok: true; card: Json } | { ok: false; card: Json; errors: RaiseError[] };

const PROSE_KEYS = new Set(['title', 'context', 'question', 'options', 'what_happens_after', 'recommendation', 'details', 'svg', 'ticket_summary', 'asking', 'joke', 'severity', 'post_comments', 'post_happens', 'dont_happens', 'slack', 'answers_comment', 'post_text', 'fix_sha', 'current_text']);
// Triage the builder fills per kind: how Eric sorts the card and how long it takes him to answer.
const TRIAGE: Record<BuildKind, { tier: string; estimate: string }> = {
  push: { tier: 'quick', estimate: '1 min' }, 'undo-pass': { tier: 'quick', estimate: '1 min' }, decision: { tier: 'decision', estimate: '2 min' }, review: { tier: 'quick', estimate: '2 min' }, slack: { tier: 'quick', estimate: '1 min' },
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
 */
export function undoHunksOf(report: Json, sha: string): { hunks: UndoHunk[] } | { error: string } {
  const head = String(report?.head_oid ?? '');
  if (!head || !sha || (!head.toLowerCase().startsWith(sha.toLowerCase()) && !sha.toLowerCase().startsWith(head.toLowerCase()))) return { error: 'the revert-check report is for ' + (head.slice(0, 9) || 'no commit') + ', not ' + String(sha).slice(0, 9) };
  const hunks = (Array.isArray(report.files) ? report.files : []).flatMap((f: Json) => Array.isArray(f.hunks) && f.hunks.length
    ? f.hunks.map((h: Json) => ({ path: String(f.path), lines: '-' + h.old_start + ',' + h.old_count + ' +' + h.new_start + ',' + h.new_count, sample_lines: (h.sample_lines ?? []).map(String) }))
    : [{ path: String(f.path), lines: 'whole file', sample_lines: [] }]);
  return hunks.length ? { hunks } : { error: 'revert-check flagged nothing on ' + String(sha).slice(0, 9) + '; raise a push card instead' };
}
const PUSH_OPTIONS = (sha: string): BuildOption[] => [
  { id: 'push', label: 'Push ' + sha.slice(0, 9), happens: sha.slice(0, 9) + ' is pushed and CI runs on it' },
  { id: 'hold', label: "Don't push", happens: 'Nothing is pushed; the commit stays local' },
];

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

/** The Slack draft card: one shape for `ab slack-draft` flags and `ab build slack`. */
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

/** Builds the full card from prose + records, then preflights it with the raise lint. Never drops prose: unknown prose keys are errors. */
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
    if ((kind === 'push' || undo) && !r.sha) errors.push(raiseError('bad_triage', kind + ' cards need the commit: pass --worktree <path> (the builder reads HEAD) or --sha'));
    if ((kind === 'push' || kind === 'review' || undo) && !r.pr) errors.push(raiseError('missing_group', kind + ' cards need --pr N'));
    if (undo && !r.hunks?.length) errors.push(raiseError('bad_triage', 'undo-pass cards need the flagged hunks: pass --worktree <path> (the builder runs revert-check --json there) or --flagged <revert-check --json file>'));
    if (undo && (prose.options || prose.question || prose.recommendation)) errors.push(raiseError('unknown_field', 'undo-pass cards have a fixed question and options (Pass once and push / Hold); write only title, context and details'));
    const options: BuildOption[] = kind === 'review' ? [] : undo ? (r.sha ? UNDO_PASS_OPTIONS(r.sha, r.hunks?.length ?? 0) : []) : (prose.options ?? (kind === 'push' && r.sha ? PUSH_OPTIONS(r.sha) : []));
    const opts = options.map((o) => ({ id: o.id ? slug(o.id) : slug(o.label).slice(0, 40), label: o.label, happens: o.happens, ...(typeof o.post_text === 'string' ? { post_text: o.post_text } : {}) }));
    const outcomes = kind === 'review'
      ? [{ id: 'post', happens: prose.post_happens ?? 'Each comment goes to the PR as written' }, { id: 'dont', happens: prose.dont_happens ?? 'Nothing is posted' }]
      : opts.map((o) => ({ id: o.id, happens: o.happens }));
    const after = prose.what_happens_after ?? (kind === 'review'
      ? 'Post sends the comments to the PR as written. Don\'t post drops them.'
      : opts.map((o) => 'If you pick "' + o.label + '": ' + String(o.happens ?? '').replace(/[.\s]+$/, '') + '.').join(' '));
    const n = r.hunks?.length ?? 0;
    const question = undo
      ? (r.sha && r.pr ? 'Let the undo check pass ' + (n === 1 ? 'this hunk' : 'these ' + n + ' hunks') + ' once and push ' + r.sha.slice(0, 9) + ' to [#' + r.pr + '](' + card_ref + ')?' : undefined)
      : prose.question ?? (kind === 'push' && r.sha && r.pr ? 'Push ' + r.sha.slice(0, 9) + ' to [#' + r.pr + '](' + card_ref + ')?' : undefined);
    // The hunks Eric is passing, listed on the card (details), and kept whole in undo_pass for revert-check to match.
    const details = undo && n ? [...(prose.details ?? []), { label: 'Flagged hunks', items: r.hunks!.map((h) => h.path + ' (' + (h.lines === 'whole file' ? 'whole file' : 'lines ' + h.lines) + ')') }] : prose.details;
    card = {
      id, title: prose.title, raised_by: r.bot, ...(undo ? { kind: 'undo_pass' } : {}), group, ...(card_ref ? { card_ref } : {}), priority: r.priority ?? 'medium',
      tier: TRIAGE[kind].tier, estimate: TRIAGE[kind].estimate, ...(r.sha ? { sha: r.sha } : {}),
      context: prose.context, question, ...(details ? { details } : {}), what_happens_after: after,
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
  push: {
    records: { bot: 'Engineer', pr: 1234, ticket: 'ROWS-1000', topic: 'vendor-sync-fix', sha: 'a1b2c3d4e5' },
    prose: {
      title: 'Vendor sync retry fix ready to push',
      context: 'The nightly vendor sync stopped after one failed page. The fix retries that page twice and then moves on, and a new test covers it.',
      ticket_summary: 'Nightly vendor sync stops after one failed page',
    },
  },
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

/** `ab schema [kind]` as data: the limits from the validator's constants, the prose the bot writes, and a built example that passes lint. */
export function cardSchema(kind?: BuildKind): Json {
  const limits = {
    title: 'one line, ' + TITLE_MAX + ' characters or fewer, at least two plain words besides ids',
    context: CONTEXT_MAX + ' visible characters or fewer, at least ' + CONTEXT_MIN_WORDS + ' plain words besides ids; paragraphs over ' + PARA_MAX + ' are split at sentence ends, then at clause breaks',
    paragraphs: 'question, what_happens_after, recommendation.reason, glance.asking and glance outcomes are split at sentence ends too; a sentence over ' + PARA_MAX + ' is split at its clause breaks (; : — –), and only one with no such break is refused. Option labels are never split',
    question: 'names the thing in plain words (no "it", no bare "this PR" / "the ticket")',
    what_happens_after: 'at least ' + AFTER_MIN_WORDS + ' plain words (built from the options when left out)',
    priority: PRIORITIES.join(' | ') + ' (filled: medium)', tier: TIERS.join(' | ') + ' (filled per kind)',
    'glance.ticket': '{id, summary} (not {ticket: {id, summary}}); summary is one line, ' + GLANCE_SUMMARY_MAX + ' characters or fewer, at least ' + GLANCE_SUMMARY_MIN_WORDS + ' plain words (ticket cards)',
    raised_by: 'required: which bot wrote the card. Filled from --bot, else AGENT_BOT, else the id prefix (engineer-, qa-, planner-, eggbot-, grok-); refused (no_bot, nothing written) only when none says',
    id: 'filled: <bot prefix><pr-N | rows-N | bots>-<topic>, ' + String(ID_RE),
    links: 'ticket and PR mentions in text are markdown links',
    fix_replies: 'a reply to a reviewer that says the fix is done (Done, Fixed, Addressed, pushed) needs fix_sha (the commit; on a post_comments finding, post_comments[i].fix_sha), or {commit} in the text when the fix is not built yet. The board never posts it until that commit is on the PR branch on GitHub, then posts it by itself with "Fixed in <sha>". After you push, run ab fix-sha <card id> <sha> [--finding N]',
    options: 'at least two, unique ids, none preselected, no bulk accept (or free text: allowCustom true and no options); glance outcomes cover every option',
  };
  const kinds = kind ? [kind] : [...BUILD_KINDS];
  return {
    limits,
    required: ['id', 'raised_by', 'title', 'context', 'question', 'what_happens_after', 'priority', 'options (or allowCustom)'],
    exit_codes: { 0: 'posted', 2: 'fix every listed error in ONE retry; the second refusal of the same card (or the same say, reply, note or build) wakes Grok Bot, posts Eric a short notice and blocks it', 4: 'terminal: do not retry or re-ask under another id (blocked after its one correction, or answered / cleared / archived / duplicate)' },
    refusals: refusalCatalog(),
    kinds: Object.fromEntries(kinds.map((k) => [k, { prose: proseFields(k), filled: filledFields(k), triage: TRIAGE[k], example: { prose: EXAMPLES[k].prose, records: EXAMPLES[k].records, card: exampleOf(k).card } }])),
  };
}
const proseFields = (k: BuildKind) => k === 'slack' ? ['title', 'context (why)', 'slack {channel_id, channel, text, thread_ts?, permalink?}']
  : k === 'review' ? ['title', 'context', 'question', 'post_comments', 'post_happens?', 'dont_happens?', 'ticket_summary (ticket cards)']
  : k === 'undo-pass' ? ['title', 'context (why the flagged hunks are on purpose)', 'ticket_summary (ticket cards)', 'details? (the flagged hunks are listed for you)']
  : k === 'push' ? ['title', 'context', 'ticket_summary (ticket cards)', 'question?', 'options? (default Push / Don\'t push)', 'details?', 'svg?']
  : ['title', 'context', 'question', 'options [{label, happens, id?}] (2 or more)', 'recommendation? {id, reason}', 'details?', 'svg? (flows and timelines)', 'ticket_summary (ticket cards)', 'answers_comment? {author, pr, repo?, path?, line?, severity?, url, body} + post_text? + fix_sha? (reply in a review thread; a reply that says "fixed" needs fix_sha, a pushed commit; options may carry post_text for a new top-level PR comment)', 'current_text? (editing a posted comment)'];
const filledFields = (k: BuildKind) => k === 'slack' ? ['id', 'raised_by', 'kind', 'question', 'what_happens_after', 'priority', 'group', 'card_ref']
  : k === 'undo-pass' ? ['id', 'raised_by', 'kind', 'group', 'card_ref', 'priority', 'tier', 'estimate', 'sha', 'question', 'options (Pass once and push / Hold)', 'details (flagged hunks)', 'undo_pass', 'glance', 'what_happens_after']
  : ['id', 'raised_by', 'group', 'card_ref', 'priority', 'tier', 'estimate', ...(k === 'decision' ? [] : ['sha']), 'option ids', 'glance', 'what_happens_after'];
