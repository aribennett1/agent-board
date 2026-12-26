// Structured raise refusals: every refusal of ab raise / slack-draft / build carries a stable code (the rule id), a class, the field path it is
// about and one fix hint, so a bot fixes a card from data instead of reasoning over prose. Classes (Eric, Dec 10 2026 10:20 AM ET):
//   terminal   — answered, cleared, archived, an identical resubmit, a blocked card: exit 4, never retried, never re-asked under another id.
//   format     — text shape (length, vague words, links, diagram): one correction, then Grok Bot is woken (activity log, no notice to Eric).
//   structural — missing or malformed fields: ab build fills these, so a built card never hits them; same one-correction bound.
//   transient  — the write itself failed (lock, read-back): the board decides; one retry.

export type ErrorClass = 'terminal' | 'format' | 'structural' | 'transient';
// category (spec sec. 15 F): substantive — the content itself is wrong or missing (no context, vague question, a duplicate of a
// decision, nothing to ask); mechanical — shape the board could fill or repair (lengths, links, ids, fields); tooling — the tool or
// board state failed or disagreed (lock, read-back, stamp, retired command, blocked card).
export type ErrorCategory = 'substantive' | 'mechanical' | 'tooling';
export type RaiseError = { code: string; class: ErrorClass; category: ErrorCategory; field: string; message: string; hint: string; retry: 'none' | 'once' };

const TERMINAL = new Set(['push_card_retired', 'answered', 'answered_note_unchanged', 'cleared', 'archived', 'identical_resubmit', 'card_blocked', 'duplicate_question', 'duplicate_qa_ready', 'already_sent', 'ci_status_notice', 'repeat_ok']);
const FORMAT = new Set(['long_paragraph', 'bad_context', 'no_context', 'vague_question', 'no_question', 'bad_title', 'raw_ticket_text', 'ticket_link',
  'missing_diagram', 'bad_svg', 'bulk_options', 'no_after', 'no_finding_context', 'card_not_open', 'prc_no_context']);
const TRANSIENT = new Set(['not_posted', 'lock_timeout']);

const SUBSTANTIVE = new Set(['no_context', 'bad_context', 'vague_question', 'no_question', 'missing_diagram', 'duplicate_question', 'nothing_to_answer', 'no_after',
  'fix_reply_no_sha', 'no_finding_context', 'answered', 'answered_note_unchanged', 'already_sent', 'ci_status_notice', 'bad_answers', 'use_slack_draft', 'bulk_options', 'repeat_ok', 'prc_no_context']);
const TOOLING = new Set(['not_posted', 'lock_timeout', 'card_blocked', 'push_card_retired', 'push_card_stamp_failed', 'push_card_ci_failed', 'push_card_dirty', 'unstamped_commit',
  'cleared', 'archived', 'identical_resubmit', 'waiting_card_hidden', 'card_not_open', 'no_authorization', 'slack_only_wait']);
export const errorCategory = (code: string): ErrorCategory => SUBSTANTIVE.has(code) ? 'substantive' : TOOLING.has(code) ? 'tooling' : 'mechanical';

export const errorClass = (code: string): ErrorClass => TERMINAL.has(code) ? 'terminal' : FORMAT.has(code) ? 'format' : TRANSIENT.has(code) ? 'transient' : 'structural';

// The field each rule is about when the message does not name one.
const FIELD: Record<string, string> = {
  answered: 'id', answered_note_unchanged: 'id', cleared: 'id', archived: 'id', identical_resubmit: '$', card_blocked: 'id', duplicate_question: 'question', already_sent: 'id',
  bad_id: 'id', bad_id_prefix: 'id', no_bot: 'raised_by', bad_bot: 'raised_by', no_context: 'context', bad_context: 'context',
  no_question: 'question', vague_question: 'question', bad_title: 'title', bad_svg: 'svg', missing_diagram: 'svg', no_after: 'what_happens_after',
  bad_options: 'options', bulk_options: 'options', no_priority: 'priority', bad_priority: 'priority', missing_group: 'group', bad_link: 'card_ref',
  link_mismatch: 'card_ref', bad_details: 'details', bad_slack_draft: 'slack', use_slack_draft: 'options', review_card_needs_pr: 'group',
  unknown_repeat_of: 'repeat_of', nothing_to_answer: 'what_happens_after', ticket_link: 'context', not_object: '$', unknown_field: '$',
  bad_flag: '$', bad_triage: 'glance', post_approval_fields: 'post_text', edit_card_fields: 'current_text', no_finding_context: 'post_comments',
  reply_needs_thread: 'post_comments', unknown_finding_key: 'post_comments', repeat_ok: 'id', prc_no_context: 'context', slack_only_wait: 'status',
  card_not_open: 'text', unstamped_commit: 'sha', fix_reply_no_sha: 'fix_sha', assistant_fields: '$', assistant_misuse: 'section', video_in_json: 'video', bad_video: 'video', not_posted: '$',
  waiting_card_hidden: 'id', ci_status_notice: 'text', push_card_retired: 'options', bad_answers: 'answers', no_authorization: 'pr', push_card_dirty: 'worktree', push_card_ci_failed: 'ci', push_card_stamp_failed: 'sha',
};

