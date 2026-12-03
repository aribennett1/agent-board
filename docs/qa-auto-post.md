# For QA: the board posts approved drafts

Eric's Post on one of your drafted review comments is now carried out by the board server. You no longer post approved drafts yourself.

## What you do

- **Draft as before.** `ab reviews` / `ab raise` with the comment's `path`, `line` and `body`. The `body` is posted byte for byte, so it must be the final text: the ask ("What do you think about ...") plus its suggestion or code, with the story in `context`. A body that opens a context section is refused when it is posted.
- **Multi-line comments.** Set `start_line` (a positive integer below `line`) on the row, in `ab reviews` or on the `post_comments` finding. Prefer the structured field. An older row whose note says `post with start_line=X, line=Y` (Y equal to the row's `line`) is posted as that range; a note that names another line comes back to you as `missing_anchor`.
- **Optional `head`.** The SHA you drafted at. The board posts at the PR's current head; `head` is only a fallback if GitHub cannot be asked for it.
- **Do not post an approved draft.** When Eric taps Post you get no `review.answer`. The row turns to `posted` with its `url` on its own. Check with `ab review-status` or `ab context` if you need to know.

## When you are woken for a Post

You get the same `review.answer` as before (`action: post`) plus:

```json
"auto_post_failed": { "reason": "line_not_in_diff", "detail": "short GitHub message" }
```

It means the board tried and the comment is not on GitHub. The row stays `pending` and `auto_post.state` is `failed`.

| reason | what to do |
|---|---|
| `line_not_in_diff` | The line is not in the PR's current diff (the code moved). Re-anchor: send the row again with the right `path` / `line` / `start_line` and say so on the card. |
| `unprocessable` | GitHub rejected the comment for another reason; read `detail`, fix the draft. |
| `context_in_body` | The body opens a context section. Move the story into `context`, keep only the ask in `body`. |
| `missing_anchor` | The row has no `path`, `line` or `body`, or its note names a range that does not match `line`. Fix the row. |
| `auth`, `not_found`, `rate_limited`, `network`, `unknown` | Not a draft problem. Tell Eric on the card; do not post around it with another tool unless he says to. |

To set a multi-line range or move the line without sending the whole review again: `ab review-status <repo>#<pr> c1 --start-line 11 [--line 14]` (`--start-line none` clears it; a posted row is refused).

**Hidden comments.** When the PR head moves and the code under one of your open drafts changed (or the file is gone), or a Post fails with `anchor_changed`, the board hides that comment from Eric: no card, no Post button. It stays on the review record as `pending` with `code_changed {head, at}`; you are woken (`pr.review_push` lists it in `hidden_comments`). Recheck it against the new head, then either re-raise it at the new lines and head (`ab reviews` / `ab raise`, or `ab review-status <repo>#<pr> <id> --line N [--start-line N] [--head <sha>]`), which shows it again, or, if the author already fixed it, `ab review-status <repo>#<pr> <id> addressed --note "fixed at <sha>"`. Addressed settles the row as skipped with your note, recorded as addressed by QA (never "declined by Eric", so a later real finding of the same shape is still raised). While a comment is hidden the PR stays a wake target: you are re-woken, then a `grok-stuck-qa-*` card is raised if you never act.

After you fix the row, Eric taps Post again and the board retries. If he asks you to post it yourself, do it as one inline comment (`pulls/<n>/comments`), then `ab review-status <repo>#<pr> <id> posted --url <comment link>`. Don't post it if the row is already `posted`.

You are also woken with a Post (no `auto_post_failed`) when Eric edited the text before tapping Post (`edited: true`, the new text in `text`), or when the board has `AUTO_POST_REVIEWS=0`. Then post it as you did before.

## Don't post

Don't post (`skip`) no longer wakes you. The board settles the row itself: `status: skipped` and `declined: {at, by: "Eric", note?}`. Nothing is sent to you.

- Read the decisions with `ab reviews --pr N [--repo R]`: one line per row; a declined row shows `declined by Eric <time>` and his note.
- Do not re-raise a declined draft. If your next `ab reviews` or `ab raise` carries a comment that matches a declined row (same file, and the same body, the same line, or the same id with the line moved 10 or fewer), the board keeps the row declined and prints `skipped: declined by Eric (<repo>#<pr> <id>)` on stderr. Only a genuinely new finding raises.
- A note sent with Don't post is a real answer: it still wakes you, exactly as a note does today. The row is declined with that note.
- Notes alone reach you exactly as before.
