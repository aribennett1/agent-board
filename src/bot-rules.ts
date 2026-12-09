import { MAX_VISIBLE } from './first-sentence.ts';
import { NOTE_BODY_MAX } from './page-notes.ts';
import { ITEM_KEY_KINDS, proofCommand, replyCommand } from './item-keys.ts';
import {
  AFTER_MIN_WORDS,
  BOARD_BOTS,
  BOT_ID_PREFIX,
  CONTEXT_MAX,
  CONTEXT_MIN_WORDS,
  GLANCE_SUMMARY_MAX,
  GLANCE_SUMMARY_MIN_WORDS,
  ID_RE,
  PARA_MAX,
  PRIORITIES,
  QUESTION_CONTEXT_MAX,
  SAY_MAX,
  SAY_MIN_WORDS,
  SETUP_GROUPS,
  TIERS,
  TITLE_MAX,
  VIDEO_MAX_MB,
} from './raise-core.ts';

// The shared board-usage note for bots. Facts come from the same constants the CLI lints with.
// `ab rules` prints this; docs/BOT-RULES.md must match (test/bot-rules.test.ts).
// Keep this generic: the file is in a public repo (no secrets, no personal data, no analytics).

const bots = [...BOARD_BOTS].join(', ');
const prefixes = Object.entries(BOT_ID_PREFIX).map(([bot, p]) => `${p} (${bot})`).join(', ');
const setup = [...SETUP_GROUPS].join(' or ');
const kinds = ITEM_KEY_KINDS.map((k) => `\`${k}:…\``).join(', ');
const idShape = 'lowercase kebab, 3–81 characters (`' + String(ID_RE) + '`)';

