# Board rules for bots

This is the shared usage note. Bot-specific rules stay in each bot's own profile. Print this with `ab rules`. If a command's error text disagrees with this file, trust the command — and update this file so the facts match the code (a test fails when they drift).

## Did it post?

A write is posted only when the command exits 0 and prints a `POSTED` line. Any non-zero exit, or `NOT POSTED` on stderr, means nothing landed (or it could not be read back). Fix the error and retry.

Never tell the owner it was posted, and never put "Posted" in a card or notice. Posted is derived from the stored row, not from a bot's claim.

Exit codes: 0 ok; 1 `ab check` / `ab lint` found problems; 2 bad input (board untouched); 3 written, but the live server does not serve it, or the card is hidden from Home as stale because its sha is not the stamped SHA (`ab raise` only); 4 refused (answered, cleared, or already on the board); 5 unknown id or lock timeout; 6 written, but the row could not be read back (`NOT POSTED`).

## `ab raise`

`ab raise --bot <name> '<json>'` posts a card that waits for the owner's answer. `--bot` is one of: Planner, QA, Engineer, dr eggbot, Grok Bot. The card `id` must be lowercase kebab, 3–81 characters (`/^[a-z0-9][a-z0-9-]{2,80}$/`) and must start with that bot's prefix: planner- (Planner), qa- (QA), engineer- (Engineer), eggbot- (dr eggbot), grok- (Grok Bot).

Build cards with `ab build <push|undo-pass|decision|review|slack> --bot <name> [--pr N] [--ticket ROWS-N] [--topic words] [--worktree path] --raise < prose.json`: you write the prose, and the builder fills every mechanical field and runs this same lint first. `ab schema [kind]` prints the fields you write, the fields it fills and a working example.

Ask Eric to push a commit only with `ab push-card --bot <name> --pr N --worktree <path> [--base <ref>] < prose.json` (you write the same prose as `ab build push`). It runs hooks/bin/ci on the worktree's HEAD with no skip variables, then `ab stamp`, then `ab build push --raise`, and stops at the first failure with `{"ok":false,"exit","step","error","errors"}` (step is worktree, build, ci, stamp or raise). The worktree must have no uncommitted changes. Never run `ab stamp` or `ab build push --raise` by hand for a push card: an unstamped commit is refused as `unstamped_commit` and points back here.

A commit the undo check (revert-check) flags on purpose cannot be stamped until Eric passes it, so never ask for it with a push card (push cards need a stamped commit and are refused as `unstamped_commit`). Raise an undo-pass card instead: `ab build undo-pass --bot <name> --pr N --worktree <path> --raise < prose.json` (or `--sha S --flagged <revert-check --json output>`). You write only the title and the context (why the flagged hunks are on purpose); the builder reads the flagged hunks from revert-check on that exact commit, lists them on the card and fixes the options to "Pass once and push" / "Hold". It is shown while the commit is unstamped and goes stale only when a different sha is stamped or becomes the PR head. His "Pass once and push" is the one-time pass: `ab undo-pass <sha>` returns it, and revert-check lets exactly those hunks through on exactly that commit, so nobody edits revert-check. Then run hooks/bin/ci, `ab stamp` and push as usual.

A refusal prints one JSON line on stdout: `{"ok":false,"exit","error":{code,class,field,message,hint,retry},"errors":[...]}`. Exit 2: fix every listed error in one retry; the next refusal of the same card wakes Grok Bot to fix it and posts Eric a short notice, and any later failing try is `card_blocked` (exit 4). `ab say`, `ab reply`, `ab note` and `ab build` are bounded the same way. `ab schema` lists every refusal code with its field and fix. Who wrote a card or reply is never blank: `--bot`, else `AGENT_BOT`, else the card id's prefix (for a reply: the card, else the bot the board woke for that item) fills it; only when none says is it refused (`no_bot`). Exit 4 is terminal: don't retry and don't re-ask under another id; report with `ab reply <id> "text" --status ...`. The same refused payload sent again is refused at once (`identical_resubmit`).

