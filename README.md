# Agent Board

An action board for a dev and the small team of AI bots that work with them on the rows-backend codebase: Planner, QA, Engineer, dr eggbot, and Grok Bot.

## The problem

The bots' questions to the dev used to be scattered across chats, often relayed through another bot, and easy to miss. Work stalled waiting on the dev's answer, and the answer sometimes got garbled in the relay. The dev became the scheduler: chasing bots, re-asking questions, and watching for loops.

## How the board solves it

Every bot raises a structured card in one place. The card says who raised it, what it's about, the options, and what happens after the dev answers. The dev answers on the card, and the answer goes straight to that bot through its own webhook. No bot sits in between.

The pipeline is Planner plans, QA approves the plan, then Engineer builds. Pushes to GitHub still need the dev's OK. Strict validation on `ab raise` makes cards hard to misuse. The PR and ticket tabs are filled by the server from free APIs, not by bots. Status updates go to the notifications feed.

Board state lives in SQLite: cards, answers, bot replies and threads on each card, and notifications. An hourly backup keeps a copy of that database.

```mermaid
flowchart LR
  Raise[Bot raises a card] --> Board[Action board]
  Board --> Answer[Dev answers]
  Answer --> Hook[Webhook to the raising bot]
```

The board is private. It is not a hosted product, and it is not on GitHub Pages. It runs on the dev's box and is reachable only over their tailnet.

## Principles

1. Grok Bot gives us our own always-on cloud computer, so it doubles as the server hosting the board.
2. Scheduled scripts on that computer are free, while bot runs cost usage, so anything a script can do runs as a script (feeds, routing, merges, backups, trimming), and bots only do judgment work.
3. Every bot-to-bot hop costs usage twice (sender plus receiver) and adds delay, so there is no chief-of-staff relay: the dev talks to each bot directly, and answers go from the board straight to the bot that asked.
4. Context is the main cost driver per run, so conversations live in the database and bots read a trimmed view instead of carrying chat history.
5. Bots follow instructions inconsistently, so important rules are enforced in code (strict card validation, the git push guard), not just written in prompts.
6. Waking a bot to check for nothing wastes usage, so everything is event-driven over polling.
7. The dev's attention is the bottleneck, so cards are built to decide in seconds: a plain explanation, a visual, and what happens after.
8. Agent context is scarce, so anything that can be done through deterministic code is done that way instead of leaving it for a bot to remember.

## What it looks like

The screenshots below use example data, not live work. Each view is shown in light or dark to match your GitHub theme.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/home-dark.png">
  <img alt="Home, with the In flight table, a decision card, and the notifications feed" src="docs/screenshots/home-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/send-dark.png">
  <img alt="A card with the split send button, aimed at the bot that raised it" src="docs/screenshots/send-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/prs-mine-dark.png">
  <img alt="The My PRs tab, in GitHub's PR-list style" src="docs/screenshots/prs-mine-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/planner-dark.png">
  <img alt="The Planner tab, with ticket stages, blockers, and a note box on each row" src="docs/screenshots/planner-light.png">
</picture>

## Features