const HINT: Record<string, string> = {
  answered: 'Stop. Report with ab reply <id> "text" --status <working|done|waiting:eric>.',
  answered_note_unchanged: 'Stop. Report with ab reply <id> "text" --status <working|done|waiting:eric>.',
  cleared: 'Stop. Report with ab reply <id> "text" --status <working|done|waiting:eric>.',
  archived: 'Stop. Report with ab reply <id> "text" --status <working|done|waiting:eric>.',
  identical_resubmit: 'Stop. This exact payload was already refused; nothing about it changed.',
  card_blocked: 'Stop. Grok Bot was woken to fix this card after its one correction failed.',
  duplicate_question: 'Stop. Re-raise the open card under its own id to update it, or ab reply <id> on the answered one; name it in repeat_of only if something new must be asked.',
  already_sent: 'Stop. The board already posted or sent this card; ask anything new with ab reply <id> --question (plus --answers-comment and --post-text for another GitHub reply), or a new card.',
  long_paragraph: 'End a sentence with a period (or add a ; : or — break) so the board splits it, or cut the one long sentence.',
  bad_options: 'Use ab build, which writes the options and their ids.',
  no_priority: 'Use ab build, which fills priority.',
  missing_group: 'Use ab build --pr N or --ticket ROWS-N, which fills group and card_ref.',
  bad_link: 'Use ab build --pr N or --ticket ROWS-N, which fills card_ref.',
  link_mismatch: 'Use ab build --pr N or --ticket ROWS-N, which fills card_ref.',
  bad_id: 'Use ab build, which writes the id.', bad_id_prefix: 'Use ab build, which writes the id with your prefix.',
  bad_triage: 'Use ab build, which fills tier, estimate, sha and glance.',
  unknown_field: 'Remove the field; ab schema lists every allowed one.',
  nothing_to_answer: 'Post it with ab say --ref <card id> instead; it is not a question.',
  use_slack_draft: 'Use ab build slack (or ab slack-draft) for a Slack message.',
  vague_question: 'Name the thing in plain words instead of it / this / that.',
  missing_diagram: 'Add an svg diagram of the flow or timeline.',
  ticket_link: 'Write ticket and PR mentions as markdown links.',
  no_bot: 'Pass --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> once (or set AGENT_BOT); a card id with a bot prefix fills it on its own.',
  bad_bot: 'Use one of Planner, QA, Engineer, dr eggbot, Grok Bot, spelled exactly.',
  unstamped_commit: 'Run ab push-card --bot <name> --pr N --worktree <path> < prose.json: it runs hooks/bin/ci, ab stamp and the raise as one step and stops at the first failure; do not stamp by hand. Nothing was written. If the undo check flags the commit on purpose, raise ab build undo-pass instead.',
  push_card_dirty: 'Commit the changes in the worktree (or pass --worktree <the checkout that holds the commit>), then run ab push-card again.',
  push_card_ci_failed: 'Fix what hooks/bin/ci printed above, commit, then run ab push-card again; nothing was stamped or raised, and the checks are never skipped.',
  push_card_stamp_failed: 'Run ab push-card again; the checks passed but the board did not record the stamp, and nothing was raised.',
  fix_reply_no_sha: 'Push the fix first: a reply may say "fixed" only with the commit that holds it. Add fix_sha with that commit (the board posts the reply only once it is on the PR branch), write {commit} in the text if the fix is not built yet (ab fix-sha fills it after the push), or reword so it does not claim a fix.',
  card_not_open: 'Remove the id, or name the open card that replaces it (ab decisions lists them); a notice may only name a card Eric can see waiting.',
  ci_status_notice: 'Nothing to tell Eric: keep waiting. CI wakes you once on a real result; post a notice only when a check has failed, and name it.',
  push_card_retired: 'Stop. Do not ask Eric to push: run hooks/bin/ci, then hooks/bin/write-approval --action push --sha <HEAD> --authorization auto (or --standing <kind>), then hooks/bin/push. If the change departs from what he approved, raise ab build decision about the change itself.',
  no_authorization: 'No approved plan or decision covers this PR. A standing fix kind: write-approval --standing <kind>. A behavior change: raise ab build decision explaining it.',
  bad_answers: 'Pass the id of an open question Eric asked (an ask of kind custom or note on the board), or drop --answers: the statement then goes to the activity log.',
  reply_needs_thread: 'Name the thread the reply goes in: "in_reply_to": <the review comment id> (the number in its #discussion_r<id> link), or a url ending #discussion_r<id>. Without it the board cannot post the reply.',
  unknown_finding_key: 'Remove or rename the key (a reply thread is in_reply_to, not in_reply_to_id); the message lists every key a finding may carry.',
  repeat_ok: 'Stop. Eric already answered this on the card named above: act on that answer (post it, push it, hand it over) and report on that card with ab reply <id> "text" --status <working|done|waiting:eric>. If something NEW must be asked, raise it with "repeat_of": "<that card id>" and say what is new.',
  prc_no_context: 'Add the reviewer\'s comment as a markdown blockquote (> text) and the code in a fenced block, or a Today: / Proposed: pair; the eric-context-story skill shows the shape.',
  slack_only_wait: 'Use --status waiting:product (or done): the ticket waits on the Slack reply already sent, not on Eric. A product reply wakes you; a new question for him is a new card.',
  waiting_card_hidden: 'The card is not on his Home (see the reason): raise a fresh card for what you need from him (ab build), or reply with --status working or done.',
};