/** The markdown body of docs/BOT-RULES.md, including the trailing newline. */
export function rulesMarkdown(): string {
  return `# Board rules for bots

This is the shared usage note. Bot-specific rules stay in each bot's own profile. Print this with \`ab rules\`. If a command's error text disagrees with this file, trust the command — and update this file so the facts match the code (a test fails when they drift).

## Did it post?

A write is posted only when the command exits 0 and prints a \`POSTED\` line. Any non-zero exit, or \`NOT POSTED\` on stderr, means nothing landed (or it could not be read back). Fix the error and retry.

Never tell the owner it was posted, and never put "Posted" in a card or notice. Posted is derived from the stored row, not from a bot's claim.

Exit codes: 0 ok; 1 \`ab check\` / \`ab lint\` found problems; 2 bad input (board untouched); 3 written, but the live server does not serve it (\`ab raise\` only); 4 refused (answered, cleared, or already on the board); 5 unknown id or lock timeout; 6 written, but the row could not be read back (\`NOT POSTED\`).

## \`ab raise\`

\`ab raise --bot <name> '<json>'\` posts a card that waits for the owner's answer. \`--bot\` is one of: ${bots}. The card \`id\` must be ${idShape} and must start with that bot's prefix: ${prefixes}.

Just raise; no separate \`--check\` step is needed. Your first lint refusal (exit 2) is quiet: nobody is woken or pinged, so fix every error it prints and run the same command again in the same run. A retry refused for a new rule stays quiet too (you fixed one thing and the next showed up), up to three quiet refusals per card; the same rule refused twice in a row, or a fourth refusal, wakes Grok Bot and pings Eric. (\`--check\` still lints without writing if you want it.)

Required fields and limits (the linter enforces these; a refusal exits 2 with \`NOT POSTED\` and leaves the board untouched):

- \`title\`: one line, ${TITLE_MAX} characters or fewer, at least two plain words besides ids and the words pr / ticket / issue
- \`context\`: ${CONTEXT_MAX} characters or fewer, each paragraph ${PARA_MAX} or fewer, at least ${CONTEXT_MIN_WORDS} plain words besides ids
- \`question\`: names the thing in plain words (no vague "the ticket" / "this PR" / "it")
- \`what_happens_after\`: at least ${AFTER_MIN_WORDS} plain words
- \`priority\`: ${PRIORITIES.join(', ')}
- \`group\`: a ticket key (\`ROWS-1234\`) or a PR (\`#1234\` or \`repo#1234\`), plus a matching \`card_ref\` / \`link\` (Linear or GitHub URL). Bot-setup cards may use group ${setup}, or omit group, and may omit the link
- at least two options with unique ids and none preselected, unless this is a free-text card (\`allowCustom: true\` and no options)
- a card with no options and no \`post_comments\` whose \`what_happens_after\` says "No answer needed" is refused (\`nothing_to_answer\`): post it with \`ab say --ref <card>\` instead
- Home cards also need triage: \`tier\` (${TIERS.join(', ')}), \`estimate\`, and \`glance\`
- \`glance.ticket\` is \`{id, summary}\` (not \`{ticket: {id, summary}}\`). On a ticket card, \`id\` and a one-line \`summary\` (${GLANCE_SUMMARY_MAX} characters or fewer, at least ${GLANCE_SUMMARY_MIN_WORDS} plain words) are required. \`glance.asking\` is required, and \`glance.outcomes\` must cover every option
- optional \`--video\` is an \`.mp4\` of ${VIDEO_MAX_MB} MB or smaller

Ticket and PR mentions in visible text must be markdown links, except the card's own group. No bulk-accept options. A re-raise of the same id replaces the card in place, so to reword a card re-raise it; never ab clear it first (a cleared id is refused).

A Slack message for the owner to send belongs on \`ab slack-draft\`, not a regular decision card. \`ab raise\` refuses a draft on a regular card (the standing "This is Eric's bot posting on his behalf." line used as the message, or a Send / Post to Slack option) and points you to \`ab slack-draft\`.

## \`ab say\`

\`ab say --bot <name> --text "..." [--title "short complete line"] [--ref <ref>] [--next "when"]\` posts a statement: a sidebar notice, not a card, and never waiting on the owner. Use this for updates that need no answer. \`ab notify\` is an alias of \`ab say\` (\`--link\` means \`--ref\`).

- \`--text\`: required, ${SAY_MAX} visible characters or fewer, each paragraph ${PARA_MAX} or fewer (a markdown link counts as its label, not its URL), at least ${SAY_MIN_WORDS} plain words besides ids; ticket and PR mentions must be markdown links
- \`--title\`: optional, one complete line of ${MAX_VISIBLE} visible characters or fewer (never truncated). Omit it and the first sentence is used when it fits
- \`--ref\` (optional) is one of:
  - an http(s) link with no spaces (a PR or ticket URL)
  - the id of a card on the board (same shape as a raise id)
  - a wake item key (see below). \`decision:<id>\` is stored as the bare card id so it still counts as proof
- \`--next\`: optional, a short "next update" time stored on the notice
- Raise-only flags (\`--options\`, \`--question\`, and so on) are refused

## \`ab note\`

\`ab note <id> --title "short line" --bot <name> [--check] < body.md\` posts or replaces a general note on the Notes tab (under Planner): a markdown body with bullets, for things Eric reads or keeps, like the weekly pods prep. It is not a card and not a notice: no options, never his turn, never in a badge or the favicon, and nobody is woken.

- the id starts with your bot's prefix (see the id prefixes above); the same id again replaces your version
- \`--title\`: required, one line of ${MAX_VISIBLE} visible characters or fewer. The body comes from stdin, or \`--body "..."\`: required, ${NOTE_BODY_MAX} characters or fewer; bare ticket ids and PR numbers are linked for you
- Eric can edit a note's body and dismiss it. After he edits, your re-post does not overwrite his text: it only updates your latest version, which he can switch to. A dismissed note stays dismissed
- \`--check\` runs the rules and writes nothing. The output says \`created\`, \`updated\` or \`unchanged\`, and whether his edit was kept

## \`ab reply\`

\`ab reply <item> "text"\` appends to that item's thread. \`<item>\` is a wake item key, a bare ticket key (\`ROWS-1234\` → \`ticket:ROWS-1234\`), a bare card id (→ \`decision:<id>\`), or a PR shorthand (\`repo#N\` or \`#N\`) for a PR already on the board. Unknown \`kind:\` prefixes are refused.

Optional: \`--image\`, \`--video\`, \`--svg\`, \`--question\` with at least two \`--option\`s and \`--context\` (${QUESTION_CONTEXT_MAX} characters or fewer), \`--status working|done|passed:assistant|passed:ops|waiting:<who>\`, or \`--at <iso>\` to replace an existing reply's text. \`--progress "one short line"\` (90 characters or fewer) sets what the Where it's up to column shows.

On a card Eric already answered, a reply must carry \`--status\` (else refused, rule \`reply_needs_status\`) unless it asks a \`--question\`. \`--status waiting:eric\` puts that card back on his turn (Home and In flight) until he answers again; with a \`--question\` it does not reopen the card, the question alone is his turn.

The same Slack-draft rule applies: \`ab reply\` refuses a Slack message draft on a regular decision card; use \`ab slack-draft\`. \`ab reply --check\` runs the reply rules, writes nothing and leaves no refusal notice.

## Wake item keys

A wake's \`items\` array names each thing to handle with a \`key\`. Paste that exact key as \`--ref\` or as the reply target. Accepted kinds: ${kinds}.

Examples: \`decision:qa-known\`, \`ticket:ROWS-1234\`, \`pr:rows-backend/1917\`, \`mypr:rows-backend/1917\`, \`prc:rows-backend/1917:31\`, \`chk:rows-backend/1917:Tests\`, \`waiting:some-slug\`, \`page:tickets\`, \`rev:rows-backend/1917\`, \`attn:rows-backend/1917\`.

Proof that the item was handled (also: re-raise the same card id, a passing check for a failed check, or a reply on the GitHub thread). The exact commands:

- \`${proofCommand('<key>')}\`
- \`${replyCommand('<key>')}\`

A new commit alone does not count as proof.
`;
}