- Voice to text: a mic on card and other text fields uses the browser's Web Speech API. Click once to start (the icon turns red and pulses), click again to stop; heard words are inserted at the cursor and are never sent on their own. It works in Chrome and Safari; other browsers see a short hint instead of the button.
- Each card is labeled with the bot that raised it.
- Each card shows when it was posted, in ET: time only if it was today, otherwise the date too.
- Every `ab raise`, `ab assistant`, `ab slack-draft` and `ab say` write is read back (`src/bot-posts.ts`, from stored rows only): if the post is there, stdout JSON gains `posted: {kind, id, at, link}` and stderr gets one line, `POSTED <kind> <id> <iso time> <board url>#decision/<id>` (the board URL is `AB_PUBLIC_URL` when set). If it cannot be read back the command exits non-zero with `NOT POSTED: ...`. The wake-until-acted check counts an `ab say` that links the card (`--ref <card id>`).
- Notifications sit in a feed under the sidebar tabs, oldest at the top and newest at the bottom, so a new note never pushes down what you are reading. The list stays put and does not auto-scroll, and an X or Dismiss all clears notes without waking a bot.
- A Notes tab (under Planner) holds general notes the bots post with `ab note <id> --title ... --bot ... < body.md`, like the weekly pods prep. A note is markdown with bullets, not a card: it is never your turn, never in a badge, the tab title or the favicon, and nobody is woken. You can edit a note's body and dismiss it (Dismissed lists the latest ones with Restore; the tombstone is `note:<id>`). A bot posting the same id again never overwrites your edit: it only updates the bot's latest version, offered under the note as "Use <bot>'s version".
- The send button reads "Send to <bot>" for the bot that raised the card, with a picker beside it to send to a different bot.
- After the dev sends an answer, the board scrolls back to the top.
- Home groups cards into collapsible sections, one per raising bot.
- A pie on the favicon, one slice per bot that needs the dev, and a dot in the tab title, appears when something needs their attention.
- Priority is High, Medium, or Low; tapping another level changes it on the card.
- Every card has Explain this better, which asks the bot to reword it without answering, and Not relevant anymore, which clears the card.
- The latest bot note on a topic shows as a callout; the rest of the back-and-forth is under Show the thread.
- Topics that are underway or finished sit under collapsible In progress and Show done groups.
- Every PR review comment has a chevron that folds it to one header line; the choice is remembered in the browser. Posted and skipped comments start folded, open ones start expanded, and a folded skipped comment never has answer boxes.
- A finding Eric already skipped on a PR is remembered per PR. If a later review pass writes the same finding again (same file with the same title, the same suggestion, or a nearby line with a similar body), the board files it as skipped with his earlier note, so it never comes back as an open question.
- Sound alerts: when a new card or question lands on the dev's turn (not on first load, never for one already seen), the board plays the raising bot's short synth motif and then says its name, 2 seconds at most; sounds queue without overlap, with at most one per bot every 3 seconds. A speaker button mutes them (saved in the browser), and Test sounds plays each one. The first click unlocks audio.
- Every card has a free-text field, with the mic, so the dev can answer in their own words even when there are buttons.
- A card can include a small SVG diagram, sanitized before it renders. Recommendations are shown, never preselected.
- The dev's messages in a thread show WhatsApp-style checks: one gray for saved, two gray for delivered, two blue for read.
- The board refreshes every 10 seconds and when the tab is focused again, swapping in only what changed, and it waits if the dev is typing or the mic is on.
- My PRs groups the dev's open pull requests and shows reason chips (changes requested, failing checks, unresolved comments), labels, comment count, lines changed, and a chevron that opens the description and open comments.
- The sidebar is Home, My PRs, and Planner, plus a Project tab once it has data; the My PRs badge counts only your PRs that wait on you. There is no tab for other people's PRs: every question a bot has about one is on Home (QA review cards, decisions, thread questions). The URL is `#mine`; old `#prs` and `#my-prs` links open My PRs, and old `#others`, `#others-prs` and `#reviews` links open Home. My tickets is hidden while Linear is off. `#conversation` and `#tickets` open Home.

## Stack

Node 22.18+, Hono, `node:sqlite`, React and Vite.

The SQLite file is `AGENT_BOARD_DB` (default `./agent-board.db`). On the box it is `/workspace/agent-board-data/board.db`. The server serves the built UI from `ui/dist` on `localhost:8787`.

## PR watch

`src/pr-watch.ts` wakes Engineer when something new lands on one of the dev's open PRs. Every five minutes it lists the open PRs (`gh search prs`, read only), reads each with `prData` from `bin/gh-enrich.mjs`, and stores every review comment, review and failed check once in `pr_watch_seen`. The first pass marks what is already there as sent, so the backlog stays quiet. New events go to Engineer's own webhook in one wake, grouped per PR. An event an open wake (sent in the last 15 minutes) already carries is absorbed and rides in the next wake; a failed check or blocker it did not carry always gets its own wake (a comment waits only behind another comment of that PR). Nothing runs from Friday 1 PM to Saturday 9 PM ET. The dev's own account is ignored; `AB_PRWATCH_IGNORE` (comma list of logins) adds more. It never writes to GitHub.

## Auto-post of approved review drafts

When Eric taps Post on a QA review draft (a Home card finding or a Reviews-tab row; they are one record in `board.reviews[]`), the board server posts the comment itself. `src/review-auto-post.ts` runs after the answer is saved and the HTTP reply has gone out:

