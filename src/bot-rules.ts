import { MAX_VISIBLE } from './first-sentence.ts';
import { HANDOFF_MAX } from './item-brief.ts';
import { ITEM_KEY_KINDS, proofCommand, replyCommand } from './item-keys.ts';
import { BUILD_KINDS, cardSchema } from './card-builders.ts';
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

/**
 * The markdown body of docs/BOT-RULES.md, including the trailing newline.
 *
 * @example
 * ```ts
 * import { rulesMarkdown } from './bot-rules.ts'
 * const md = rulesMarkdown()
 * assert.ok(md.startsWith('# Board rules for bots\n'))
 * assert.ok(md.endsWith('\n'))
 * ```
 */
export function rulesMarkdown(): string {
  return `# Board rules for bots

This is the shared usage note. Bot-specific rules stay in each bot's own profile. Print this with \`ab rules --full\` (\`ab rules\` prints each section's first paragraph). If a command's error text disagrees with this file, trust the command — and update this file so the facts match the code (a test fails when they drift).

## One fresh session per item

When a wake names a PR or a card: run \`ab brief <item> --bot <name>\`, start a fresh subagent with only that brief as its context (not your running chat), and when it is done have it run \`ab handoff <item> --bot <name> --note "what was done, what is left"\` (${HANDOFF_MAX} characters or fewer).

The wake prints the exact brief command. The brief covers that one item: the PR, its open review threads, its cards and Eric's answers, the work ledger, the files, the last handoff notes and the commands you will need; the note says what was done and what is left, and the next brief shows it. \`ab help\`, \`ab rules\`, \`ab schema\` and \`ab activity\` are short by default; \`--full\` prints everything.

## Did it post?

A write is posted only when the command exits 0 and prints a \`POSTED\` line. Any non-zero exit, or \`NOT POSTED\` on stderr, means nothing landed (or it could not be read back). Fix the error and retry.

Never tell the owner it was posted, and never put "Posted" in a card or notice. Posted is derived from the stored row, not from a bot's claim.

Exit codes: 0 ok; 1 \`ab check\` / \`ab lint\` found problems; 2 bad input (board untouched); 3 written, but the live server does not serve it, or the card is hidden from Home as stale because its sha is not the stamped SHA (\`ab raise\` only); 4 refused (answered, cleared, or already on the board); 5 unknown id or lock timeout; 6 written, but the row could not be read back (\`NOT POSTED\`).

## \`ab raise\`

\`ab raise --bot <name> '<json>'\` posts a card that waits for the owner's answer. \`--bot\` is one of: ${bots}. The card \`id\` must be ${idShape} and must start with that bot's prefix: ${prefixes}.

Build cards with \`ab build <${BUILD_KINDS.join('|')}> --bot <name> [--pr N] [--ticket ROWS-N] [--topic words] [--worktree path] --raise < prose.json\`: you write the prose, and the builder fills every mechanical field and runs this same lint first. \`ab schema [kind]\` prints the fields you write, the fields it fills and a working example.

Never ask Eric whether to push. His approval of a plan or a decision already authorizes implementing, testing, committing and pushing within its scope, and a new commit sha does not change that (\`ab auth check --pr N\` shows the authorization). Push with: hooks/bin/ci, then \`hooks/bin/write-approval --action push --sha <HEAD> --authorization auto\` (or \`--standing <kind>\` for the standing fix kinds), then hooks/bin/push. \`ab push-card --bot <name> --pr N --worktree <path>\` runs the checks, \`ab stamp\` and the authorization lookup in one step and prints those commands; it raises no card. A Push / Don't-push card is refused (\`push_card_retired\`, terminal). Only a change that departs from what he approved needs a new decision card (\`ab build decision\`), about the change itself.

A commit the undo check (revert-check) flags on purpose cannot pass the checks until Eric passes it. Raise an undo-pass card instead: \`ab build undo-pass --bot <name> --pr N --worktree <path> --raise < prose.json\` (or \`--sha S --flagged <revert-check --json output>\`). You write only the title and the context (why the flagged hunks are on purpose); the builder reads the flagged hunks from revert-check on that exact commit, lists them on the card and fixes the options to "Pass once and push" / "Hold". It is shown while the commit is unstamped and goes stale only when a different sha is stamped or becomes the PR head. His "Pass once and push" is the one-time pass: \`ab undo-pass <sha>\` returns it, and revert-check lets exactly those hunks through on exactly that commit, so nobody edits revert-check. Then run hooks/bin/ci and push as above.

A refusal prints one JSON line on stdout: \`{"ok":false,"exit","error":{code,class,field,message,hint,retry},"errors":[...]}\`. Exit 2: fix every listed error in one retry; the next refusal of the same card wakes Grok Bot to fix it (logged in the activity log, never a notice to Eric), and later failing tries still print their own errors (exit 2). A card id is never blocked: fix the listed errors and raise the same id again. \`ab say\`, \`ab reply\`, \`ab note\` and \`ab build\` work the same way. \`ab raise --check\` and \`ab build <kind> ... --check\` run the same checks, write nothing and record no refusal. In \`context\` and in paragraph lengths, quoted lines (starting with \`>\`) and fenced code blocks are not counted, so a quoted reviewer comment or a code snippet does not use up the limit. \`ab schema\` lists every refusal code with its field and fix. Who wrote a card or reply is never blank: \`--bot\`, else \`AGENT_BOT\`, else the card id's prefix (for a reply: the card, else the bot the board woke for that item) fills it; only when none says is it refused (\`no_bot\`). Exit 4 is terminal: don't retry and don't re-ask under another id; report with \`ab reply <id> "text" --status ...\`. The same refused payload sent again is refused at once (\`identical_resubmit\`).

Limits (from the validator's constants; the builder never bypasses them):

${Object.entries(cardSchema().limits).map(([k, v]) => '- \`' + k + '\`: ' + v).join('\n')}
- \`group\`: a ticket key (\`ROWS-1234\`) or a PR (\`#1234\` or \`repo#1234\`) with a matching link; bot-setup cards use ${setup} or omit it
- a card with no options whose \`what_happens_after\` says "No answer needed" is refused (\`nothing_to_answer\`): post it with \`ab say --ref <card>\`
- a card for a post target (the PR plus its thread, comment or review) or a blocker that already has his Post or Yes from the last 7 days is refused terminally (exit 4, \`repeat_ok\`): act on that earlier card's answer; name it in \`repeat_of\` only when something new must be asked
- an \`engineer-prc-*\` decision card must quote the reviewer's comment as a markdown blockquote and show a fenced code block or a \`Today:\` / \`Proposed:\` pair (\`prc_no_context\`)
- optional \`--video\` is an \`.mp4\` of ${VIDEO_MAX_MB} MB or smaller

Ticket and PR mentions in visible text must be markdown links, except the card's own group. No bulk-accept options. A re-raise of the same id replaces the card in place, so to reword a card re-raise it; never ab clear it first (a cleared id is refused).

A Slack message for the owner to send belongs on \`ab slack-draft\`, not a regular decision card. \`ab raise\` refuses a draft on a regular card (the standing "This is Eric's bot posting on his behalf." line used as the message, or a Send / Post to Slack option) and points you to \`ab slack-draft\`.

## \`ab say\`

\`ab say\` / \`ab notify\`: a notification if it answers one of Eric's board questions (\`--answers <ask id>\`), or if Eric authorized it outside the board: \`--eric-said "<what Eric said>" --ref <card id>\`. Else activity log. E.g. \`ab notify --bot QA --text "..." --ref <card id> --eric-said "Eric asked on the call"\`

Three channels, enforced by the board: a card is for a decision or action Eric must take; a notification answers a question he asked, or states that Eric authorized it from outside the board (\`--eric-said "<what Eric authorized>"\`, with \`--ref <card id>\` to point at a card); everything else is the activity log.

- It becomes a sidebar notification only when it answers one of Eric's own questions: \`--answers <ask id>\`, or his open free-text question on the \`--ref\` item (one notification per question); or when it states Eric authorized it: \`--eric-said "<what Eric authorized>"\`. Then the text rules apply: ${SAY_MAX} visible characters or fewer, each paragraph ${PARA_MAX} or fewer, at least ${SAY_MIN_WORDS} plain words besides ids, ticket and PR mentions as markdown links
- Anything else (progress, "pushed", "reviewed", CI status, "about to raise a card", bot-to-bot notes) goes to the activity log, exits 0 and prints \`"channel":"activity"\`. It never reaches Eric and is never refused for its shape
- \`--title\`: optional, one complete line of ${MAX_VISIBLE} visible characters or fewer (never truncated)
- \`--ref\` (optional): an http(s) link with no spaces, the id of a card on the board, or a wake item key (see below). \`decision:<id>\` is stored as the bare card id
- \`--next\`: optional, a short "next update" time stored on the notice
- Raise-only flags (\`--options\`, \`--question\`, and so on) are refused

## \`ab done\`

\`ab done <item key> --bot <name> --outcome <done|fixed|replied|waiting|not_needed|escalated|failed> [--sha S] [--url U] [--note "..."]\` records that you handled a wake item. It is the completion record pr-watch and the reminder check read; nothing reaches Eric. It is a claim: an item closes on GitHub state (a passing check, a thread reply, a resolved thread).

## \`ab note\`

\`ab note <id> --title "short line" --bot <name> [--check] < body.md\` posts or replaces a general note on the Notes tab (under Planner): a markdown body with bullets, for things Eric reads or keeps, like the weekly pods prep. It is not a card and not a notice: no options, never his turn, never in a badge or the favicon, and nobody is woken.

- the id starts with your bot's prefix (see the id prefixes above); the same id again replaces your version
- \`--title\`: required, one line of ${MAX_VISIBLE} visible characters or fewer. The body comes from stdin, or \`--body "..."\`: required, no size limit; bare ticket ids and PR numbers are linked for you
- Eric can edit a note's body and dismiss it. After he edits, your re-post does not overwrite his text: it only updates your latest version, which he can switch to. A dismissed note stays dismissed
- \`--check\` runs the rules and writes nothing. The output says \`created\`, \`updated\` or \`unchanged\`, and whether his edit was kept

## \`ab reply\`

\`ab reply <item> "text"\` appends to that item's thread. \`<item>\` is a wake item key, a bare ticket key (\`ROWS-1234\` → \`ticket:ROWS-1234\`), a bare card id (→ \`decision:<id>\`), or a PR shorthand (\`repo#N\` or \`#N\`) for a PR already on the board. Unknown \`kind:\` prefixes are refused.

Optional: \`--bot <name>\` (who wrote it), \`--image\`, \`--video\`, \`--svg\`, \`--question\` with at least two \`--option\`s and \`--context\` (${QUESTION_CONTEXT_MAX} characters or fewer), \`--status working|done|passed:assistant|passed:ops|waiting:<who>\`, or \`--at <iso>\` to replace an existing reply's text. \`--progress "one short line"\` (90 characters or fewer) sets what the Where it's up to column shows. \`--alt "text"\` is the alt text of the \`--image\` or \`--svg\`.

With a \`--question\` only: \`--suggestion "text"\` shows under it as what you suggest; \`--supersedes <question-id,...>\` marks those earlier questions on the item as replaced by this one; \`--post-text "text"\` with \`--answers-comment '<json>'\` (or \`-\` for stdin) makes it a GitHub post card for a reply in that comment's thread, the same post_text / answers_comment as on \`ab raise\` (no option may start with "Post"); \`--no-post-text\` sets post_text to null instead (a 👍 or no-text approval).

On a card Eric already answered, a reply must carry \`--status\` (else refused, rule \`reply_needs_status\`) unless it asks a \`--question\`. \`--status waiting:eric\` puts that card back on his turn (Home and In flight) until he answers again, and is refused (rule \`waiting_card_hidden\`) when the card still would not be on his Home (stale SHA, settled, his note with you); with a \`--question\` it does not reopen the card, the question alone is his turn.

A reply \`--status waiting:eric\` (no \`--question\`) on an answered card is refused (rule \`slack_only_wait\`) while the only thing left on its ticket or PR is a Slack draft already sent and unanswered: that waits on product, so use \`--status waiting:product\`.

The same Slack-draft rule applies: \`ab reply\` refuses a Slack message draft on a regular decision card; use \`ab slack-draft\`. \`ab reply --check\` runs the reply rules, writes nothing and leaves no refusal notice.

## Wake item keys

A wake's \`items\` array names each thing to handle with a \`key\`. Paste that exact key as \`--ref\` or as the reply target. Accepted kinds: ${kinds}.

Examples: \`decision:qa-known\`, \`ticket:ROWS-1234\`, \`pr:rows-backend/1917\`, \`mypr:rows-backend/1917\`, \`prc:rows-backend/1917:31\`, \`chk:rows-backend/1917:Tests\`, \`waiting:some-slug\`, \`page:tickets\`, \`rev:rows-backend/1917\`, \`attn:rows-backend/1917\`.

Record that the item was handled with \`ab done <key> --bot <name> --outcome <...>\` (\`${proofCommand('<key>')}\` still counts and goes to the activity log). Reply on the item's thread with \`${replyCommand('<key>')}\`. A re-raise of the same card id, a passing check for a failed check, or a reply on the GitHub thread also counts.

A new commit alone does not count, and neither does a record: GitHub state decides when the item is resolved.
`;
}