/** The field path a refusal message names ("question has a paragraph…", "glance.outcomes.push has…", "details[2]…"), else the rule's field. */
export function fieldOf(code: string, message: string): string {
  const m = /^(?:[a-z-]+: )?(option [\w-]*|[a-z_]+(?:\[\d+\])?(?:\.[\w-]+(?:\[\d+\])?)*)(?::| (?:has|is|needs|must))/.exec(message);
  if (m && (m[1].startsWith('option ') || KNOWN_FIELDS.has(m[1].split(/[.[]/)[0]))) return m[1].replace(/^option /, 'options.');
  return FIELD[code] ?? '$';
}
const KNOWN_FIELDS = new Set(['title', 'context', 'question', 'what_happens_after', 'details', 'options', 'priority', 'group', 'card_ref', 'glance', 'svg',
  'tier', 'estimate', 'sha', 'recommendation', 'slack', 'post_comments', 'post_text', 'current_text', 'repeat_of', 'fixes', 'fix_sha']);

/**
 * One structured error for a refusal: its class, category, field (from the message, else the rule's), a fix hint, and retry "none" for
 * terminal codes, else "once". `code` is the rule id (ab telemetry meta.rule); callers pass "usage_<cmd>" for a refusal with no rule,
 * never "unclassified". An unknown code is structural with a generic hint.
 *
 * @example
 * ```ts
 * import { raiseError } from './card-errors.ts'
 * const e = raiseError('long_paragraph', 'context has a paragraph of 300 visible characters')
 * assert.equal(e.class, 'format')
 * assert.equal(e.field, 'context')
 * assert.equal(e.retry, 'once')
 * assert.equal(raiseError('cleared', 'refusing').retry, 'none')
 * ```
 */
export function raiseError(code: string, message: string): RaiseError {
  const cls = errorClass(code);
  return { code, class: cls, category: errorCategory(code), field: fieldOf(code, message), message, hint: HINT[code] ?? (cls === 'format' ? 'Fix the named field once; ab schema shows the limit.' : 'Fix the named field once; ab build fills mechanical fields.'), retry: cls === 'terminal' ? 'none' : 'once' };
}

/** Every refusal code with its class, field, retry and fix hint: what ab schema prints, so a bot can read the rule before its first try. */
export function refusalCatalog(): Record<string, Omit<RaiseError, 'code' | 'message'>> {
  const codes = [...new Set([...Object.keys(FIELD), ...Object.keys(HINT), ...TERMINAL, ...FORMAT, ...TRANSIENT])].sort();
  return Object.fromEntries(codes.map((c) => { const { code: _c, message: _m, ...rest } = raiseError(c, ''); return [c, rest]; }));
}