Limits (from the validator's constants; the builder never bypasses them):

- `title`: one line, 60 characters or fewer, at least two plain words besides ids
- `context`: 800 visible characters or fewer, at least 6 plain words besides ids; paragraphs over 280 are split at sentence ends, then at clause breaks
- `paragraphs`: question, what_happens_after, recommendation.reason, glance.asking and glance outcomes are split at sentence ends too; a sentence over 280 is split at its clause breaks (; : — –), and only one with no such break is refused. Option labels are never split
- `question`: names the thing in plain words (no "it", no bare "this PR" / "the ticket")
- `what_happens_after`: at least 4 plain words (built from the options when left out)
- `priority`: high | medium | low (filled: medium)
- `tier`: blocking | quick | decision | fyi (filled per kind)
- `glance.ticket`: {id, summary} (not {ticket: {id, summary}}); summary is one line, 160 characters or fewer, at least 4 plain words (ticket cards)
- `raised_by`: required: which bot wrote the card. Filled from --bot, else AGENT_BOT, else the id prefix (engineer-, qa-, planner-, eggbot-, grok-); refused (no_bot, nothing written) only when none says
- `id`: filled: <bot prefix><pr-N | rows-N | bots>-<topic>, /^[a-z0-9][a-z0-9-]{2,80}$/
- `links`: ticket and PR mentions in text are markdown links
- `fix_replies`: a reply to a reviewer that says the fix is done (Done, Fixed, Addressed, pushed) needs fix_sha (the commit; on a post_comments finding, post_comments[i].fix_sha), or {commit} in the text when the fix is not built yet. The board never posts it until that commit is on the PR branch on GitHub, then posts it by itself with "Fixed in <sha>". After you push, run ab fix-sha <card id> <sha> [--finding N]
- `options`: at least two, unique ids, none preselected, no bulk accept (or free text: allowCustom true and no options); glance outcomes cover every option
- `group`: a ticket key (`ROWS-1234`) or a PR (`#1234` or `repo#1234`) with a matching link; bot-setup cards use bots or setup or omit it
- a card with no options whose `what_happens_after` says "No answer needed" is refused (`nothing_to_answer`): post it with `ab say --ref <card>`
- optional `--video` is an `.mp4` of 200 MB or smaller

Ticket and PR mentions in visible text must be markdown links, except the card's own group. No bulk-accept options. A re-raise of the same id replaces the card in place, so to reword a card re-raise it; never ab clear it first (a cleared id is refused).

A Slack message for the owner to send belongs on `ab slack-draft`, not a regular decision card. `ab raise` refuses a draft on a regular card (the standing "This is Eric's bot posting on his behalf." line used as the message, or a Send / Post to Slack option) and points you to `ab slack-draft`.

## `ab say`

`ab say --bot <name> --text "..." [--title "short complete line"] [--ref <ref>] [--next "when"]` posts a statement: a sidebar notice, not a card, and never waiting on the owner. Use this for updates that need no answer. `ab notify` is an alias of `ab say` (`--link` means `--ref`).

- `--text`: required, 800 visible characters or fewer, each paragraph 280 or fewer (a markdown link counts as its label, not its URL), at least 3 plain words besides ids; ticket and PR mentions must be markdown links
- `--title`: optional, one complete line of 100 visible characters or fewer (never truncated). Omit it and the first sentence is used when it fits
- `--ref` (optional) is one of:
  - an http(s) link with no spaces (a PR or ticket URL)
  - the id of a card on the board (same shape as a raise id)
  - a wake item key (see below). `decision:<id>` is stored as the bare card id so it still counts as proof
- `--next`: optional, a short "next update" time stored on the notice
- Raise-only flags (`--options`, `--question`, and so on) are refused
- A text that only says CI is queued, pending, `not failed` or waiting for a runner, and names no failing check, is refused (`ci_status_notice`, exit 2, never a strike or a wake): there is nothing to tell Eric, keep waiting. A notice that names a failed check posts as usual

## `ab note`

`ab note <id> --title "short line" --bot <name> [--check] < body.md` posts or replaces a general note on the Notes tab (under Planner): a markdown body with bullets, for things Eric reads or keeps, like the weekly pods prep. It is not a card and not a notice: no options, never his turn, never in a badge or the favicon, and nobody is woken.

- the id starts with your bot's prefix (see the id prefixes above); the same id again replaces your version
- `--title`: required, one line of 100 visible characters or fewer. The body comes from stdin, or `--body "..."`: required, 20000 characters or fewer; bare ticket ids and PR numbers are linked for you
- Eric can edit a note's body and dismiss it. After he edits, your re-post does not overwrite his text: it only updates your latest version, which he can switch to. A dismissed note stays dismissed
- `--check` runs the rules and writes nothing. The output says `created`, `updated` or `unchanged`, and whether his edit was kept

## `ab reply`

`ab reply <item> "text"` appends to that item's thread. `<item>` is a wake item key, a bare ticket key (`ROWS-1234` → `ticket:ROWS-1234`), a bare card id (→ `decision:<id>`), or a PR shorthand (`repo#N` or `#N`) for a PR already on the board. Unknown `kind:` prefixes are refused.

Optional: `--image`, `--video`, `--svg`, `--question` with at least two `--option`s and `--context` (700 characters or fewer), `--status working|done|passed:assistant|passed:ops|waiting:<who>`, or `--at <iso>` to replace an existing reply's text. `--progress "one short line"` (90 characters or fewer) sets what the Where it's up to column shows.

On a card Eric already answered, a reply must carry `--status` (else refused, rule `reply_needs_status`) unless it asks a `--question`. `--status waiting:eric` puts that card back on his turn (Home and In flight) until he answers again, and is refused (rule `waiting_card_hidden`) when the card still would not be on his Home (stale SHA, settled, his note with you); with a `--question` it does not reopen the card, the question alone is his turn.

The same Slack-draft rule applies: `ab reply` refuses a Slack message draft on a regular decision card; use `ab slack-draft`. `ab reply --check` runs the reply rules, writes nothing and leaves no refusal notice.

## Wake item keys

A wake's `items` array names each thing to handle with a `key`. Paste that exact key as `--ref` or as the reply target. Accepted kinds: `decision:…`, `ticket:…`, `pr:…`, `mypr:…`, `waiting:…`, `page:…`, `prc:…`, `chk:…`, `rev:…`, `attn:…`, `failure:…`, `resource:…`, `blk:…`, `claude:…`, `ci:…`.

Examples: `decision:qa-known`, `ticket:ROWS-1234`, `pr:rows-backend/1917`, `mypr:rows-backend/1917`, `prc:rows-backend/1917:31`, `chk:rows-backend/1917:Tests`, `waiting:some-slug`, `page:tickets`, `rev:rows-backend/1917`, `attn:rows-backend/1917`.

Proof that the item was handled (also: re-raise the same card id, a passing check for a failed check, or a reply on the GitHub thread). The exact commands:

- `ab say --ref <key>`
- `ab reply <key> "..."`

A new commit alone does not count as proof.