- **One inline comment per draft.** `gh api repos/ROWSHR/<repo>/pulls/<pr>/comments` with the stored body, `path`, `line`, `side: RIGHT` and the PR's current head as `commit_id`; a row with a `start_line` below its `line` (structured, or from QA's note on older rows) also sends `start_line` and `start_side`. Never a top-level comment and never a submitted review. The JSON goes in on stdin, so the text is exactly what is stored (suggestion fences and unicode included). Only the stored body is posted, never the board-only context, title or notes; a body that opens a context section is refused.
- **No second post.** Before it posts, the board lists the PR's review comments and adopts an identical one by the same user (same path and body) instead of posting again. One post per comment runs at a time, and a posted or skipped row is never posted. `Post all` on a card posts each pending comment.
- **State on the row.** `auto_post {state: posting|posted|failed, at, attempt, for, reason?}`. On success the row gets `status: posted`, `url` and `posted_comment_id`, so the card and the row settle together, as they do when QA posts.
- **Stored text only.** A Post Eric edited first (`edited: true`) goes to QA as before. An older row's range is read from QA's note (`start_line=X, line=Y`) when Y matches the row's line; otherwise it goes to QA as `missing_anchor`.
- **QA is not woken on success.** If the post fails, the board sends QA the usual `review.answer` payload plus `auto_post_failed: {reason, detail}`. QA fixes the draft (or tells Eric) and he taps Post again. Reasons: `line_not_in_diff`, `unprocessable`, `auth`, `not_found`, `rate_limited`, `network`, `context_in_body`, `missing_anchor`, `unknown`.
- **Don't post wakes nobody.** The board saves the decision on the row (status `skipped`, plus `declined {at, by, note?}`) and sends nothing to a bot. QA reads declines with `ab reviews --pr N`. A later QA pass that raises the same comment again (same file, and the same body, the same line, or the same id moved 10 lines or fewer) is skipped: the row stays declined and `ab` prints `skipped: declined by Eric`. A note sent together with Don't post is still an answer QA must read, so it still wakes QA (the row is declined with the note). Notes alone are unchanged.
- **Restarts.** A sweep every minute resumes only a comment this board left in `posting` or `posted` (never an answer with no state, which already went to QA), adopting the comment if it already reached GitHub.
- **Flag.** `AUTO_POST_REVIEWS=0` turns it off: Post wakes QA with the answer, as before. Anything else (or unset) leaves it on. There is no Shabbos gating: it is Eric's own tap.

The board uses the box's existing `gh` login. Telemetry for it is the `review_auto_posts` table (see [docs/telemetry.md](docs/telemetry.md)). What QA does is in [docs/qa-auto-post.md](docs/qa-auto-post.md).

## Feed

`src/feed.ts` fills the My PRs tab (and the teammate-PR data Home uses) itself. Every two minutes it runs a read-only `gh` GraphQL search, `org:ROWSHR` only, and stores the result in the `ui_feed` table. The UI reads it from `GET /__ab/board`. `POST /__ab/feed/refresh` runs a fetch now (rate-limited to once per 15 seconds). Linear is off (`LINEAR_FEED_ENABLED` in `src/feed.ts`); the My tickets tab is hidden.

## Routing

An answer or message is POSTed to `/__ab/webhook`. The server picks a destination in `src/routing.ts`: the bot in `to_bot`, else the card's author, else the fallback. Each bot's URL and secret are the env keys `AB_WEBHOOK_URL_<BOT>` and `AB_WEBHOOK_SECRET_<BOT>` (`PLANNER`, `QA`, `ENGINEER`, `EGGBOT`). The secret is sent as the `Authorization` header as written. Grok Bot's `AGENT_BOARD_WEBHOOK_URL` and `AGENT_BOARD_WEBHOOK_AUTH` are the fallback when the author is unknown or a bot has no key. `.env` is re-read on every send, so a key change needs no restart. URLs and secrets are never sent to the browser or logged.

## CLI

Run it with `node --env-file=.env bin/ab.mjs …`. Never `source .env`.

### `ab raise`

```sh
node --env-file=.env bin/ab.mjs raise --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> '<json>'
```

A drafted PR review is one stored record (`board.reviews[]`): the Reviews tab shows its comments as rows, and Home shows the same record as the card `qa-<pr>-drafts`, derived on read. QA keeps calling `ab raise` (id `qa-<pr>-drafts`, with `post_comments`) and `ab reviews` as before; a raise on a PR that has a drafted review is folded into that record (a re-raise updates it), and answering on either view settles the same comment. A card with `post_comments` on a PR with no drafted review stays its own decision. `ab review-rows` moves older two-record cards onto their review once and prints the counts; it is safe to rerun.

`--bot` or `raised_by` in the JSON is required. A re-raise may omit it only when the card already has a stored author. The `id` must start with that bot's prefix (`planner-`, `qa-`, `engineer-`, `eggbot-`, `grok-`). Also required:

- `title`, `context`, `question`
- `what_happens_after` (plain words, at least four)
- `priority`: `high`, `medium`, or `low`
- `group`: a ticket key (`ROWS-1234`) or a PR (`#1234` or `repo#1234`)
- `card_ref` or `link`: a Linear URL whose key matches the ticket group, or a `https://github.com/ROWSHR/<repo>/pull/<number>` URL that matches the PR group
- at least two options with unique ids and none preselected, unless this is a free-text card (`allowCustom: true` and no options)

`svg` is optional. `--video <path to .mp4>` is optional: the file is copied into the replies directory (200 MB or smaller) and the card stores only the `/replies/<name>.mp4` URL. A re-raise without `--video` keeps the stored video. Unknown fields are rejected. A failed raise exits 2 and leaves the board untouched.

Ticket and PR mentions in user-visible fields must be markdown links, not bare ids. Write `[ROWS-1234](https://linear.app/rows/issue/ROWS-1234)` and `[#2019](https://github.com/ROWSHR/<repo>/pull/2019)` (or `[PR 2019](…)`). The card's own ticket or PR (its `group` / `card_ref`) may be named without a second link in the title or body. Mentions of any other ticket or PR, the Slack message text, and `ab notify --text` must be links. Existing stored cards are not rewritten; only new writes are checked.

### `ab say`

```
ab say --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> --text "..." [--title "short complete line"] [--ref <card id, PR/ticket link, or wake item key>] [--next "1:15 PM ET"]
```

Every bot response to the dev lives on the board. A question is a card from `ab raise`; anything that needs no answer is a **statement** from `ab say`, which appears as a **sidebar notification**. It prints the new notice id (`id`) and logs `ab.say` telemetry.

- **Same model as `ab notify` (which is now an alias of `ab say`).** A statement is a `ui_notifications` row (same lifecycle, dismiss, Dismiss all and count badge) with `bot`, markdown `text`, an optional `link` (the `--ref`) and an optional `title`: a complete short line, never cut. Pass `--title` (100 visible characters or fewer, one line; longer, multi-line or blank exits 2, never truncated, same ticket/PR link lint as `--text`). Without it the title is the text's first sentence when that fits in about 100 visible characters (`src/first-sentence.ts`; links count by their label and are never split), otherwise there is no title and the full text is the body. Bots should pass a short `--title`. Old stored titles ending in `…` are hidden and the full text shown. The `title` column is added on open to existing DBs (idempotent, in `src/db.ts` and `bin/ab.mjs`); `ab notify` rows have no title and render as before. `ab say` needs the SQLite board.
- **Same text lint as `ab raise`, where it applies.** `--text` is required, at most 800 characters, no paragraph over about 280 characters, at least three plain words, and any ticket or PR mention must be a markdown link (`[#1234](https://github.com/...)`). `--ref` is an https link, the id of a card already on the board, or a wake item key (`decision:<id>`, `pr:<repo>/<n>`, `prc:<repo>/<n>:<comment>`, and the other kinds listed in `ab rules`). `decision:<id>` is stored as the bare card id. `--options`, `--question` and the other raise-only flags are refused with exit 2. A refused say writes nothing.
- **Never "needs you".** A statement is a notification, not a card: it is never on Home's needs-you counts, the tab badge or favicon dots. Only the sidebar notifications badge counts it.
- **Sidebar.** The title shows as inline markdown (links clickable), then the rest of the text as markdown (the title is not repeated), then the ref link. Dismiss clears it like any notice; nobody is told.
- **Migrating old statement cards.** Earlier versions stored statements as `kind: "statement"` cards. One-off and idempotent (`--dry-run` first): `AGENT_BOARD_DB=/path/to/agent-board.db node scripts/migrate-statements-to-notices.mjs [--dry-run]` turns them into notices (answered or settled ones become dismissed) and removes only those cards from the board document; nothing else is deleted.

### GitHub comment cards

A card that asks Eric to post a comment on a PR (`post_text`, or one option with `post_text`; `answers_comment` when it answers a review comment) works like a Slack draft: the text sits in an editable field (with the mic), **Post** posts exactly what is in the field, and **Don't post** only saves his decision. The board posts it itself (`src/github-post.ts`, through `gh`): a reply in the review thread when `answers_comment.url` ends `#discussion_r<id>`, otherwise a PR comment. Nobody is woken. Posting is safe to repeat (an identical comment by Eric on the PR is adopted, one post per card at a time) and a failure shows on the card, which stays open. The card records `posted` / `send_error` through `ab posted` / `ab send-error` (the board runs these; bots never do). Bots no longer raise "Edit, then post" or "Don't post" options on these cards; old cards that have them still work. QA review drafts (per-finding cards and the Reviews tab) use the same field: an edited Post saves his text as the row's body (`answered.final_text`, the bot's draft kept as `answered.from`) and the board posts it without waking QA; a QA pass that re-sends its original draft does not reopen it.

### `ab slack-draft`

```sh
node --env-file=.env bin/ab.mjs slack-draft --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> \
  --id <id> --channel-id C01234567 --channel "#name" \
  --text "This is Eric's bot posting on his behalf.\n\nThe message." \
  --why "Short explanation of why this is being sent." \
  --group ROWS-1234 --card-ref https://linear.app/rows/issue/ROWS-1234 \
  [--thread 1732650000.123456] [--thread-link https://workspace.slack.com/archives/C01234567/p…] \
  [--title "…"] [--priority medium] [--text-file f]
```

Or pass the same shape as JSON: `ab slack-draft --bot QA '<json>'`, including `kind: "slack_draft"` and a `slack` object (`channel_id`, `channel`, `text`, optional `thread_ts` and `permalink`). `ab raise` accepts that shape too.

The card shows a Slack preview. The message is editable. **Send to Slack** makes the board post Eric's text (edits included) to Slack as him; **Don't send** delivers `{ action: "decline" }` to the raising bot and nothing is posted. The text must start with `This is Eric's bot posting on his behalf.`

**Bots never post a Slack draft themselves.** The board does it when Eric taps Send, and afterwards the raising bot gets a `slack.sent` notice with the permalink, the timestamp and Eric's text word for word, saying it is already posted and must not be posted again. If Slack fails, the bot hears nothing.

#### How Send works (`src/slack-send.ts`)

- Needs `SLACK_USER_TOKEN` in `.env`: Eric's Slack user token (`xoxp-…`) with `chat:write`, `channels:history` and `groups:history`. The message shows as Eric. The token is only sent to slack.com and is never logged or stored. Without it Send shows "Slack Send is off: SLACK_USER_TOKEN is not set" on the card and nothing is relayed.
- It calls `chat.postMessage` with `markdown_text` (standard Markdown: `**bold**`, `[links](url)`) to `slack.channel_id`, in the thread when the card has `thread_ts`. The text is what Eric submitted (the bot's original draft is used only if a Send carries no text), and the `This is Eric's bot posting on his behalf.` line is added at the top if he removed it. Then `chat.getPermalink` gives the link.
- On success the card records `slack_posted` (`channel`, `ts`, `permalink`, `via: "board"`), closes like any answered card and shows "Sent to Slack" with the link. The reply watcher below then watches that thread.
- It never posts twice. A card with `slack_posted` via the board is not posted again, only one send per card runs at a time, and a second tap changes nothing. After a failure where Slack may have taken the message (timeout, network error, HTTP 5xx), the card stores `slack_error.maybe_posted`, and the next Send first looks at the thread (`conversations.replies`) or channel (`conversations.history`) for a message from the token's user in the last 15 minutes with the same text, and adopts it instead of posting again.
- On any failure (Slack `ok: false`, HTTP error, missing token) the card shows the error (`slack_error`) and stays open, Eric can tap Send again, and the bot is not told to post anything.

**Only for a message posted some other way**, record where it went so the board can show "Waiting on product" and watch the thread:

```sh
node --env-file=.env bin/ab.mjs slack-posted <card-id> --channel C01234567 --ts 1732650000.123456 [--permalink https://workspace.slack.com/archives/C01234567/p…]
```

It stores the channel and thread timestamp on the card (`slack_posted`) and in the log. The Planner ticket row for that card's group then reads "Waiting on product (asked 5:20 PM ET)" with a link to the thread.

You can also record the answer from the CLI:

```sh
node --env-file=.env bin/ab.mjs answer <id> --action send --text "This is Eric's bot posting on his behalf.\n\nThe final text." --by app
node --env-file=.env bin/ab.mjs answer <id> --action decline --by app
```

### My PRs: what each one is waiting on

Every open PR of Eric's on the My PRs tab shows a step strip (Draft, Ready, Approved) and one chip per real blocker; a PR can have several at once. The board works the list out on each read (`src/my-pr-status.ts` is the model, `src/my-pr-inputs.ts` gathers the facts); nothing is stored. The chips, Eric's first: an open card for Eric tied to the PR by its link, group or the ROWS ticket in its title or branch ("Answer: <card>", an unsent Slack draft too), each failing check by name, merge conflicts with the base, open review comments or changes requested, "Waiting on a Slack reply" (a Slack message was posted on a tied card and no reply is recorded after it; linked to the Slack permalink, counted as waiting on product), a Planner ticket waiting on product, QA checking the latest push, stacked on an unmerged base PR (linked), Engineer's recent work, checks still running, and, when nothing else is left, a draft or approved PR (waiting on Eric) or reviewers (shown quietly). PRs with any Eric blocker sort first, then PRs that need someone else, then reviewers-only ones; the tab count, the grouping and the digest all read the same list (`hasEric`). A PR with nothing for a day, and not just waiting on reviewers, is flagged as stalled.

Engineer adds a one-line note whenever it acts on a PR:

```
ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers>[,...] --note "..." [--card <id>] [--bot <name>]
```

`--waiting-on` may repeat or be comma separated. `<pr>` is `2114`, `#2114`, `owner/repo#2114` or a pull URL (default repo `ROWSHR/rows-backend`). The note is stored in the board database (`pr_notes`, one row per PR, the newest wins, kinds kept as a list; an older single-kind table is rebuilt on open) and shown on the row as "Engineer: <note> · 2h ago". What the board sees itself always shows. A kind from the note that nothing backs gets its own chip marked from the bot's note; one the board contradicts is shown small as "the board sees something else". A note older than a day, or older than the PR's last update, shows "note may be out of date". Set `AB_MY_PR_DIGEST=1` for one morning notice (9:00 AM ET, Monday to Friday, never on Shabbos) listing only the PRs with an Eric blocker; it wakes no bot.

### Planner ticket glance

The Home side panel's **Planner tickets** list shows one row per ticket the Planner is on, built by the server from board data and plan files (never written by a bot): the stage (PR open, With Engineer, QA plan review, Waiting on Eric, Waiting on product, Planning), how long since a bot last touched it ("2h 10m ago"), and "stalled" when Eric answered more than 30 minutes ago and no bot has acted since. Tickets are the ids in `planner-routed.txt` (next to the database, or `AB_PLANNER_ROUTED_FILE`) plus tickets with an open Planner card, or one answered or raised in the last 14 days. `plan.md` is read from `/workspace/plans` (or `AB_PLANS_DIR`) only for those tickets, and gives the row its title when it has a heading. The stage rules are in the header of `src/planner-glance.ts`.

### Product Slack replies (off until a token is set)

`src/slack-replies.ts` watches the threads recorded in `slack_posted` (by Slack Send, or by `ab slack-posted`) and wakes the posting bot (through the same wake path, so a missed wake is retried) when someone replies. It reads with `SLACK_USER_TOKEN` when set, else `AB_SLACK_BOT_TOKEN` (a Slack app bot token with the `channels:history` and `groups:history` scopes, invited to the channels); with neither it does nothing and logs that once. With a user token, Eric's own messages are not replies (`auth.test` says who the token is), so only other people's wake the bot. It calls `conversations.replies` for each recorded thread every 10 minutes (threads up to 14 days old, never Friday 1 PM to Saturday 9 PM ET).

### Other commands

| command | what it does |
| --- | --- |
| `slack-draft` | Raise a Slack message draft for Eric to send or decline. |
| `posted`, `send-error` | The board's own record of a posted or failed GitHub comment card (bots never run these). |
| `slack-posted <card-id> --channel C… --ts … [--permalink …]` | Record where a Slack message was posted some other way (the board records its own Sends; see above). |
| `notify --bot <name> --text "..." [--next "1:15 PM ET"] [--link url]` | Post a short Markdown status note to the sidebar notifications feed. Ticket and PR mentions must be links. Clearing one never wakes a bot. |
| `answer`, `reply`, `read` | Record an answer or reply, or mark the human's messages on an item as read. |
| `clear`, `restore`, `priority` | Tombstone a card, put it back, or set high/medium/low. |
| `project-refresh` | Fill the Project tab. |
| `assistant` | Post a Dr. Assistant finding. |

Also: `glance`, `mypr`, `reviews`, `review-status`, `gh-refresh`, `detail`, `ticket`, `ticket-summaries`, `plan`, `supersede`, `already-answered`, `wipe`, `drop-bulk-options`, `ask`, `open`, `check`, `lint`, `rules`, `backfill-stamps`, `backfill-titles`. `ab rules` prints the shared board-usage note ([docs/BOT-RULES.md](docs/BOT-RULES.md)), generated from the same constants the CLI lints with. QA sets a multi-line range on a drafted row with `ab review-status repo#N c1 --start-line 11 [--line 14]` (`--start-line none` clears it). Run `ab` with no arguments for usage. The PR tabs are no longer filled by `ab glance`, `ab mypr`, or `ab gh-refresh`.

`bin/board.ts` still has the older task, note, wake, tick, report, and `dev-merge` commands.

## Running

Needs Node 22.18 or newer.

```sh
npm run setup            # installs both packages and builds the UI into ui/dist
# copy .env.example to .env and fill in; do not source .env
npm start                # node --env-file-if-exists=.env src/server.ts  —  localhost:8787
```

On the box, `/workspace/agent-board-ops/start.sh` (the live copy of `ops/start.sh` in the private `aribennett1/eric-skills` repo) starts Tailscale if needed, serves port 8787 on the tailnet, and runs the board under `supervise-board.sh` in tmux session `agent-board`. This repo keeps versioned copies in `scripts/`. The supervisor restarts `npm start` if the process exits. Stop the board with `tmux kill-session -t agent-board`.

Commits on `main` in the live checkouts `/workspace/agent-board` and `/workspace/eric-skills` are pushed to GitHub automatically, so bots do not push them by hand. Post-commit and post-merge hooks push right away, and a pass every 10 minutes (`/workspace/eric-skills/ops/tooling-sync`, logged to `/workspace/agent-board-data/tooling-sync.log`) catches anything missed. The same pass also merges new GitHub commits and rebuilds and restarts the board when a change touches more than docs. See `ops/README.md` in the eric-skills repo.

### Docblock check

Commits here go through the shared eric-skills docblock pre-commit check (`/workspace/eric-skills/ops/docblock/docblock.py`, put in the hook by `ops/tooling-sync`; the rules are in the "Docblock pre-commit check" section of `ops/README.md` there). This repo's config is `.docblock.json` at the root. It names `bin/ab.mjs` as a dispatch CLI, so each `ab` command's flags are checked against its section of the file header. `npm test` runs both tests:

```sh
npm test -- test/docblock-examples.test.ts   # every JSDoc @example (a fence that asserts), run on a temp copy of the tree
npm test -- test/ab-flag-docs.test.ts        # each ab command's accepted --flags match the flags in its header section
```

A command with no header section (`ab reply`) is checked against its `ab rules` section, which is what `ab help <cmd>` prints for it. Flags the checker cannot read (one read through a constant or an array, or a flag of a branch shared with another command) are listed one by one in `KNOWN_CHECKER_LIMITS` in that test, which fails when an entry stops matching. Generated `*.example.test.*` files only live in that temp copy, and are git-ignored. `DOCBLOCK_DIR` points the tests at another copy of the checker.

## Shipping (this box)

Production is **`origin/main`**, served from **`/workspace/agent-board`**, the only checkout. Bots run `ab` from the same folder. Keep it on `main`; never check out another branch there.

- Build in a git worktree created from `origin/main` (for example `git fetch origin && git worktree add /workspace/ab-wt/<name> -b <branch> origin/main`). Do not edit or commit in `/workspace/agent-board` itself.
- Push to `origin/main` (rebase onto it first; never force-push).
- Deploy in `/workspace/agent-board`: `git pull --ff-only`, `cd ui && npm run -s build` (this writes `ui/dist/build-stamp.json`), then restart **only the node process listening on :8787**. Do not kill tmux. The server refuses to start if the UI stamp does not match the current `ui` source.
- Confirm `.env` key *names* only (never print values), then check `/api/version` (sha-backed UI asset), the process cwd (`/workspace/agent-board`), and `ui/dist/build-stamp.json`.

See [docs/SHIP.md](docs/SHIP.md).

After a box reset, `scripts/restore-box.sh` reinstalls Tailscale, Docker and node deps, restores the Tailscale login from a backup kept outside the repo, and brings the board back. It runs on its own from the start hooks. See [scripts/README.md](scripts/README.md#restoring-the-box).

```sh
npm test                 # server and CLI, node:test
npm test --prefix ui     # UI, vitest
npm run typecheck
```

CI runs typecheck and the server/CLI tests on Node 22 for every push and pull request.

The board has no login. Do not expose it to the internet. Keep `.env` and the database out of git (both are git-ignored).

## Reach the board from your browser

The board is private. It has no login, so it is only reachable over your own Tailscale network (tailnet), never from the open internet.

1. **Connect the bot's computer to Tailscale** with your own Tailscale account. Grok Bot has a built-in Tailscale setup; ask it to connect to Tailscale.
2. **Serve the board on the tailnet** from that computer: `tailscale serve --bg 8787`.
3. **Install Tailscale on your own computer** and sign in to the same tailnet.
4. **Open** `https://<machine>.<tailnet>.ts.net` in your browser, where `<machine>` is the bot computer's name in Tailscale and `<tailnet>` is your tailnet's name.

Do not use Cloudflare tunnels, `tailscale funnel`, or any other public tunnel. They make the board public, and anyone with the link could read it and answer cards.

## Offline mode

When the server is unreachable (box or Tailscale down), the page keeps working from what the browser saved.

- **Saved copy.** After every refresh the browser stores the last good board in `localStorage`. A service worker (`ui/public/sw.js`, registered in production builds only) keeps the app shell (`index.html` and the built assets it names) and the last good `GET /api/*` answers. It is network first: with a saved copy to fall back on, the network gets 6 seconds, then the request is aborted and the saved copy is served. `/api/version` is never cached, and neither are `/__ab`, `/replies`, `/webhooks` or anything that is not a GET. When the page sees a newer UI build in `/api/version`, it tells the worker to drop the shell cache and reloads once.
- **Install it.** In Chrome use "Install app" (the page has a web manifest); in Safari use "Add to Dock". An installed app keeps its saved copy. A plain Safari tab may delete it after 7 days unused.
- **Banner.** A fixed bar at the top reads "Board offline, last seen 4:12 PM ET, retrying" (time in America/New_York). The board retries every 20 seconds and right away on window focus or the browser's `online` event. When the server answers, the banner goes away, the board refreshes and the outbox sends.
- **Outbox.** Every answer, note and review Post / Don't post goes into one IndexedDB outbox the moment you click, with a client id (`crypto.randomUUID`) and the click time. The outbox sends strictly in click order, one item at a time (a lock keeps two flushes from sending the same item). Each item shows its state: "Queued", "Sent" or "Not delivered: card closed". An answered card that would normally leave the queue stays in a small strip at the bottom left while it is queued or not delivered; once Sent it behaves as before. Dismiss clears a not-delivered item.
- **Server side.** The client id goes in the `X-Client-Id` header of `POST /__ab/webhook`. The server stores it in `client_writes` (`schema.sql`) and applies each id once: the same id again returns the first reply. A write for a card that is closed, archived, already answered by a different client id, or superseded (`superseded_by`) is refused with `409 {"error":"card_closed"}` and is not applied to the replacement card. "Already answered by a different client id" means on the card's current copy: a re-raise (same id, `ab raise`) stamps `reraised_at` on the card, and an answer given before it never closes the new copy, so an answer sent from a browser still showing the old copy is delivered. A re-raise that reopens a card he wrote on prints his answer if the bot had not read it yet (`unread_answers` in the `ab raise` output and a stderr line), and it stays NEW in `ab context`.

## Backups

An hourly dump of the live database is committed to the private `aribennett1/eric-skills` repo as `backups/board.sql`. `start.sh` keeps that loop running in tmux session `board-backup`. It never commits `.env`, tokens, or webhook secrets. Box restore notes are in that repo's `ops/RESTORE.md`.

## License

MIT

## Answers are stored on the board

When Eric answers a card in the browser, the server records the ask and stores the answer on the card in the same write (`ab ask`). It does this whether or not the wake webhook is up, so an answered card stays answered after a refresh, in another browser, and after a bot re-raises it (`ab raise` refuses an answered or archived id; a bot that wants to ask again uses a new id). Nothing depends on browser local storage or on a bot following up. `ab heal-answers` closes any card that has his answer recorded but no stored answer, and is safe to rerun.

Every bot wake is followed until the bot acts. After Eric's answer on a board item, or a wake the PR watchers send (pr-watch to Engineer, review-push-watch and pr-opened-watch to QA), the server waits for a bot write tied to it: a reply, review-status, rewritten draft, raise, clear or linked notify (for a PR: one by the woken bot that names the PR). If none lands within 30 minutes it wakes the same bot again through its own webhook (`ask.rewake` or `bot.rewake`, "reminder N of 3"), up to 3 retries 30 minutes apart, and leaves Eric one notification per miss naming the bot, what it was for and the next try in ET. A webhook that refuses uses up a retry. After the third retry and 30 more quiet minutes a last notice says the bot never acted. The notice clears when the bot acts. Closed items are skipped, nothing fires Friday 1 PM to Saturday 9 PM ET, and only answers after the backstop first ran count. Targets live in `wake_targets` (answers' first outcome in `ask_rewakes`); every attempt is a `bot_wake_log` row with task `rewake` (`src/rewake.ts`, `src/bot-wake.ts`).
