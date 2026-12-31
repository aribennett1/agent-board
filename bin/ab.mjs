#!/usr/bin/env node
// ab: the ONLY supported way to raise, answer, clear, restore or check a decision on the Action Board
// (the SQLite board database, AGENT_BOARD_DB, served by the board server). Run it from anywhere: paths are found from this file.
// Any command with --help or -h (or ab help <cmd>) prints its section below and exits 0.
// `ab raise` writes the board, confirms the live server serves it, and only then prints
// the chat-card payload. No board write => no card text => no chat-only decision.
//
//   ab raise --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> '<json>' | ab raise --bot Planner < decision.json
//     The card fields, limits and a working example live in ONE place: `ab schema [push|decision|review|slack]`, generated from the
//     validator's own constants. Prefer `ab build <kind> --bot <name> [--pr N] [--ticket ROWS-N] [--topic words] [--worktree path] --raise < prose.json`:
//     you write only the prose; it fills id, group, card_ref, sha, priority, tier, estimate, option ids and glance, and preflights with this lint.
//     A refusal prints {"ok":false,"exit","error":{code,class,field,message,hint,retry},"errors":[...]} on stdout and every problem on stderr.
//     Exit 2: fix every listed error in ONE retry; the next refusal of the same card wakes Grok Bot and logs it in the activity log (no notice to Eric).
//     Exit 4 is terminal (answered, cleared, archived, identical resubmit, the same question under a new id, a second open QA ready card
//     for the same commit, an OK Eric already gave in the last 7 days): do not retry and do not re-ask under another id;
//     report with ab reply <id> "text" --status <working|done|waiting:eric>. --check lints only (a refusal exits 1 with {"ok":false,"check":true,...}),
//     writes nothing, wakes nobody. Exit 3: written, but the live server does not serve it, or Home hides it because its sha is not the
//     group's stamp or head (run hooks/bin/ci and ab stamp, then re-raise). On success prints {"ok","board":"live","posted","card":{...}}.
//     optional --video <path to .mp4> (200 MB or smaller): copied into replies; a re-raise without --video keeps the stored video.
//     A generic Planner plan card on a ticket whose approach Eric already approved is not raised: it goes straight to QA and prints
//     {"ok","routed_to_qa":true,"card_raised":false,...} (src/plan-autoroute.ts). --changed / --force-card raise it normally instead,
//     because the plan changed or needs his call.
//     A card that posts a comment on GitHub (post_text, or one option with post_text, plus answers_comment for a reply) shows that text in an
//     editable field with ONE Post button and Don't post. When Eric taps Post the BOARD posts exactly the text in the field (a PR comment, or a reply in
//     the thread when answers_comment.url ends #discussion_r<id>) and nobody is woken; you never post it and never run ab posted for it. Don't post wakes
//     nobody. So do NOT raise "Post as written" / "Edit, then post" / "Don't post" options: no "edit" option, and no skip option either. Raise just
//     post_text with answers_comment for a reply in a thread, or options:[{id:"post",label:"Post",post_text:"..."}] for a NEW top-level PR comment
//     (a top-level post_text without answers_comment is refused by post_approval_fields); old cards with those options still work. Cards that edit an existing comment
//     (current_text + post_text) are unchanged. If the post fails the card shows the error and stays open.
//   ab build <undo-pass|decision|review|slack> --bot <name> [--pr N] [--repo R] [--ticket ROWS-N] [--topic words] [--worktree path | --sha S] [--flagged file] [--priority p] [--id id] [--raise] [--check] [--changed|--force-card] < prose.json
//                                                      Builds a card from prose only and preflights it with the raise lint (every problem at once, structured,
//                                                      exit 2, nothing written, nobody woken). --worktree reads the sha from git HEAD. Without --raise it prints
//                                                      {"ok","card"}; --raise posts it via ab raise (exit code and output are the raise's). push is retired (refused).
//                                                      --check builds and lints only (with --raise too, the raise runs with --check); --changed / --force-card
//                                                      are passed on to the raise (see raise above).
//                                                      undo-pass: "let the undo check pass these hunks once and push <sha>", for a commit revert-check flags on
//                                                      purpose (it cannot be stamped until Eric says yes). The hunks come from
//                                                      revert-check's JSON report, run in --worktree (REVERT_CHECK, default /workspace/eric-skills/hooks/bin/revert-check)
//                                                      or read from --flagged <file>; the question and options (Pass once and push / Hold) are fixed.
//   ab undo-pass <sha>                              read-only: the hunks Eric passed once on <sha> (an undo-pass card he answered "Pass once and
//                                                      push" in the app or chat) as {"ok","sha","passes":[{id,pr,group,sha,answered_at,answered_by,answer_label,hunks}]}.
//                                                      revert-check runs this and lets exactly those hunks through on exactly that commit.
//   ab schema [undo-pass|decision|review|slack] [--json] [--full] [--fresh]   The one card schema: limits from the validator's constants, the prose
//                                                      you write, the fields the builder fills, and a built example that passes lint. Short by default
//                                                      (examples only for the named kind); --full adds every refusal's fix and every example; --json is
//                                                      always whole. Printed once per bot session, then "unchanged (<hash>)"; --fresh reprints.
//   ab say --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> --text "..." (or --text - to read stdin) [--title "short complete line"] [--ref <card id, PR/ticket link, or wake item key>] [--answers <ask id>] [--eric-said "<what Eric said, where/when>"] [--next "1:15 PM ET"]
//                                                      [--link <url>] (same as --ref; give one of them) [--check] (lints only, writes nothing)
//                                                      A STATEMENT. It becomes a sidebar NOTIFICATION when it answers a question Eric asked: --answers <ask id>,
//                                                      or his open free-text question on the --ref item (src/notices.ts eligibleAsk); OR when Eric authorized it
//                                                      outside the board (chat, voice call, group chat): --eric-said "<what Eric said, where/when>" with --ref <card id>
//                                                      to point at a card, e.g. ab notify --bot QA --text "..." --ref <card id> --eric-said "Eric asked on the call".
//                                                      Then the text lint applies
//                                                      (800 chars, 280 per paragraph, ticket/PR mentions as markdown links) and it prints the notice id. Anything else
//                                                      (progress, "pushed", "reviewed", CI status, "raising a card") goes to the ACTIVITY LOG instead, exit 0, with
//                                                      a completion record for the --ref item: {"ok":true,"posted":null,"channel":"activity","activity_id","completion_id"}.
//                                                      Raise-only flags (ab raise's --options, --question and the like) exit 2. Never counts as waiting on Eric.
//                                                      An --answers id that is not an open question of his exits 2 (bad_answers) with the line kept in the
//                                                      activity log only. The same line on the same item within a few minutes is not added again ("deduped":true, exit 0).
//                                                      Text naming a card id Eric cannot see (cleared, answered, archived, unknown) exits 2 (card_not_open).
//   ab done <item key> --bot <name> --outcome <done|fixed|replied|waiting|not_needed|escalated|failed> [--until <condition>] [--sha S] [--url U] [--note "..."]
//                                                      records structured completion evidence for a wake item (src/completion.ts). Nothing reaches Eric.
//                                                      A claim only: pr-watch still needs GitHub state (passing check, thread reply) to close the item.
//                                                      --until (only with --outcome waiting, comma-separated): change (default), head_change, reviewer_state,
//                                                      non_repeat or reply_from:<login>. On a PR comment item, new comments in that thread (and repeat waiting
//                                                      notes by the same author on the same file) do not wake Engineer until it holds (src/thread-wait.ts).
//                                                      --until with another outcome, or an unknown token, exits 2 (until_needs_waiting, bad_until).
//                                                      Also writes an activity-log row. <item key> may be a card id, an https link or a work-ledger id.
//                                                      -> {"ok","id","item_key","outcome","created_at"}
//   ab activity [--bot B] [--pr repo#N] [--since ISO] [--limit N] [--json] [--full]
//                                                      reads the activity log (newest first): routine work that is neither a card nor a notification.
//                                                      15 rows by default, --limit up to 50, texts clipped; --full lifts both.
//   ab auth check|list|grant|revoke|use ...           persistent authorization (src/authorization.ts); a new sha never invalidates it.
//                                                      check exits 3 with {"ok":false,"rule":"no_authorization"} when nothing covers it.
//                                                      grant is Grok Bot only (Eric's chat words); his board answers grant by themselves.
//                                                      check --pr N [--repo R] [--ticket ROWS-N] [--branch B] | list [--pr N] [--ticket T] [--all]
//                                                      | grant --bot "Grok Bot" --source <ref> --quote "Eric's words" --said-at ISO --scope "what" [--pr N --repo R]
//                                                      [--ticket T] [--branch B] [--work-item K] | revoke <id> --reason "..."
//                                                      | use <id> --action push --sha S --outcome <minted|pushed|refused> [--pr N] [--branch B] (recorded by the push hooks)
//   ab assistant '<json>' | ab assistant < finding.json
//                                                      posts an assistant finding or proposed bot change on the Dr. Assistant tab
//                                                      (#assistant). Same title/context/question rules as raise, plus required
//                                                      "rule" and "bot" (which bot this is for). A single finding also needs
//                                                      "seen" and "proposed_fix". A group of fixes uses "fixes": [{"id","seen",
//                                                      "proposed"},...] (shown as a table) and usually "multiSelect": true.
//                                                      Optional "svg": a small SVG diagram on the card (sanitized: no scripts,
//                                                      handlers or outside links). Optional "details" can add short bullets.
//                                                      Usual options: each fix id, plus Apply none / Change something; none
//                                                      are preselected; the owner can also answer in his own words. Answers come
//                                                      back as decision.answered (or item.message for a note on the card).
//                                                      A re-post of the same id updates the open card in place.
//                                                      Takes raise's [--bot <name>] [--check] [--video <path to .mp4>] too (same code path).
//                                                      -> {"ok","board":"live","card":{...,"section":"assistant","bot","rule",
//                                                      "seen","proposed_fix","decision_id",...}}
//   ab slack-posted <card-id> --channel C… --ts 1234.5678 [--permalink https://…] [--bot <name>]
//                                                      only for a message that went to Slack some other way (the board posts a Send
//                                                      itself, so after a slack-draft card you never run this). Records where it went
//                                                      on the card and in the log. The board shows "Waiting on product" on the
//                                                      Planner ticket, and the Slack reply checker (src/slack-replies.ts, off until
//                                                      SLACK_USER_TOKEN or AB_SLACK_BOT_TOKEN is set) watches the thread. -> {"ok","id","slack_posted"}
//                                                      Board-only: [--board] [--text "posted text"] is the board's own record after it posted a Send itself
//                                                      (src/slack-send.ts): it also clears any send error and stores the posted text.
//   ab posted <card-id> --url https://… [--id N] [--bot <name>] [--board] [--text "..."]
//                                                      the board's own record that a GitHub comment card was posted (src/github-post.ts); bots never run it.
//   ab send-error <card-id> [--message "..."] [--maybe-posted]
//                                                      the board's own record of a failed Send / Post (slack-error is the old name); no --message clears it.
//   ab slack-error <card-id> [--message "..."] [--maybe-posted]   the old name of ab send-error (same flags).
//   ab fix-sha <card-id> <sha> [--finding N]       The commit that holds the fix a reply claims; the board posts the reply by itself once it is on the PR branch.
//                                                      Never posts anything itself. A card with several findings needs --finding N; an already posted reply or
//                                                      settled finding exits 4, a card that is not a GitHub reply exits 2, unknown card exit 5. -> {"ok","id","fix_sha"}
//   ab answers-comment <card-id> --url <comment URL> --bot <Grok Bot|the card's bot>
//                                                      names the comment an answered, unposted GitHub reply answers: a review thread (…/pull/N#discussion_r<id>)
//                                                      or a top-level PR comment (…/pull/N#issuecomment-<id>) on the card's PR. Keeps Eric's answer, his approval
//                                                      and the hold; a reply handed back (post_hold returned, e.g. "can't tell which comment this answers")
//                                                      is queued again and the board posts it by itself. Never posts. Bad input exit 2, posted or unanswered
//                                                      card exit 4, unknown card exit 5. -> {"ok","id","answers_comment","requeued","post_hold"}
//   ab post-hold <card-id> [--reason R --message M --text T [--sha S] [--attempt N --next ISO]]   Board-only outbox: a reply Eric approved, held for its
//                                                      fix commit (--sha), queued after a GitHub error (retry: --attempt, backoff until --next), or handed back
//                                                      (no --message clears it). R is needs_sha, not_on_branch, retry or returned; --reason and --text go with --message.
//   ab slack-draft --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> --id <id> --channel-id C… --channel "#name"
//                                                      --text "..." --why "..." --group ROWS-1234 --card-ref <url>
//                                                      [--thread ts] [--thread-link url] [--title "..."] [--priority high|medium|low]
//                                                      [--text-file f]  or  ab slack-draft --bot QA '<json>'
//                                                      [--link url] is the same as --card-ref; [--check] lints only; [--video <path to .mp4>] as for raise.
//                                                      raises a Slack draft card. Eric sees a preview, can edit the text, and
//                                                      taps Send to Slack or Don't send. NEVER POST A SLACK DRAFT YOURSELF: when he taps
//                                                      Send the board posts his text (edited or not) to Slack as him, and you then get
//                                                      {event:"slack.sent", permalink, ts, text, ...}: it is already posted, do not post
//                                                      it again and do not run ab slack-posted. If Slack fails, the card shows the error,
//                                                      stays open for another tap, and you hear nothing. Don't send arrives as
//                                                      {event:"decision.answered", action:"decline"}: post nothing.
//                                                      action:"revise" (text = Eric's note, verbatim) means REVISE THE DRAFT,
//                                                      DON'T SEND: post nothing, then re-raise the same id with a new slack.text.
//                                                      His note clears the card from his turn and the board (pending_bot) until
//                                                      that re-raise brings it back fresh (src/card-lifecycle.ts).
//                                                      A note on a review finding parks it the same way; replying on the card
//                                                      (ab reply decision:<id> "...") without rewriting the draft hands the finding
//                                                      back to Eric, so give that ab reply --status working to keep it parked.
//                                                      slack.text must start with "This is Eric's bot posting on his behalf."
//                                                      A bot must never post a Slack draft; only the board posts it, after his Send.
//                                                      Same group/card_ref/id-prefix rules as raise. -> {"ok","board":"live","card":{...}}
//   ab notify --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> --text "..." [--next "1:15 PM ET"] [--link url] [--eric-said "<what Eric said, where/when>"]
//                                                      [--title "short complete line"] [--answers <ask id>] [--check]: as for ab say.
//                                                      [--eric-said "<what Eric said, where/when>"] + [--ref <card id>]: Eric authorized this notification outside the
//                                                      board (chat, voice call, group chat), so it is a notification even without a question of his.
//                                                      Example: ab notify --bot "dr eggbot" --text "A new card is up." --ref <card id> --eric-said "Eric asked on the call"
//                                                      (alias of ab say: same code path; --link is --ref, --next "<when>" is stored as next_update; prints posted/id/next_update/link)
//                                                      posts a short Markdown status note to the Notifications tab (starting work, a next-update time, a QA approval).
//                                                      Ticket and PR mentions in --text must be markdown links, same rule as raise.
//                                                      Acknowledging one never wakes a bot.
//   ab note <id> --title "short line" --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> [--check] [--body "..."] < body.md
//                                                      posts or replaces a GENERAL NOTE on the Notes tab (under Planner), by id: the id starts with the bot's prefix (grok-, planner-, ...),
//                                                      --title is one short line (100 visible chars or fewer), the body is markdown with bullets, from stdin (or --body "..." / --body -; no size limit).
//                                                      Same id again replaces your version. Not a card: no options, never "your turn", never in a badge or the favicon, nobody is woken.
//                                                      Eric can edit a note's body and dismiss it. If he edited it, your re-post does NOT overwrite his text: it only updates
//                                                      your latest version (he can switch to it). A dismissed note stays dismissed (a re-post is saved but stays hidden).
//                                                      Bare ticket ids and PR numbers are linked, like ab say. --check lints only (writes nothing, wakes nobody).
//                                                      -> {"ok","posted","id","status":"created|updated|unchanged","bot","title","kept_edit","dismissed"}; stderr: POSTED note <id> <iso time> <board url>#notes
//                                                      Also: --dismiss [--reason "why"] dismisses a note (tombstoned as note:<id>, kept with its text and his edit); --restore brings it back.
//                                                      Either prints {"ok","status":"dismissed|restored","id"}.
//                                                      Exit 5 when there is no live note (or, for --restore, no dismissed one) by that id.
//   ab read <id|item>                               marks the human's messages on that item as read by the assistant (blue checks on the board).
//                                                      <id> is a decision id (task:T-1:4 too) or an item key (ticket:PROJ-1, decision:<id>).
//                                                      Both ab answer and ab reply do this for their item too. Deterministic: no AI involved. -> {"ok","key","read":true}
//   ab answer <id> <opt[,opt]> --by chat|app [--at ISO]
//                                                      records Eric's answer on a card (several option ids only on a multiSelect card) and marks the item read.
//                                                      An answer on a decision or plan card about a PR or ticket also grants the authorization for that work
//                                                      (src/authorization.ts). -> {"ok","status":"answered","live","answer","authorization"?}
//                                                      Already answered: {"ok","status":"already-answered","answer"}, exit 0. Unknown id exit 5; bad option exit 2.
//   ab answer <id> --custom "text" --by chat|app [--at ISO]
//   ab answer <id> --action send --text "final text" --by chat|app [--at ISO]
//   ab answer <id> --action decline --by chat|app [--at ISO]
//   ab split-context [--dry-run] [--backup <db>]         moves a leading context story out of open drafted comment bodies into context,
//                                                        recovers missing context (backup, card, matching card finding) and lists drafts still missing it.
//                                                        --backup <db> is an earlier board database to recover from; --dry-run writes nothing.
//                                                        -> {"ok","moved","recovered","missing","dry_run"}
//   ab heal-answers                                      closes cards he answered that the board never marked answered and parks findings whose
//                                                        last word from him is a note. Safe to rerun. -> {"ok","healed","parked"}
//   ab clear <id> --reason "why"                    (tombstoned: raise refuses it later) -> {"ok","status":"cleared","id"}; unknown id exit 5
//                                                      the tombstone row (ui_tombstones table) is {id, reason, at, card}: card is
//                                                      the removed decision as it was (rows from before this have no card).
//                                                      The app's "Not relevant anymore" control clears with --reason "not relevant",
//                                                      which also settles a review card's open comments as Don't post.
//   ab review-close <repo>#<pr> --state merged|closed   the PR is over: its open comments are settled skipped, its review is marked closed (no card is derived for it again) and
//                                                      its unanswered review and GitHub-draft cards are cleared (tombstoned). The board's review-push-watch runs it when it sees the PR merged or closed.
//                                                      -> {"ok","pr","state","settled","cleared":[card ids]}
//   ab restore <id>                                 puts the card saved by the latest clear back at the end of decisions (answer
//                                                      dropped; priority, created_at, updated_at kept) and appends {id, restored, at}
//                                                      to the tombstones, so raise accepts the id again -> {"ok","status":"restored","id"}
//                                                      nothing cleared (or already restored) exit 5; cleared without a saved card,
//                                                      or already on the board, exit 4
//   ab priority <id> <high|medium|low>              sets only that open card's priority (its updated_at stays)
//                                                      -> {"ok","id","priority","was","live"}; unknown id exit 5, answered exit 4
//   ab open [--full]                                -> open Home decision ids in the database vs the live server, glance counts {waiting,tickets,others},
//                                                      priority_open {high,medium,low}, open_priority [{id,priority}] (missing = medium),
//                                                      assistant_open (open Dr. Assistant card ids; not part of --chat), stale_hidden (open cards Home hides
//                                                      because their sha moved) and problems (server down or stale, review rows no card shows). Compact by
//                                                      default: one line, served_open only when it differs; --full prints the complete pretty view.
//                                                      Exit 0 even with problems (1 only for a corrupt board).
//   ab check [--chat id1,id2] [--full]              -> same as open; exit 1 on any problem. --chat names the ids carded in chat:
//                                                      each one not open on the board, and each open card not in the list, is a problem.
//   ab work [--unowned] [--all] [--pr <repo#N>] [--json]   (work ledger: each PR blocker and review request, its owner, state and wait; --unowned = nothing covers it)
//   ab continuation register --job <launch id> < policy.json | ab continuation complete --job <launch id> [--status <s>] [--generation N]
//   ab continuation show --job <launch id> | ab continuation workflows
//                                                      Typed continuations (src/continuations.ts, PRD A3), SHADOW ONLY: nothing is ever run.
//                                                      register: a launcher (claude-launch / claude-tool), right after it prints its launch id, registers
//                                                      per-outcome policies {"policies":{"success"|"retryable_failure"|"needs_decision":{"workflow","params"}},
//                                                      "approval_ref"?:"auth:<id>|standing:<kind>","approval_expires_at"?,"decision_mappings"?:[...]}; worktree,
//                                                      branch, expected_head, bot, pr come from the run's meta.json. Only allowlisted workflows (ab continuation
//                                                      workflows) with schema-valid params; exit 2 invalid, 4 conflict, 0 ok (also when AB_CONTINUATIONS=off).
//                                                      complete: the completion callback (the claude-launch wake already runs it): revalidates head, worktree,
//                                                      generation, prerequisites and approval, persists result + would-run, then acks (exit 0, exit 1 when it
//                                                      cannot ack); duplicates are no-ops. show: the registration and its result rows (JSON).
//                                                      workflows: the allowlist with its registry version. The launcher ignores a non-zero exit.
//   ab glance < glance.json                         ({"waiting":[...],"tickets":[...],"others":[...]}; replaces the glance;
//                                                      others is optional (missing = []), each exactly {title,author,who,link},
//                                                      non-blank strings, link http(s)) -> {"ok","live","counts":{waiting,tickets,others}}
//                                                      My PRs is kept. A non-empty "parked" list is retired (exit 2: raise those as decisions).
//   ab mypr '<json>' | ab mypr [-] < mine.json      replaces My PRs: [{"repo","number","title","link","state":"draft|ready|approved|
//                                                      changes requested","ci"?:"passing|failing|pending|none","reviews"?:<int>}] -> {"ok","live","count"}
//                                                      (ab glance keeps My PRs). The GitHub refresh (read-only gh calls: CI report on failing PRs, review facts on
//                                                      changes requested) adds "gh" to the output; [--no-gh] (or AB_NO_GH=1) skips it.
//   ab pr-status <pr> --waiting-on <eric|product|qa|ci|base|engineer|reviewers>[,...] --note "..." [--card <id>] [--bot <name>]
//                                                   Engineer: run it whenever you act on one of Eric's PRs. One line on who it waits on and why; the
//                                                      newest note per PR replaces the older one. <pr>: 2114, #2114, owner/repo#2114 or a pull URL
//                                                      (default repo ROWSHR/rows-backend). --waiting-on may repeat or be comma separated (a PR can wait on several things).
//                                                      --note is 280 characters or fewer; --card (a card id on the
//                                                      board) links the note to that card. My PRs shows it as "Engineer: <note> . 2h ago". What the
//                                                      board sees itself (failing checks, open cards, conflicts, an unmerged base...) always shows; each
//                                                      kind of yours that nothing backs shows as its own chip marked from the note, and one the board
//                                                      contradicts shows small as "the board sees something else". A note over a day old, or older than
//                                                      the PR's last update, shows "may be out of date" -> {"ok","pr","waiting_on":[...],"note","card","bot","set_at"}
//                                                      A --card not on the board exits 5. Without --bot the note is AGENT_BOT's, else Engineer's.
//   ab reviews [--replace] [-] < drafts.json        upserts drafted reviews by repo+pr: [{"repo","pr","verdict","notes"?,"done"?,
//                                                      "comments":[{"id","severity":"high|medium|low","title"?,"path","line":<int>|null,
//                                                      "start_line"?:<int below line, multi-line comment>,"head"?:<sha drafted at>,
//                                                      "context"?,"body","status":"pending|posted|skipped|addressed","url"?,"note"?}]}] -> {"ok","live","set","total"}
//                                                      Without --replace other PRs' reviews stay; --replace drops every review not in the input.
//                                                      body is the ONLY text posted on GitHub: it starts at the ask ("What do you
//                                                      think about ...") plus its suggestion or code. The story for Eric (what the PR
//                                                      adds, where the code comes in, the gap, diagrams) goes in "context", shown on
//                                                      the board and never posted. A pending body with a context section ("What this
//                                                      PR adds", "Where this ... comes in", "The gap", ...) or with no context is refused (exit 2).
//                                                      post_comments on raise follow the same rule ("context"? per finding).
//                                                      [--no-gh] skips the GitHub refresh after the write.
//   ab reviews --pr N [--repo R]                     one line per row of that PR: id, status, path:line. A row Eric declined (Don't post)
//                                                      shows "declined by Eric <time>" and his note. Declined rows are never re-raised:
//                                                      ab reviews / ab raise leave them as they are and print "skipped: declined by Eric (<repo>#<pr> <id>)" on stderr.
//                                                      (same file as the row, and the same body, the same line, or the same id within 10 lines)
//                                                      Read-only. Each row also says whether Eric can see it; no drafted review for that PR exits 5.
//   ab gh-refresh                                   the whole GitHub refresh through gh (read-only on GitHub): CI failure reports and change-request
//                                                      facts on My PRs, Ready to approve on others' PRs that ask for Eric's review, and posted review comments
//                                                      deleted on GitHub (marked skipped). Writes the results on the board.
//                                                      Also re-reads every work-ledger check item still waiting on CI (ci_running, infra_rerun): one
//                                                      whose newest attempt is green at the same head resolves, and its draft's prerequisites are
//                                                      re-evaluated (none left: ready_due, so pr-watch's next pass marks it ready). src/work-ledger.ts settleStaleChecks.
//                                                      -> {"ok","live","needs_brief","approvals","ci","changes","comments","errors","work"}; needs_brief lists My PRs
//                                                      whose change requests have no up-to-date plain-words brief. work is {"prs","resolved","running","drafts","errors"}.
//                                                      Exit 2 when gh is off (AB_NO_GH or AB_NO_SERVER).
//   ab review-status <repo>#<pr> <comment-id> <pending|posted|skipped> [--url <posted comment>] [--note "why"]
//                                                      [--answer-to-question "text"] [--body "revised will-post text"] [--context "text"]
//                                                      --body follows the reviews rule above; --context replaces the board-only story.
//                                                      [--start-line N|none] [--line N] set a drafted row's anchor (QA's multi-line range:
//                                                      ab review-status repo#N c1 --start-line 11 [--line 14]); none or 0 clears start_line.
//                                                      start_line must be <= line; a posted row is refused. Status, body and note stay as they are.
//                                                      Board-only (the server's own Post, src/review-auto-post.ts): --auto-post <posting|posted|failed|holding> [--auto-sha <sha>] [--auto-next <iso>]
//                                                      [--auto-reason <code>] [--auto-attempt <n>] stores the auto-post state on the row, and
//                                                      --comment-id <id> the GitHub comment id it posted. --clear-post (with pending, board-only): the row was
//                                                      marked posted with a reply that is not its own, so its posted link, comment id and post state go.
//                                                      --code-changed <new head sha> records that the code under the row changed (row.code_changed).
//                                                      --card <id> names which card's finding when two cards on the PR number findings the same way.
//                                                      Marks a drafted-review comment, or a finding on a per-comment ops
//                                                      review card (pr201-ops-review and the like), as posted or not.
//                                                      <comment-id> is the draft id (c1) or the finding number (1, #1, f1).
//                                                      posted needs --url (the GitHub comment or review link) so the board
//                                                      can show it. If a finding could not be posted, use skipped --note
//                                                      "why" (the board shows "Not posted" and the reason).
//                                                      If the owner's finding note was a question, the answers routine must
//                                                      reply with --answer-to-question (shown as "Answer to your question")
//                                                      and, when the comment changed, --body with the revised Will post
//                                                      text. Status can be omitted when only those flags are set. Never
//                                                      leave the card showing only "You said" plus the old comment text.
//                                                      A plain ab reply on the card or PR thread (no --status) hands a parked note
//                                                      back to Eric; an ab reply --status working keeps it parked.
//                                                      No review or card for the PR, or no such comment, exits 5; a finding number on two cards
//                                                      without --card exits 2. -> {"ok","live","pr","done"?,"comments"?:[{id,status,line?,start_line?}],"findings"?}
//   ab review-status <repo>#<pr> <comment-id> addressed --note "fixed at <sha>"
//                                                      QA only: the author already fixed it. Settles the row (skipped) with your note and
//                                                      records addressed by QA; never "declined by Eric", so a later real finding of the same
//                                                      shape is not suppressed. No card for Eric. Needs --note.
//                                                      A comment the board hid because the code under it changed on the PR (row.code_changed;
//                                                      you were woken with it) is yours to recheck: re-raise it (ab reviews / ab raise with the new
//                                                      lines and head, or ab review-status ... --line N [--start-line N] [--head <sha>]) and it shows again,
//                                                      or mark it addressed. Until then Eric does not see it.
//   ab review-status <repo>#<pr> --done|--undone      marks a drafted review done (not used on per-comment cards)
//   ab review-rows [--dry-run]                       one-time move to one record per drafted review: each card with findings
//                                                      (qa-<pr>-drafts) on a PR that has a drafted review becomes that review's
//                                                      `card` and leaves decisions (save() does this on every write); closes rows
//                                                      he already answered -> {"ok","migrated","skipped","done","dropped","linked","closed","dry_run"}
//   ab detail <key> [json|-] | ab detail <key> --clear
//                                                      merges {"summary"?,"plan"?,"discussion"?:[{"author","body","at"?,"link"?}],"actions"?:[...],
//                                                      "questions"?:[{"id","question","body"?,"recommendation"?}]} into the item's chevron.
//                                                      key: ticket:PROJ-2512, pr:app/209, mypr:app/209, waiting:<slug>,
//                                                      decision:<id>, page:tickets (shown above My tickets). --clear removes the item's detail.
//                                                      A question re-sent under the same id with new words is asked again. -> {"ok","live","key","fields"}
//   ab ticket <key> <ticket.md> --plain "text" | --plain-file <f.md>
//                                                      attaches the full ticket (Markdown) and an "In plain words" summary.
//                                                      Shown in this order on the item and its focus page: ticket, plain words,
//                                                      then questions and plan. Bare ABC-123 = ticket:ABC-123. Both are required.
//                                                      -> {"ok","live","key","chars","plain"}
//   ab ticket-summaries '<json>' | ab ticket-summaries [-] < summaries.json
//                                                      merges {"PROJ-4411":"short summary",...} (one line, 120 chars or fewer each) into the summaries the board
//                                                      shows next to the first mention of each ticket key. ab lint lists PROJ- keys that have none. -> {"ok","live","count"}
//   ab plan <key> <file.md> [--context file.json] [--no-questions]
//                                                      attaches a plan file in full (rendered Markdown) plus its open questions as quick answers: the
//                                                      "Questions for the owner" section when there is one, else section 6. --no-questions attaches none.
//                                                      Bare ABC-123 = ticket:ABC-123, other bare ids = decision:<id>
//                                                      Each question needs a context paragraph: a "- Context: ..." line under it, or --context
//                                                      <file.json> mapping question ids to paragraphs ({"Q1": "..."}); a missing one exits 2.
//                                                      Answers already recorded for the same question are kept. -> {"ok","live","key","chars","questions"}
//   ab already-answered --card <id> --repeat-of <earlier card id> [--bot <name>]
//                                                      tags a card as a repeat of an earlier card he already answered (open, answered or
//                                                      archived; not itself). Capture only: nothing is woken or re-asked, the card's
//                                                      updated_at stays, and the board UI never receives the field. A raise may set the same
//                                                      optional "repeat_of":"<earlier card id>" (kept on a re-raise that leaves it out; unknown
//                                                      earlier id: exit 2). Counts (total and per bot, last 7 days) are in the telemetry
//                                                      report repeat-cards and GET /api/telemetry/health. -> {"ok","status":"repeat-tagged","id","repeat_of"}
//   ab already-answered <item> <Qid> (--quote "his earlier words" --source "where" | --superseded-by "what replaces it") [--no-note]
//                                                      marks a plan question as answered with Eric's own earlier words (or replaced by another
//                                                      question), so the board never asks it again, and adds a one-line note on the item
//                                                      (You already answered this: "..."); --no-note leaves the note out.
//                                                      No such plan question on the item exits 2. -> {"ok","live","key","question"}
//   ab ask '<json>' | ab ask [-] < payload.json      Board-only (the /__ab/webhook forwarder runs it): records what Eric sent (item.message,
//                                                      decision.answered, decision.clarify, decision.not_relevant, review.answer, or a ready ask) in
//                                                      board.asks, and stores a card answer on the card in the same write (a note parks the card instead).
//                                                      An answer on a PR or ticket card grants the authorization for that work. Same id twice: no new
//                                                      ask ("duplicate":true). Asks from before ab wipe ("before_reset"), already archived ("archived")
//                                                      or older than the 1000 kept ("dropped") are not added. One that changes nothing exits 0 without
//                                                      taking the board lock. -> {"ok","live","id","key","kind","settled"}
//   ab qa-record --bot QA '<json>' | ab qa-record --bot QA < review.json
//                                                      QA's per-criterion result for one review, stored in telemetry.db (table qa_reviews), not the board.
//                                                      {"repo":"acme/app","pr":123,"sha":"<head sha reviewed, 7-40 hex>","verdict":"approve|request_changes|comment",
//                                                       "criteria":[{"id":"tests","pass":true,"note":"optional, one line, 200 chars or fewer"},...]}
//                                                      criteria: 1 to 50, unique ids (letters, digits, - _ .); unknown fields refused. One row per criterion,
//                                                      idempotent per (repo, pr, sha, criterion): a re-run updates pass, note and the review's verdict.
//                                                      Bad input: exit 2 with the expected shape; telemetry store unavailable or off: exit 1, nothing recorded.
//   ab qa-record --bot QA --pass|--fail <repo>#<pr> <head sha> [--note "one short line"]
//                                                      The short form of the same record: one criterion, qa-review, with verdict approve (--pass) or request_changes (--fail).
//                                                      <repo>#<pr> is rows-backend#2354 or ROWSHR/rows-backend#2354 (or the PR link). My PRs shows "QA passed at <sha>" from it,
//                                                      and the ready check (event pr.ready_check) tells QA to mark a draft ready only if it passed at the current head.
//                                                      -> {"ok","repo","pr","sha","verdict","criteria","inserted","updated"}
//   ab idea --bot <name> --text "what code could do instead" [--ref <repo>#<pr>|<card>] [--fix command|check|board-rule|prompt] | ab idea --list
//                                                      file an optimization idea (src/ideas.ts). Use it when a command, check or board rule could
//                                                      prevent a miss or save a turn (prompt rules last). The board sends Eric at most one card per
//                                                      bot per day; nothing is built until he says so. --list prints the stored ideas (JSON).
//   ab video-built --ticket ROWS-N --video <mp4> --spec-sha <sha>   planner-video's result when nothing was published: Planner is woken only if no
//                                                      card carries the video within 30 minutes. A missing flag or video file exits 2.
//   ab spike-verdict --bot "Grok Bot" '<json>' | ab spike-verdict --bot "Grok Bot" < verdict.json
//                                                      Grok Bot's verdict on a box resource alert (temporary spike or real problem), stored in telemetry.db (table spike_verdicts).
//                                                      Idempotent per (resource, alert_at). Bad input exit 2; telemetry off or unavailable exit 1, nothing recorded.
//                                                      -> {"ok","resource","alert_at","verdict","created"}
//   ab ci-diagnosis <signature | ci:<repo>/<n>:<check>> --verdict code|not_ours|flaky --summary "<one line>" --bot <name> [--ttl-days N]
//                                                      caches a CI failure diagnosis by its normalized failure fingerprint (src/ci-diagnosis.ts; a failed-check
//                                                      wake names the signature). code: the summary rides on the next wake for the same failure; not_ours: the
//                                                      work ledger waits as known_failure without waking anyone (on Eric's PR after at most one board rerun);
//                                                      flaky: never rerun, Engineer is not dispatched for it again at that head. Expires after 3 days
//                                                      (--ttl-days up to 14). A ci: work item with no signature (no failure line in its log) is stored against
//                                                      the item and its head sha instead; an unknown item, or one with neither, exits 5.
//                                                      -> {"ok","signature","verdict","expires_at","check","pr"[,"per_item","sha"]}
//   ab ci-diagnosis --list                             the live diagnoses, newest first (JSON lines).
//   ab qa-escape --bot QA '<json>' | ab qa-escape --bot QA < escape.json
//                                                      an escape: QA approved at approved_sha and someone else found a problem later (table qa_escapes).
//                                                      {"repo":"acme/app","pr":123,"approved_sha":"<sha QA approved>","found_by":"bugbot|reviewer|ci|human",
//                                                       "found_sha"?:"<sha it was found on>","ref":"<comment url or id>","summary":"one short line, 300 chars or fewer",
//                                                       "criterion"?:"<the QA criterion id that should have caught it>"}
//                                                      Idempotent per (repo, pr, ref). Same exit codes. -> {"ok","repo","pr","ref","created"}
//                                                      Report counts (per-criterion pass rate, reviews, escapes) are the qa-criteria and qa-escapes telemetry
//                                                      reports and qa_criteria_7d / qa_escapes_7d in GET /api/telemetry/health.
//   ab qa-finding --bot QA '<json>' | ab qa-finding --bot QA < event.json
//                                                      finding survival log: one stage event for one finding, upserted into one row per finding (table qa_findings), not the board.
//                                                      {"fid":"rows-backend#2112:985f1a2:1","stage":"found|missed|kept|dropped|omitted|drafted|board|posted|lost|fixed|dismissed",
//                                                       "source"?:"live|replay","truth"?:"known_bug|control" (replay only),"where"?:"path:line","reason"?:"one line, 200 chars or fewer",
//                                                       "row"?:"c1","url"?:"<posted comment url>","ref"?:"<card id, commit sha or comment url>","by"?:"eric|author|bugbot|reviewer|qa",
//                                                       "rules_sha"?:"<eric-skills commit>","rules_dirty"?:false,"ts"?:"<ISO time of the event>"}
//                                                      reason is required for missed, dropped, omitted, lost, dismissed; url for posted. fid is <repo>#<pr>:<sha7>:<n>; repo, pr, sha7, n, v=1
//                                                      and bot (QA's own log fields) are accepted if they agree with the fid. A stage sets only its own columns (never clears earlier ones);
//                                                      a re-sent identical event changes nothing. Same exit codes as qa-record. -> {"ok","fid","stage","created"}
//   ab qa-finding --bot QA --import <finding-log.jsonl>
//                                                      one-shot: replays a JSONL file of those events in ts order. Blank lines skipped, a bad line is reported (never fatal),
//                                                      safe to run twice. Unreadable file: exit 2. -> {"ok","rows","applied","duplicates","bad":[line numbers]}
//                                                      Report: telemetry report qa-survival (GET /api/telemetry/health: qa_survival_7d).
//   ab supersede <id> --by <id> [--force]           marks a Home decision as superseded (not an open ask). A live
//                                                      unanswered question can only be closed by a card about the same
//                                                      PR and comment; pass --force to close it against an unrelated card.
//                                                      Unknown id (either one) exit 5. -> {"ok","live","id","superseded_by"}
//                                                      The existing form ab supersede <item> <question-id> [--by <question-id>]
//                                                      still marks a thread question as replaced.
//   ab brief <item> --bot <name>                    prints one compact brief for one work item (a PR: 2095, #2095, rows-backend#2095, a PR wake key;
//                                                      or a card id): the PR (title, branch, base, head, CI), its unresolved review threads with the
//                                                      comment text, its open and answered cards with Eric's answers, the work ledger and wait reason,
//                                                      the files changed, the last handoff notes and the commands you will likely need. About 4k tokens
//                                                      at most; long text is cut with where to read it whole. Start a fresh subagent with it for each item.
//                                                      Versioned: it ends with its version; the same brief again in the same session prints one unchanged
//                                                      line, --since <version> prints only the lines that changed (a subagent re-checking its item), --fresh all.
//                                                      It leads with NEXT (the next required operation) and what changed since the bot's last handoff;
//                                                      threads and cards unchanged since then print as one line, --full prints them in full.
//                                                      A card id not on the board or in the archive exits 5.
//   ab writes [on|off] --bot <name> --eric-said ".." the GitHub writes switch (github-writes.env). No argument: status {on, allow, file, held}. on/off
//                                                      only when Eric asked in his own words (quote them); he can also use the board's sidebar chip.
//   ab handoff <item> --bot <name> --note "what was done, what is left"   (or the note on stdin: < note.txt; --note wins when both are given)
//                                                      stores a short handoff note (1500 characters at most; longer is refused, exit 2) on the item with
//                                                      the time and the PR's head sha; the next ab brief for the item shows it. Run it when the work ends.
//                                                      A blank note is never refused: the board stores the bot's newest board message (on the item first)
//                                                      marked "(auto: reused last message)", or "(auto) no note given", and writes an activity line.
//                                                      -> {"ok","id","item","head_sha","at","chars","auto"?,"note"?,"next"}
//   ab brief '<json>' | ab brief < brief.json       stores a ticket brief on board.briefs[group]: {group, title, summary,
//                                                      ticket?, svg?, pr_stand?, decisions?, gaps?, plan_link?, ticket_link?}.
//                                                      Concise plain words and an optional diagram; never a raw ticket dump. group, title and summary
//                                                      are required; ticket is {id, summary} with a one-line summary of 160 chars or fewer. -> {"ok","live","group"}
//   ab push-card|ready-push --bot <name> --pr N [--repo R] [--worktree <path>] [--base <ref>]   checks, stamps and finds the authorization; raises no card
//                                                      hooks/bin/ci on the worktree's HEAD (no skip variables), then ab stamp, then ab auth check; stops at the first failure
//                                                      with a structured error (step, errors[]); on success prints the write-approval --authorization and push commands.
//                                                      The worktree defaults to the current directory; ERIC_CI overrides the ci path. Old card flags
//                                                      are accepted and ignored. Success -> {"ok","sha","group","steps","authorization","next"}.
//   ab ready-push --bot <name> --pr N [--repo R] [--worktree <path>] [--base <ref>]   another name for ab push-card (same flags).
//   ab stamp <group> <sha>                          records the stamped SHA for a group. Open push and undo-pass cards of that group on
//                                                      another sha are superseded (stale) at once. -> {"ok","live","group","sha","store","superseded"?}
//   ab heads <group> <sha>                          records the current PR head SHA for a group; supersedes the same cards the same way as stamp.
//   ab show <card> [--json]                         prints the card's id, bot, title/status line, then each reply in order as
//                                                      "[at <iso>] <who>: <text>" (the exact stored at, the one ab reply --at matches).
//                                                      --json prints {id, bot, title, status, why?, replies:[{at, from, text, ...}]}. Read-only.
//                                                      status is open or closed (with why) as Home sees it, n/a for a thread with no card. No card and no thread by that id exits 2.
//   ab thread <card> [--json]                       another name for ab show (same flags).
//   ab wipe --yes                                   empties the board (cards, items, PRs, reviews, details, threads, asks) and sets reset_at, so
//                                                      older asks are ignored when a browser re-syncs. Keeps ticket_summaries. Back up the board first.
//                                                      -> {"ok","live","reset_at"}
//   ab carry-cards --pr N --sha <stamped sha> [--dry-run]
//                                                      open engineer-prc-N-<comment> cards hidden only because the stamp moved get carried_sha = the
//                                                      stamp, so they stay on Eric's Home (src/carry-cards.ts). --dry-run shows what would change.
//                                                      -> {"ok","pr","sha","carried",...,"written"} (written false when nothing needed carrying)
//   ab plans [--plans-dir <dir>] [--repo R] [--author A] [--prs-json <file>] [--table]
//                                                      read-only: plan files -> status/base -> PRs -> open cards (src/plans-report.ts). Defaults:
//                                                      AB_PLANS_DIR or /workspace/plans, ROWSHR/rows-backend, aribennett1; --prs-json (or AB_PLANS_PRS_JSON)
//                                                      reads the PR list from a file instead of GitHub; --table prints a table instead of JSON.
//                                                      PR list unreadable (gh or file) exits 5.
//   ab context --bot <name> [--last N] [--clip N] [--asks N] [--since <rev>] [--page N] [--no-mark]
//                                                      the bot's compact, read-only view of its conversations with Eric, as plain text:
//                                                      its open cards, each thread cut to the last 5 messages ("(+K earlier, see
//                                                      ab context --bot <name> --card <id>)"), long text clipped, and Eric's latest
//                                                      messages to it (unread first, marked NEW). Read this at the start of every run.
//                                                      Every response is at most 24 KB: a longer one ends with the --page N to read
//                                                      next. It ends with "rev <id>"; --since <that rev> prints only "unchanged" when
//                                                      nothing changed. In a bot run the board also remembers the bot's last read: the
//                                                      same view again (this turn or a later one) prints one "unchanged since rev <id>"
//                                                      line; --fresh prints it in full. Marks the shown messages read unless --no-mark.
//                                                      --last N messages per thread (default 5), --clip N characters per text (240), --asks N of Eric's
//                                                      latest messages (8).
//                                                      A --page past the last page exits 2.
//   ab context --bot <name> --card <id> [--page N]   one card in full (any bot's, archived too): context, every thread message, unclipped.
//                                                      A card not on the board or in the archive exits 2.
//   ab context --bot <name> --full --reason "why" [--page N]
//                                                      every card of yours, closed too, unclipped, one 24 KB page at a time. Needs
//                                                      --reason. To check what Eric already decided, use ab decisions instead.
//   ab decisions [--pr N]... [--ticket ROWS-N]... [--terms "word one,word two"] [--days N] [--limit N] [--more K]
//                                                      what Eric already settled and what is still open with him, for these PRs and
//                                                      tickets, the tickets and PRs the board links to them, and these feature words
//                                                      (all bots' cards, archived too, and Eric's notes). One line per card with his
//                                                      quoted answer (240 chars) and "ab context --card <id>" for more. At most 10 hits
//                                                      (--limit up to 25) and 16 KB; "More: add --more K" pages on. Read-only. Run it
//                                                      before raising a decision card: a settled answer means don't ask again.
//   ab prune [--dry-run] [--card-days N] [--ask-days N] [--log-days N] [--notification-days N]
//                                                      moves closed cards older than 14 days (with their asks and details), notes on tickets
//                                                      and PRs older than 30 days, ui_log and ui_delivery_log rows older than 14 days and
//                                                      notifications cleared more than 3 days ago into archive_* tables in the same database.
//                                                      Nothing is deleted. Idempotent. -> {"ok","dry_run","moved":{...},"updated_at"?}
//   ab lint                                         -> {"ok","failing":[{"id","problems":[...]}]}: open decisions breaking
//                                                      the title/context/question rules above, including the 3-line paragraph
//                                                      cap and a missing diagram on relationship/flow/timeline decisions; exit 1 if any (fix with ab raise, ab reply --at, or ab plan,
//                                                      or ab backfill-titles for cards raised before titles were stored).
//                                                      Also lists open thread and plan questions with no context paragraph, bulk-accept options,
//                                                      PROJ- ticket keys with no ab ticket-summaries entry, and raw ticket dumps in details and briefs. Read-only.
//   ab rules [--full] [--fresh]                     prints the shared board-usage note (docs/BOT-RULES.md), generated from the same
//                                                      constants the CLI lints with: short by default (each section's heading and first
//                                                      paragraph), --full for every rule. Like ab help and ab schema (text, not --json): printed
//                                                      once per bot session, then "unchanged (<hash>)" while it is the same; --fresh reprints.
//   ab help [cmd] [--full] [--fresh]                the one-line index of every command; ab help <cmd> (or ab <cmd> --help) prints that
//                                                      command's section (a command with no section here, like reply, prints its ab rules section);
//                                                      --full prints this whole header. Printed once per bot session, then "unchanged (<hash>)";
//                                                      --fresh reprints. ab schema and ab activity are short by default too; --full prints everything.
//   ab backfill-titles < map.json                   one-shot: {"<decision id>":"<title>"} sets the title on open cards that have
//                                                      none (same title rules; any invalid title: exit 2, nothing written;
//                                                      card stamps unchanged) -> {"ok","wrote","set","unknown","skipped_answered",
//                                                      "skipped_has_title","still_missing"}
//   ab backfill-stamps [--dry-run]                  one-shot: fill missing created_at/updated_at from the board's log (ui_log table)
//                                                      -> {"ok","dry_run","wrote","stamped","blank","no_history","unchanged","counts"}
//   ab drop-bulk-options                            one-off cleanup: removes bulk-accept options from every card (unless it is the answer already
//                                                      given) and strips "(pick)" from option labels on cards and thread questions. Idempotent.
//                                                      -> {"ok","live","removed","relabeled"}
//   ab project-refresh '<json>' | ab project-refresh [-] < project.json
//                                                      rewrites the milestones in project.ts (the project tab) from
//                                                      {"title"?,"parent"?:{"id","url"},"updated_at"?:"<ISO with zone, default now>",
//                                                      "milestones":[{"id":"PROJ-101","done":17,"in_progress":0,"left":1,"total":18,
//                                                      "key"?,"title"?,"url"?},...]}
//                                                      Milestones follow the input order. key/title/url are kept from project.ts for a known
//                                                      id; a new id needs key, title and url. title and parent are kept when left out.
//                                                      Strict (exit 2, project.ts unchanged): milestones a non-empty array, ids
//                                                      unique with no spaces, counts non-negative integers, in_progress <= left,
//                                                      done + left == total. -> {"ok","milestones","totals":{done,in_progress,left,total},"updated_at"}
// Flags parsed elsewhere (pr-status): --waiting-on --note --card --bot
// Flags parsed elsewhere (slack-draft): --id --channel-id --channel --text --text-file --why --group --card-ref --link --thread --thread-link --title --priority
// Flags parsed elsewhere (help, schema): --fresh
// Flags parsed elsewhere (schema): --full
// Bot identity: `--bot <Name>` (or raised_by in a raise JSON) sets process.env.AGENT_BOT when it is unset, before any telemetry is
// written, so the shared box needs no per-bot env: CLI telemetry events and spawned children carry the bot. An AGENT_BOT already
// set is never overridden. A refused raise stores a short stable rule id (no_context, missing_link, cleared, answered, ...) in the
// ab.raise telemetry event's meta.rule (never the message text); the full list is in docs/telemetry.md.
// Bot turns: an ab call with a bot identity and CURSOR_REQUEST_ID is part of that bot's turn (bot + request id). Its first call writes a
// bot_turns row in telemetry.db with hashes of the board state the bot cares about (its cards, PR heads, My PRs' CI); later calls
// move the end hash, so reports can say how often nothing changed since the bot's previous turn. Hashes only; never fails or slows
// a command (src/telemetry-turns.ts, docs/telemetry.md).
// Refusals (raise, build, assistant, slack-draft, say, notify, reply, note): a bot's first lint refusal of a card is quiet (no wake, no notice);
// the next refusal of the same card within 30 minutes wakes Grok Bot and, for raise/assistant/slack-draft/say/note, writes at most one
// refusal line per bot per hour to the activity log (it does not reach Eric). Card refusal wakes wait 2 minutes and are dropped if the
// same card id then succeeds (src/refusal-debounce.ts).
// Exit codes: 0 ok, 1 check/lint found problems (also any --check refusal, and qa-record, qa-escape, qa-finding and spike-verdict
// when the telemetry store is off or unavailable), 2 bad input (including input that is not JSON) or a corrupt file, 3 written but the live
// server does not serve it or Home hides it (raise family; also ab auth check with no authorization), 4 refused for good (answered, cleared,
// archived, already on the board, already posted, identical resubmit, duplicate question; ab continuation register conflict), 5 unknown id
// or lock timeout, 6 written but the row could not be read back (NOT POSTED).
// Stamps: a new raise sets created_at (given or now) and updated_at = created_at ("added" on the card). A re-raise replaces
// the card in place (same slot), keeps its created_at (a given one is ignored) and sets updated_at = now; so does answer.
// updated_at is set by ab only, so raise refuses it as input. A re-raise also sets reraised_at = updated_at (an answer moves updated_at
// too, so only reraised_at says "a new copy"): a "someone already answered" claim from before it no longer closes the card.
// A re-raise that reopens a card he wrote on before the bot read his words prints them: {"unread_answers":[{id,at,text}]} and a stderr line;
// the retired ask stays NEW in ab context. (A re-raise never drops an answer: a final one refuses it, a written one stays an ask.)
// Writes are serialized by a lock dir (<db>.ab.lock: wait up to 10s then exit 5; stale after 30s). A corrupt board document is refused, exit 2.
// Exit 2 is also a write refused because AGENT_BOARD_DB is not the database the live server serves (raise, assistant, slack-draft, say, notify, note, reply);
// exit 3 then names the same cause.
// project-refresh uses the same kind of lock (<db>.project.lock).
// Env: AGENT_BOARD_DB (the SQLite board, default ./agent-board.db), AB_URL (default http://127.0.0.1:<PORT>), PORT (default 8787),
// AGENT_BOARD_HOST (default localhost, used for the card footer), AB_PUBLIC_URL (board link in POSTED lines, default http://<host>:<port>),
// AGENT_BOARD_REPLIES_DIR (where --video and reply images are copied, default replies/ beside the database), AGENT_BOARD_TIMEZONE
// (default America/New_York, for context, brief and decisions), AB_NO_GH=1 (skip every gh call), AB_NO_SERVER=1 (tests: no server
// checks, no gh), AGENT_BOT and --bot (the calling bot), CURSOR_CONVERSATION_ID (keys quiet refusals of a call with no bot),
// AB_LEGACY_STRIKES=1 (rollback to the old 3-strike refusal rules), ERIC_CI (push-card), REVERT_CHECK (build undo-pass).
// AB_FILE (the retired board.ts file mode) must be unset or empty: a non-empty AB_FILE exits 2.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { approvalState, changesFacts, ciReport, myReviewComments, prData, reviewCommentCheck } from "./gh-enrich.mjs";
import { buildContext, cardDetail, contextRev, paginate, PAGE_BYTES } from "../src/context.ts";
import { itemMessageKey } from "../src/wake-kind.ts";
import { searchDecisions } from "../src/decision-search.ts";
import { duplicateQuestion } from "../src/duplicate-question.ts";
import { applyPrune, boardAfter, countsOf, planPrune } from "../src/prune.ts";
import { cardTicketLinkError, linkBarePrs, linkBareTickets, refRepo, ticketLinkError } from "../src/ticket-links.ts";
import { applyCodeFences, fenceBareCode } from "../src/code-fences.ts";
import { isSlackDraft, misplacedSlackDraftError, normalizeSlack, slackDraftError } from "../src/slack-draft.ts";
import { repeatOk, repeatOkMessage } from "../src/repeat-ok.ts";
import { slackOnlyReplyError } from "../src/slack-only-wait.ts";
import { applyQuietSwap, quietSwapText } from "../src/quiet-swap.ts";
import { contextInBodyError, missingContext, missingContextError, recoverBoardContext, splitBoardContext } from "../src/comment-context.ts";
import { carryDeclined, declinedForPr, declinedOf } from "../src/declined.ts";
import { healAnswers, recordResponse } from "../src/answered.ts";
import { clearNote, NOT_RELEVANT_REASON, githubDraftOf, threadAnswerOf, threadPostWords, threadQuestionById, isRevise, isStatement, reaskItem, retireAnswerAsks, reviseAskId, carryItem, reopenForEric, replyStatusError, sentOutReplyError } from "../src/card-lifecycle.ts";
import { relatedForSupersede } from "../src/pr-comment-card.ts";
import { carryPendingBot, findingNumber, healNotes } from "../src/finding-notes.ts";
import { carryMergeOnly, markMergeOnly } from "../src/merge-only-cards.ts";
import { cardPr, reviewRepo, backfillAnswers, closeReview, declinedHit, dismissCardRows, hiddenPendingRows, hydrateRows, isDeclinedRow, clearFailedPostOnReanchor, keepsApproved, migrateCards, rowVisibility, rowVisibilityLabel } from "../src/review-rows.ts";
import { writeDecision } from "../src/review-decline.ts";
import { adoptBot, boardOp, cliObserve, hashOf, instrumentCli, openTelemetryDb, setRefusalRule, telemetryDbPath, telemetryDisabled, withTelemetryDb } from "../src/telemetry.ts";
import { logEvent } from "../src/ticket-events.ts";
import { NOTICE_TAIL, eligibleAsk, postNotice, postNoticeOnce } from "../src/notices.ts";
import { botMemoKey, onceInSession, priorRead, readArgsHash, rememberRead, sessionOf, versionedRead } from "../src/context-reads.ts";
import { migrateWake } from "../src/db.ts";
import { COMPLETION_OUTCOMES, isOutcome, recordCompletion } from "../src/completion.ts";
import { isValidUntil, waitEvidence } from "../src/thread-wait.ts";
import { listActivity, recordActivity } from "../src/activity.ts";
import { activeAuthorizationFor, authorizationsFor, authorizeFromAnswer, grantAuthorization, recordAuthorizationUse, revokeAuthorization } from "../src/authorization.ts";
import { attentionEvent } from "../src/attention-telemetry.ts";
import { reportFailureDetached } from "../src/failure-hook.ts";
import { scratchBoard } from "../src/failure-hook.ts";
import { deferRefusalWake, clearRefusalWake, HANDOFF_REFUSAL_DEBOUNCE_MS } from "../src/refusal-debounce.ts";
import { confirmPost, postedLine } from "../src/bot-posts.ts";
import { noticeTitle, noticeTitleError } from "../src/first-sentence.ts";
import { dismissNote, noteError, NOTE_USAGE, postNote, restoreNote } from "../src/page-notes.ts";
import { parseSpikeVerdict, saveSpikeVerdict, SPIKE_VERDICT_USAGE } from "../src/spike-verdict.ts";
import { importQaFindings, parseQaEscape, parseQaFinding, parseQaRecord, parseQaShort, QA_ESCAPE_USAGE, QA_FINDING_USAGE, QA_PASS_USAGE, QA_RECORD_USAGE, saveQaEscape, saveQaFinding, saveQaRecord } from "../src/qa-record.ts";
import { turnHooks } from "../src/telemetry-turns.ts";
import { sectionBytes, cardBlockBytes } from "../src/telemetry-exec.ts";
import { migratePrNotes, parsePrNote, savePrNote } from "../src/pr-note.ts";
import { afterError, allRaiseProblems, closedCardRefusal, botOfKey, wokenBotOf, callerBot, fillAuthor, groupLinkError, optionsShapeError, lintRaise, sqlBoardIO, writeLog, writeRaise, ALLOWED, BOARD_BOTS, BULK_RE, EMPTY_BOARD, ID_RE, PRIORITIES, SAY_MAX, SAY_MIN_WORDS, assistantFieldError, cardKnownIn, bulkProblems, contextParaError, detailsError, detailsText, findingNumberOf, isBlank, isPerFindingReviewCard, isPriority, isPushCard, nonBlank, PUSH_CARD_RETIRED, paragraphError, postApprovalError, priorityOf, raiseShapeError, rawTicketError, sameSha, storedQaReadyId, openQaReadyDuplicate, sanitizeSvg, splitLongParagraphs, storedChecks, visibleLen, storedProblems, svgError, titleError, words } from "../src/raise-core.ts";
import { BASE_NOT_DEV, markBaseGated, reviewCardBaseHold, teammateReadyBaseRefusal } from "../src/base-gate.ts";
import { detailKeyOf, isItemKey, parseSayRef } from "../src/item-keys.ts";

/**
 * A work-ledger id (conflict:, behind:, draft:, review:<repo>/<n>, which ab brief lists) as the item key its proof is stored under:
 * the row's wake_key, else pr:<repo>/<n>. Engineer's ab done conflict:rows-backend/2313 was refused bad_ref (Dec 15 2026 4:18 PM ET).
 */
function workItemProofKey(raw) {
  if (typeof raw !== "string" || parseSayRef(raw).kind !== "bad") return raw;
  // PR shorthand (rows-backend#2314 or #2314), as ab reply already takes: the PR's ledger wake key, else pr:<repo>/<n>.
  // Engineer's ab say --ref rows-backend#2314 was refused bad_ref (Dec 15 2026 6:09 PM ET; also rows-backend#2027 at 11:54 AM ET).
  const short = /^([a-z0-9][a-z0-9._-]*)?#(\d+)$/i.exec(raw);
  if (short) {
    const repo = short[1] ?? "rows-backend";
    let key;
    try { key = sql().prepare("SELECT wake_key FROM work_items WHERE pr = ? AND wake_key IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(repo + "#" + short[2])?.wake_key; } catch {}
    return key && isItemKey(key) ? key : "pr:" + repo + "/" + short[2];
  }
  let row;
  try { row = sql().prepare("SELECT wake_key, pr FROM work_items WHERE id = ?").get(raw); } catch { return raw; }
  if (!row) return raw;
  if (row.wake_key && isItemKey(row.wake_key)) return row.wake_key;
  const m = /^([^#\s]+)#(\d+)$/.exec(String(row.pr ?? ""));
  return m ? "pr:" + m[1] + "/" + m[2] : raw;
}
import { rulesMarkdown } from "../src/bot-rules.ts";
import { raiseError } from "../src/card-errors.ts";
import { FIX_SHA_RE, fixReplyError } from "../src/fix-claim.ts";
import { setAnswersComment } from "../src/answers-comment-fix.ts";
import { hiddenCardIds } from "../src/notice-card-ids.ts";
import { ciStatusOnly, CI_STATUS_MESSAGE } from "../src/ci-status-notice.ts";
import { PUSH_CARD_USAGE, runPushCard } from "../src/push-card.ts";
import { cardStillOpen, ericsTurn, onEricsTurn } from "../src/board-view.ts";
import { BUILD_KINDS, cardContract, buildCard, cardSchema, slackDraftCard, undoHunksOf } from "../src/card-builders.ts";
import { ACTIVITY, FULL_FLAG, helpIndex, markdownSection, markdownSummary } from "../src/short-output.ts";
import { TERMINAL_TAIL, isUndoPassCard, UNDO_PASS_YES } from "../src/card-lifecycle.ts";

if (process.env.AB_FILE) { console.error("ab: AB_FILE file mode was retired: ab only uses the SQLite board (AGENT_BOARD_DB). Unset AB_FILE."); process.exit(2); }

// Telemetry (observational only: never changes output or exit codes; src/telemetry.ts, docs/telemetry.md).
// Bot turns (CURSOR_REQUEST_ID + a bot identity) record whether the board changed per turn: src/telemetry-turns.ts, board DB only.
instrumentCli("ab", process.argv.slice(2), turnHooks(path.resolve(process.env.AGENT_BOARD_DB || "agent-board.db")));

// Storage: the agent-board SQLite file (AGENT_BOARD_DB, default ./agent-board.db).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DB_PATH = path.resolve(process.env.AGENT_BOARD_DB || "agent-board.db");
let sqlDb = null;
function sql() {
  if (sqlDb) return sqlDb;
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  sqlDb = new DatabaseSync(DB_PATH, { timeout: 5000 });
  sqlDb.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  sqlDb.exec(fs.readFileSync(path.join(ROOT, "schema.sql"), "utf8"));
  migratePrNotes(sqlDb);
  migrateWake(sqlDb);
  const cols = sqlDb.prepare("PRAGMA table_info(ui_notifications)").all().map((c) => c.name);
  if (cols.includes("read_at") && !cols.includes("cleared_at")) sqlDb.exec("ALTER TABLE ui_notifications RENAME COLUMN read_at TO cleared_at");
  else if (cols.length && !cols.includes("cleared_at")) sqlDb.exec("ALTER TABLE ui_notifications ADD COLUMN cleared_at TEXT");
  // title: the first sentence of a statement (ab say); null for an ab notify note. Idempotent on every open, like src/db.ts.
  for (const t of ["ui_notifications", "archive_ui_notifications"]) {
    const c = sqlDb.prepare(`PRAGMA table_info(${t})`).all().map((x) => x.name);
    if (c.length && !c.includes("title")) sqlDb.exec(`ALTER TABLE ${t} ADD COLUMN title TEXT`);
  }
  return sqlDb;
}
const docGet = (key) => sql().prepare("SELECT json FROM ui_doc WHERE key = ?").get(key)?.json;
const docPut = (key, json) => sql().prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at").run(key, json, new Date().toISOString());
// The assistant has seen the human's messages on this item: the board shows their checks as read.
const markRead = (key) => { if (key) sql().prepare("INSERT INTO ui_item_read (item_key, read_at) VALUES (?, ?) ON CONFLICT(item_key) DO UPDATE SET read_at = excluded.read_at").run(key, new Date().toISOString()); };
export { EMPTY_BOARD };
export const EMPTY_PROJECT = () => ({ title: "", updated_at: new Date(0).toISOString(), parent: { id: "", url: "" }, milestones: [] });
const PORT = Number(process.env.PORT) || 8787;
const HOST = (process.env.AGENT_BOARD_HOST || "localhost").toLowerCase();
const REPLIES_DIR = path.resolve(process.env.AGENT_BOARD_REPLIES_DIR || path.join(path.dirname(DB_PATH), "replies"));
const URL_ = process.env.AB_URL || "http://127.0.0.1:" + PORT;

// rule: a short stable id for a refused raise (telemetry meta.rule on the ab.raise event; never the message text).
let noticing = false;
// A linter refusal is reported once an hour per bot through postNoticeOnce (src/notices.ts). It answers no question of Eric's, so the
// notification gate keeps it in the activity log. Never changes the output or the exit code.
function refusalNotice(msg, rule) {
  if (noticing) return;
  noticing = true;
  try {
    const bot = process.env.AGENT_BOT?.trim();
    if (!bot || !BOARD_BOTS.has(bot) || !["raise", "assistant", "slack-draft", "say", "note"].includes(cmd)) return;
    const reason = String(msg).replace(/^NOT POSTED: /, "").replace(/\s+/g, " ").trim();
    const clipped = reason.length > 300 ? reason.slice(0, 299).trimEnd() + "…" : reason;
    const prefix = `${bot}'s card or statement was refused by the linter`;
    postNoticeOnce(sql(), { bot: "Grok Bot", text: `${prefix} (rule ${rule}): ${clipped} ${NOTICE_TAIL}` }, { prefix, withinMs: 3_600_000 });
  } catch (e) { console.error("ab: could not post the refusal notice: " + String(e?.message ?? e).slice(0, 120)); }
}
// A refusal or rejected write also wakes Grok Bot (src/failure-hook.ts), from a detached child so the exit does not cut it off. Off under tests (failureHookOff, not tied to telemetry).
// Refusal wakes on a card (raise, build, assistant, slack-draft) are parked for 2 minutes and dropped if the same card id succeeds meanwhile
// (src/refusal-debounce.ts; the board server sends the ones still parked). Other refusals (say, reply, note) wake as before.
// An ab handoff note refused for length parks for 45 s under handoff:<bot>:<item> (handoffParkKey, EGG-DEC24-2); the same bot's successful
// handoff on the same item drops it.
let builtCardId = null;
let handoffParkKey = null;
const refusalCardId = () => (["raise", "build", "assistant", "slack-draft"].includes(cmd) ? (builtCardId ?? strikeItem) : null);
const refusalWake = (msg, rule) => {
  const f = { kind: "refusal", ref: (process.env.AGENT_BOT?.trim() || "unknown") + ":" + cmd, error: "rule " + rule + ": " + msg };
  const card = refusalCardId() ?? (cmd === "handoff" ? handoffParkKey : null);
  if (!card) { reportFailureDetached(f, DB_PATH); return; }
  if (scratchBoard(DB_PATH)) return;   // tests park in their own temp DB; nothing is sent until the server flushes it
  try { deferRefusalWake(sql(), card, f, new Date(), card === handoffParkKey ? HANDOFF_REFUSAL_DEBOUNCE_MS : undefined); } catch (e) { reportFailureDetached(f, DB_PATH); }
};
// ab raise --check: lint only, no write, no failure wake, no refusal notice. A bot runs it before the real raise so a
// card shape mistake never reaches Eric's feed or wakes triage (Engineer raise refused 3 times on Dec 2 2026, 10:15 AM ET).
// say/notify/reply take --check too (Grok Bot say refused for "unexpected argument --check", Dec 2 2026 11:50 AM ET).
const CHECK_ONLY = ["raise", "assistant", "slack-draft", "say", "notify", "reply", "note", "build"].includes(process.argv[2]) && process.argv.slice(3).includes("--check");
// A bot's FIRST lint refusal (exit 2 with a rule, on a write a bot lints) is quiet: the bot gets the error and fixes it in the same run,
// with no Grok Bot wake and no notice to Eric. A second lint refusal in a row from the same bot (no successful lint write in between,
// within STRIKE_MS) wakes and notifies as before. Lets bots skip the separate --check step without a bad card costing a triage run
// (Eric, Dec 4 2026, card grok-drop-check-quiet-refusal: "Yes, do both").
// build counts too: a refused build used to exit 2 with no strike, so a bot could rebuild the same bad prose without limit.
const LINT_CMDS = ["raise", "assistant", "slack-draft", "say", "notify", "reply", "note", "build"];
const STRIKE_MS = 30 * 60_000;
// Strikes count per card for raise/assistant/slack-draft: a bot raising a batch of different cards with one shared mistake got a
// first refusal on each, and the per-bot counter treated card 2 as "second in a row" and woke triage although Engineer fixed
// every card 11s later (missing_diagram on three push-dev-merge cards, Dec 7 2026 12:39 PM ET). A second refusal of the SAME card still wakes.
let strikeItem = null;
// A call with no --bot and no AGENT_BOT (a Grok Bot routine run sets none) had no strike file, so its first slip was never quiet:
// Grok Bot's proof ab say without --bot was refused no_bot, woke triage, and posted fine with --bot 4s later (Dec 8 2026 8:25 AM ET).
// Such a caller is keyed by its conversation (CURSOR_CONVERSATION_ID); a later success in that conversation (with --bot, which
// telemetry may adopt as AGENT_BOT before this line runs) clears that key too.
const ANON_CALLER = process.env.CURSOR_CONVERSATION_ID?.trim() ? "anon-" + process.env.CURSOR_CONVERSATION_ID.trim() : null;
const strikeFileFor = (who) => {
  if (!who || !LINT_CMDS.includes(cmd)) return null;
  const item = strikeItem ? "__" + strikeItem.replace(/[^\w-]+/g, "_").slice(0, 90) : "";
  return path.join(path.dirname(DB_PATH), "lint-strikes", who.replace(/[^\w-]+/g, "_").slice(0, 80) + item);
};
const strikeFile = () => {
  const bot = process.env.AGENT_BOT?.trim();
  return strikeFileFor(bot && BOARD_BOTS.has(bot) ? bot : ANON_CALLER);
};
// Bounded retries (Eric, Dec 10 2026 10:20 AM ET; q2 "Both of us"): a card gets ONE quiet refusal. The refusal lists every problem on the card
// (allRaiseProblems), so one correction fixes the lot. The next refusal of the same card by the same bot wakes Grok Bot to fix it and writes
// an activity-log row. A card id is never blocked: a later failing try still gets its own lint errors (exit 2) so the bot can fix and raise it
// (Eric, Dec 21 2026: bots must not be blocked from raising cards). Only the exact payload a refusal already answered is refused again
// (identical_resubmit), so a stuck bot cannot loop on unchanged input. A terminal refusal (answered, cleared, archived) is quiet the first time and never invites a new id.
// AB_LEGACY_STRIKES=1 restores the Dec 7-8 rules (up to 3 quiet strikes while each names a new rule or a shorter length); rollback only.
const LEGACY_STRIKES = process.env.AB_LEGACY_STRIKES === "1";
const MAX_QUIET_STRIKES = LEGACY_STRIKES ? 3 : 1;
// A refusal that is the answer, not a mistake to fix: never a strike, a Grok Bot wake or a notice to Eric (a CI-status notice with nothing to tell him: keep waiting).
const NEVER_WAKE_RULES = new Set(["ci_status_notice", "push_card_retired"]);
const TERMINAL_RULES = new Set(["push_card_retired", "answered", "answered_note_unchanged", "cleared", "archived", "identical_resubmit", "duplicate_question", "duplicate_qa_ready", "already_sent", "repeat_ok", "base_not_dev"]);
// (legacy) A length refusal retried shorter but still over counted as progress, not a repeat (Dec 8 2026 8:22 AM and 10:24 AM ET).
const lengthOf = (msg) => {
  const ns = [...String(msg ?? "").matchAll(/\b(?:is|paragraph of) (\d+) visible char(?:s|acters)\b/g)].map((m) => Number(m[1]));
  return ns.length ? ns.reduce((a, b) => a + b, 0) : null;
};
const hashesFile = () => { const f = strikeFile(); return f ? f + ".hashes" : null; };
const freshFile = (f) => { try { return Date.now() - fs.statSync(f).mtimeMs < STRIKE_MS; } catch { return false; } };
// One more quiet try for a retry that fixed every problem the last refusal listed but trips a NEW rule that only its new words caused
// (Engineer's #2374 follow-up ticket card: refused vague_question, the fixed question said "lookups" and was refused missing_diagram,
// which woke triage though Engineer fixed it 10 s later; Eric "Both fixes", Dec 10 2026 4:15 PM ET). The first refusal lists every problem
// on the card (allRaiseProblems), so a rule it did not list was not in the earlier words. One grace per card; terminal rules never get it.
function firstLintStrike(rule, msg, rules = [rule]) {
  try {
    const f = strikeFile(); if (!f) return false;
    const fresh = freshFile(f);
    const seen = fresh ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => {
      const p = l.split(" "); const r = p.find((x) => x.startsWith("r="));
      return { rule: p[2] ?? "", len: p[3] && !p[3].startsWith("r=") ? Number(p[3]) : null, rules: r ? r.slice(2).split(",").filter(Boolean) : [p[2] ?? ""] };
    }) : [];
    const len = lengthOf(msg);
    const listed = new Set(seen.flatMap((x) => x.rules));
    const newWordsOnly = !LEGACY_STRIKES && seen.length === 1 && !TERMINAL_RULES.has(String(rule)) && !seen.some((x) => TERMINAL_RULES.has(x.rule)) && rules.every((r) => !listed.has(String(r)));
    const repeat = LEGACY_STRIKES ? seen.some((x) => x.rule === String(rule) && !(len !== null && x.len !== null && len < x.len)) : seen.length > 0 && !newWordsOnly;
    if (fresh && (repeat || seen.length >= MAX_QUIET_STRIKES + (newWordsOnly ? 1 : 0))) {
      fs.rmSync(f, { force: true });
      return false;
    }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const line = new Date().toISOString() + " " + cmd + " " + rule + (len !== null ? " " + len : "") + " r=" + [...new Set(rules.map(String))].join(",") + "\n";
    if (fresh) fs.appendFileSync(f, line); else fs.writeFileSync(f, line);
    return true;
  } catch { return false; }
}
// Identical resubmits: the hash of every refused raise payload is kept per bot and card; the same payload again is refused before any lint runs.
const RAISE_CMDS = ["raise", "assistant", "slack-draft", "build"];
let payloadHash = null;
const rememberRefusedPayload = () => {
  try { const f = hashesFile(); if (!f || !payloadHash) return; fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, new Date().toISOString() + " " + payloadHash + "\n"); } catch { /* best effort */ }
};
const refusedBefore = (h) => {
  try { const f = hashesFile(); if (!f || !freshFile(f)) return false; return fs.readFileSync(f, "utf8").split("\n").some((l) => l.split(" ")[1] === h && Date.now() - Date.parse(l.split(" ")[0]) < STRIKE_MS); } catch { return false; }
};
if (!CHECK_ONLY) process.on("exit", (c) => { if (c === 0 && ["raise", "build", "assistant", "slack-draft"].includes(cmd)) { try { clearRefusalWake(sql(), [strikeItem, builtCardId]); } catch { /* ignore */ } } });
if (!CHECK_ONLY) process.on("exit", (c) => { if (c === 0) { try { for (const f of [strikeFile(), strikeFileFor(ANON_CALLER)]) if (f) for (const x of [f, f + ".blocked", f + ".hashes"]) fs.rmSync(x, { force: true }); } catch { /* ignore */ } } });
// Card construction attempts (spec sec. 15 F): one card.attempt event per raise-family try, keyed by a lineage (bot + card id) so retries
// chain: attempt number, whether the input changed since the last try, identical repeats, rule and category, and the final outcome.
// The nested ab build -> ab raise call nests through AB_TELEMETRY_PARENT (src/telemetry.ts). Observational only.
function cardAttempt(outcome, rule = null, errs = null) {
  try {
    if (!LINT_CMDS.includes(cmd) || !strikeItem || CHECK_ONLY) return;
    const who = process.env.AGENT_BOT?.trim() || ANON_CALLER || "unknown";
    const lineage = createHash("sha256").update(who + "\0" + strikeItem).digest("hex").slice(0, 16);
    const prev = withTelemetryDb((db) => db.prepare("SELECT json_extract(meta, '$.payload_hash') AS h, json_extract(metrics, '$.attempt') AS n FROM events WHERE source = 'board_mutation' AND kind = 'card.attempt' AND occurred_at > ? AND json_extract(meta, '$.lineage') = ? ORDER BY occurred_at DESC LIMIT 1").get(new Date(Date.now() - STRIKE_MS).toISOString(), lineage)) ?? null;
    const n = (prev?.n ?? 0) + 1;
    attentionEvent("card.attempt", { outcome, meta: { lineage, card: strikeItem.slice(0, 120), cmd, rule, category: errs?.[0]?.category ?? (rule ? raiseError(rule, "").category : null), codes: errs ? [...new Set(errs.map((e) => e.code))].slice(0, 12) : null, payload_hash: payloadHash, prev_payload_hash: prev?.h ?? null, input_changed: prev ? prev.h !== payloadHash : null, identical_repeat: !!prev && !!payloadHash && prev.h === payloadHash }, metrics: { attempt: n, errors: errs?.length ?? 0 } });
  } catch { /* observational */ }
}
if (!CHECK_ONLY) process.on("exit", (c) => { if (c === 0 && RAISE_CMDS.includes(cmd)) cardAttempt("ok"); });
const QUIET_TAIL = "First refusal of this card: fix every error listed above in ONE retry now. Nobody was woken or pinged; the next refusal of this card wakes Grok Bot to fix it and logs it in the activity log.";
const NEVER_WAKE_QUIET = "Nobody was woken or pinged. Nothing to tell Eric: keep waiting.";
const TERMINAL_QUIET = "Nobody was woken or pinged; raising this id again wakes Grok Bot.";
// The refusal text names every other problem on the same card, so ONE retry fixes the lot (allRaiseProblems in src/raise-core.ts).
let raiseDraft = null;
function otherRaiseProblems(rule, msg) {
  if (!raiseDraft || TERMINAL_RULES.has(rule)) return [];
  if (rule === "nothing_to_answer") return [];   // the fix is ab say, not a better card: listing missing options would point the wrong way
  return allRaiseProblems(raiseDraft).filter(([r, m]) => r !== rule && !(rule === "bad_priority" && r === "no_priority") && !String(msg).includes(m)).filter(([r], i, a) => a.findIndex((x) => x[0] === r) === i);
}
// Structured errors on stdout for every raise-family refusal: {ok:false, exit, error:{code,class,field,message,hint,retry}, errors:[...]}.
const structuredErrors = (code, msg, rule, others) => {
  const first = String(msg).replace(/^NOT POSTED: /, "").split("\nab: ")[0];
  const rest = String(msg).split("\nab: ").slice(1).filter((l) => !/^ALSO fix|^- \[/.test(l));
  return [raiseError(rule, first), ...rest.map((m) => raiseError(rule, m)), ...others.map(([r, m]) => raiseError(r, m))];
};
let refusalErrors = null; // structured errors a non-raise refusal sets just before die (refuseHiddenCardIds)
const die = (code, msg, rule) => {
  // Every refusal gets a code: a bare usage refusal is "usage_<cmd>" in telemetry and in the JSON error, never unclassified.
  const tag = rule ?? (code === 2 ? "usage_" + String(cmd ?? "none").replace(/[^\w-]/g, "") : null);
  const others = rule ? otherRaiseProblems(rule, msg) : [];
  if (others.length) msg += "\nab: ALSO fix on this same card before you retry (" + others.length + " more):" + others.map(([r, m]) => "\nab: - [" + r + "] " + m).join("");
  const raiseFamily = RAISE_CMDS.includes(cmd) && tag;
  const errors = refusalErrors ?? (raiseFamily ? structuredErrors(code, msg, tag, others) : null);
  // Every lint command (not only raise) gets one quiet correction; later failing tries still report their own errors (exit 2), never a card_blocked dead end.
  const bounded = !!tag && LINT_CMDS.includes(cmd) && !NEVER_WAKE_RULES.has(tag);
  if (CHECK_ONLY) { console.error("ab: " + msg); console.log(JSON.stringify({ ok: false, check: true, rule: rule ?? null, error: msg, ...(errors ? { errors } : {}) })); process.exit(code === 0 ? 0 : 1); }
  // First refusal of a card (lint, or a terminal one: a cleared or answered id the bot re-raised, Dec 7-8 2026) is quiet: no wake, no notice.
  const quiet = !!tag && (NEVER_WAKE_RULES.has(tag) || ((code === 2 || TERMINAL_RULES.has(tag)) && firstLintStrike(tag, msg, [tag, ...others.map(([r]) => r)])));
  if (tag) setRefusalRule(tag);
  // Deterministic refusal facts for telemetry (class, field path, quiet first strike or escalation, payload hash): no message text.
  if (errors) cliObserve({ meta: { error_class: errors[0].class, error_category: errors[0].category, error_field: errors[0].field, error_count: errors.length, escalated: !!rule && !quiet, payload_hash: payloadHash ?? undefined } });
  if (tag) cardAttempt(TERMINAL_RULES.has(tag) ? "terminal" : quiet ? "refused" : "escalated", tag, errors ?? [raiseError(tag, String(msg))]);
  if (rule && !quiet) refusalWake(msg, rule);
  if (raiseFamily && rule !== "unstamped_commit") rememberRefusedPayload();   // unstamped_commit depends on the board's stamp, not the payload: the same payload is right after ab stamp
  console.error("ab: " + msg);
  if (quiet) console.error("ab: " + (NEVER_WAKE_RULES.has(rule) ? NEVER_WAKE_QUIET : TERMINAL_RULES.has(rule) ? TERMINAL_QUIET : QUIET_TAIL));
  else if (rule && (code === 2 || TERMINAL_RULES.has(rule))) refusalNotice(msg, rule);
  if (errors) console.log(JSON.stringify({ ok: false, exit: code, error: errors[0], errors }));
  process.exit(code);
};
const notPostedMsg = (msg) => /^NOT POSTED\b/.test(msg) ? msg : "NOT POSTED: " + msg;
const dieRefuse = (code, msg, rule) => die(code, notPostedMsg(msg), rule);
// The board decides whether a bot posted: re-read the row after the write (src/bot-posts.ts). Unreadable: NOT POSTED, non-zero exit.
// Readable: the object for stdout's "posted" and ONE POSTED line on stderr.
const BOARD_URL = () => (process.env.AB_PUBLIC_URL || "http://" + HOST + ":" + PORT).replace(/\/+$/, "");
function confirmed(kind, id, bot, at) {
  let p = null;
  try { p = confirmPost(sql(), kind, String(id), bot, at, BOARD_URL()); } catch { /* unreadable */ }
  if (!p) die(6, "NOT POSTED: " + kind + " " + id + " is not in the board database after the write. Do not tell Eric it was posted.", "not_posted");
  return p;
}
const announce = (p) => console.error(postedLine(p));
// Writers take LOCK before load() and hold it until save() is done (released before waiting on the server, or at exit).
const LOCK = DB_PATH + ".ab.lock";
let held = null;
const unlock = () => { if (held) { fs.rmSync(held, { recursive: true, force: true }); held = null; } };
process.on("exit", unlock);
function lock(dir = LOCK) {
  const end = Date.now() + 10000;
  while (true) {
    try { fs.mkdirSync(dir); held = dir; return; } catch (e) { if (e.code !== "EEXIST") throw e; }
    try { if (Date.now() - fs.statSync(dir).mtimeMs > 30000) { fs.rmSync(dir, { recursive: true, force: true }); continue; } } catch {}
    if (Date.now() > end) die(5, (dir === LOCK ? "board" : "project") + " is locked by another ab for over 10s: " + dir + " (remove it if no ab is running)");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}
// soft: return { error } instead of exiting (open/check report it as a problem).
function load(soft) {
  const json = docGet("board");
  if (json === undefined) return { b: EMPTY_BOARD() };
  try { const b = hydrateRows(JSON.parse(json)); try { markMergeOnly(b, sql()); } catch { /* git or feed unreadable: cards stay as stamped */ } try { markBaseGated(b, sql()); } catch { /* base unreadable: nothing held */ } cliObserve({ meta: { board_rev: typeof b.updated_at === "string" ? b.updated_at : null } }); return { b }; } catch (e) { return soft ? { error: "board is corrupt in " + DB_PATH } : die(2, "board is corrupt in " + DB_PATH + "; refusing to read or write it"); }
}
// A re-raise of a draft Eric declined is dropped: say so on stderr (stdout stays the command's JSON), log it, count it.
function declinedNotice(repo, pr, rowId, cardId = null) {
  console.error("skipped: declined by Eric (" + repo + "#" + pr + " " + rowId + ")");
  log({ op: "reraise_suppressed", pr: repo + "#" + pr, comment: rowId });
  writeDecision({ repo, pr, row_id: rowId, card_id: cardId, decision: "reraise_suppressed", has_note: 0, bot_wake_avoided: 0 });
}
const onDeclined = (x) => declinedNotice(x.repo, x.pr, x.row.id, x.cardId);
function save(_f, b) {
  b.updated_at = new Date().toISOString();
  cliObserve({ meta: { wrote: true, board_rev_after: b.updated_at } });
  // One record per drafted review: its Home card is folded into it and card findings are references to its rows (src/review-rows.ts).
  return sqlBoardIO(sql(), { onDeclined: onDeclined }).save(b);
}
// The board document for the shared raise core (src/raise-core.ts): its transaction.
const boardIO = () => sqlBoardIO(sql(), { onDeclined, where: DB_PATH });
// The project document. Missing: an empty project.
function loadProject() { const j = docGet("project"); return { p: j === undefined ? EMPTY_PROJECT() : JSON.parse(j) }; }
const COUNTS = ["done", "in_progress", "left", "total"];
const VIDEO_MAX_BYTES = 200 * 1024 * 1024;
// Copies an .mp4 into the replies dir and returns the /replies/<name>.mp4 URL the board stores and serves.
function copyReplyVideo(src, key, cmd) {
  if (!nonBlank(src) || !fs.existsSync(src)) die(2, cmd + ": video not found: " + src);
  if (!/\.mp4$/i.test(src)) die(2, cmd + ": video must be an .mp4 file");
  let size = 0;
  try { size = fs.statSync(src).size; } catch { die(2, cmd + ": video not found: " + src); }
  if (size > VIDEO_MAX_BYTES) die(2, cmd + ": video is too large (200 MB or smaller)");
  fs.mkdirSync(REPLIES_DIR, { recursive: true });
  const name = `${String(key).replace(/[^\w.-]+/g, "-")}-${Date.now()}.mp4`;
  fs.copyFileSync(src, path.join(REPLIES_DIR, name));
  return "/replies/" + name;
}
const isHttp = (v) => /^https?:\/\//.test(v);
// project-refresh input -> the new title, parent and milestones, or an error naming the field. old: project.ts as it is.
function projectData(input, old) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "input must be a JSON object {\"title\"?,\"parent\"?,\"updated_at\"?,\"milestones\":[...]}" };
  for (const k of Object.keys(input)) if (!["title", "parent", "updated_at", "milestones"].includes(k)) return { error: "unknown key " + k + " (allowed: title, parent, updated_at, milestones)" };
  if ("title" in input && (!nonBlank(input.title) || input.title.trim().length > 60)) return { error: "title must be a non-blank string of 60 chars or fewer" };
  if ("parent" in input) {
    const p = input.parent;
    if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => k !== "id" && k !== "url") || !nonBlank(p.id) || !nonBlank(p.url) || !isHttp(p.url)) return { error: "parent must be {\"id\",\"url\"} with non-blank strings and an http(s) url" };
  }
  if (!Array.isArray(input.milestones) || !input.milestones.length) return { error: "milestones must be a non-empty array" };
  const seen = new Set(), out = [];
  for (const [n, m] of input.milestones.entries()) {
    const at = "milestones[" + n + "]";
    if (!m || typeof m !== "object" || Array.isArray(m)) return { error: at + " must be an object {id, done, in_progress, left, total, key?, title?, url?}" };
    for (const k of Object.keys(m)) if (!["id", "key", "title", "url", ...COUNTS].includes(k)) return { error: at + " has unknown key " + k };
    if (typeof m.id !== "string" || !/^\S{1,80}$/.test(m.id)) return { error: at + ".id must be a non-blank string with no spaces, like PROJ-101" };
    const who = at + " (" + m.id + ")";
    if (seen.has(m.id)) return { error: who + " is a duplicate id" };
    seen.add(m.id);
    for (const k of COUNTS) if (!Number.isInteger(m[k]) || m[k] < 0) return { error: who + "." + k + " must be a non-negative integer" };
    if (m.in_progress > m.left) return { error: who + ": in_progress (" + m.in_progress + ") must not exceed left (" + m.left + "); left includes in progress" };
    if (m.done + m.left !== m.total) return { error: who + ": done + left (" + m.done + " + " + m.left + " = " + (m.done + m.left) + ") must equal total (" + m.total + ")" };
    for (const k of ["key", "title", "url"]) if (k in m && !nonBlank(m[k])) return { error: who + "." + k + " must be a non-blank string" };
    if ("url" in m && !isHttp(m.url)) return { error: who + ".url must start with http:// or https://" };
    const known = old.milestones.find((x) => x.id === m.id) || {};
    const key = (m.key ?? known.key)?.trim(), title = (m.title ?? known.title)?.trim(), url = m.url ?? known.url;
    if (!key || !title || !url) return { error: who + " is new: give its key (like \"M5\"), title and url" };
    out.push({ key, id: m.id, title, url, done: m.done, in_progress: m.in_progress, left: m.left, total: m.total });
  }
  return { title: input.title?.trim() ?? old.title, parent: input.parent ?? old.parent, milestones: out };
}
// My PRs, drafted reviews and item details (see the header).
const MYPR_STATES = ["draft", "ready", "approved", "changes requested"];
const MYPR_CI = ["passing", "failing", "pending", "none"];
// HTML entities that leak into drafts from GitHub HTML or agent output, decoded in one pass (&amp;gt; -> &gt;).
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#x27": "'", nbsp: " " };
function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|#39|#x27|nbsp);/g, (_, name) => ENTITIES[name]);
}

const REVIEW_SEVERITIES = ["high", "medium", "low"];
const REVIEW_STATUSES = ["pending", "posted", "skipped", "addressed"]; // addressed: QA settles a finding the author already fixed (skipped, never declined by Eric)
// An item key (src/item-keys.ts): kind:id, including prc:/chk:/rev:/attn:. A bare ABC-123 is a ticket; any other bare id is a decision.
function detailError(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return "input must be a JSON object {ticket?, plain?, summary?, plan?, discussion?, actions?, questions?}";
  for (const k of Object.keys(d)) if (!["ticket", "plain", "summary", "plan", "discussion", "actions", "questions", "review_plain", "review_questions", "review_brief_sig"].includes(k)) return "unknown key " + k;
  for (const k of ["ticket", "plain", "summary", "plan", "review_plain", "review_questions", "review_brief_sig"]) if (k in d && typeof d[k] !== "string") return k + " must be a string";
  if ("actions" in d && (!Array.isArray(d.actions) || !d.actions.every(nonBlank))) return "actions must be an array of non-blank strings";
  if ("discussion" in d && (!Array.isArray(d.discussion) || !d.discussion.every((e) => e && nonBlank(e.author) && nonBlank(e.body)))) return "discussion must be an array of {author, body, at?, link?}";
  if ("questions" in d && (!Array.isArray(d.questions) || !d.questions.every((q) => q && nonBlank(q.id) && nonBlank(q.question)))) return "questions must be an array of {id, question, body?, recommendation?}";
  return null;
}
// What the board's GitHub outbox writes (ab posted/send-error/post-hold/fix-sha): a card, or a thread question with post_text,
// which the board posts the same way under the question's id (src/github-post.ts).
const postRecord = (b, id) => b.decisions.find((x) => x.id === id) ?? threadQuestionById(b, id)?.question;
// the owner's side of the conversation (board.asks): one entry per note, answer, click or custom text he sent.
// askOf turns a webhook payload (or a ready ask) into {id, at, item_key, label, link?, kind, text, reply_to?, ref?}.
const STATUS_RE = /^(working|done|passed:(Assistant|ops)|waiting:\S.{0,39})$/;
// The ask the board stores for a payload, plus who it was sent to when the person picked or the card named a bot (to_bot).
function askOf(p, b) {
  const a = askOfBase(p, b);
  if (a && p && BOARD_BOTS.has(p.to_bot)) a.to_bot = p.to_bot;
  return a;
}
// Why `ab ask` would not add ask `a` to board.asks: already there (duplicate), moved to archive_asks by the prune (archived),
// from before ab wipe (before_reset), or older than all of the 1000 kept asks (dropped). Null when it would add it, or when
// settled (the payload still heals the card, which needs the lock).
function askNoop(b, a, settled) {
  if (settled) return null;
  const asks = Array.isArray(b.asks) ? b.asks : [];
  if (asks.some((x) => x.id === a.id)) return "duplicate";
  if (sql().prepare("SELECT 1 FROM archive_asks WHERE ask_id = ?").get(String(a.id))) return "archived";
  if (b.reset_at && a.at <= b.reset_at) return "before_reset";
  if (asks.length >= 1000 && a.at < asks[0].at) return "dropped";
  return null;
}
function askOfBase(p, b) {
  if (!p || typeof p !== "object") return null;
  const short = (t) => String(t ?? "").trim();
  if (p.event === "item.message") {
    if (!nonBlank(p.message_id) || !nonBlank(p.text)) return null;
    const key = itemMessageKey(p);
    const a = { id: p.message_id, at: p.sent_at ?? new Date().toISOString(), item_key: key, label: short(p.item_title) || key, kind: "note", text: short(p.text) };
    if (nonBlank(p.item_link)) a.link = p.item_link;
    const q = threadAnswerOf(b, key, a.text);
    // The thread's Post block answers 'Post\n<edited text>': the answer is "Post"; the text went to the poster (src/github-post.ts).
    if (q) Object.assign(a, { kind: "answer", reply_to: q.question.id, text: threadPostWords(q.answer).words });
    return a;
  }
  if (p.event === "decision.answered" || p.event === "decision.clarify" || p.event === "decision.not_relevant") {
    if (!nonBlank(p.decision_id)) return null;
    const d = (b.decisions ?? []).find((x) => x.id === p.decision_id);
    const base = { item_key: "decision:" + p.decision_id, label: short(d?.title ?? d?.question ?? p.question ?? p.decision_id) };
    if (p.event === "decision.clarify") return { id: `${p.decision_id}:clarify:${p.clicked_at}`, at: p.clicked_at, ...base, kind: "click", text: "Explain this better" };
    if (p.event === "decision.not_relevant") return { id: `${p.decision_id}:not-relevant`, at: p.cleared_at, ...base, kind: "click", text: "Not relevant anymore" };
    // A revise note on a draft card: his words verbatim, its own ask id (never ":answer"), so nothing reads it as a Send.
    if (isRevise(p)) {
      if (!nonBlank(p.text) || !nonBlank(p.answered_at)) return null;
      return { id: reviseAskId(p), at: p.answered_at, ...base, kind: "revise", action: "revise", text: short(p.text) };
    }
    const custom = p.answer === "custom";
    const label = Array.isArray(p.answer_label) ? p.answer_label.join(", ") : short(p.answer_label);
    const text = p.action === "send" ? short(p.text ?? p.custom_text ?? label) : p.action === "decline" ? (label || "Don't send") : custom ? short(p.custom_text ?? label) : label;
    return { id: `${p.decision_id}:answer`, at: p.answered_at, ...base, kind: custom ? "custom" : "answer", text, ...(p.action === "send" || p.action === "decline" ? { action: p.action } : {}) };
  }
  if (p.event === "review.answer") {
    if (!nonBlank(p.repo) || !Number.isInteger(p.pr) || !nonBlank(p.comment_id)) return null;
    const cardId = nonBlank(p.card_id) ? p.card_id : undefined;
    if (cardId) {
      const n = p.comment_id === "all" ? "all" : (Number.isInteger(p.finding) ? p.finding : p.comment_id);
      const loc = p.path ? `${p.path}${p.line ? ":" + p.line : ""}` : "";
      const where = loc ? ` (${loc})` : "";
      const words = p.comment_id === "all" ? "Don't post any" : p.action === "post" ? "Post" : p.action === "skip" ? "Don't post" : short(p.text);
      const text = p.comment_id === "all" ? words : `Finding #${n}${where}: ${words}`;
      const d = (b.decisions ?? []).find((x) => x.id === cardId);
      return {
        id: `${cardId}:${n}:${p.action}:${p.answered_at}`,
        at: p.answered_at,
        item_key: "decision:" + cardId,
        label: short(d?.title ?? d?.question ?? cardId),
        link: p.pr_link,
        kind: "review",
        text,
        ref: `${cardId}:${n}`,
      };
    }
    const where = p.path ? ` (${p.path}${p.line ? ":" + p.line : ""})` : "";
    const c = p.comment_id === "pr" ? "the PR" : p.comment_id + where;
    const text = p.action === "post" ? `Post to GitHub: ${c}${p.edited && p.text ? "\n\n" + p.text : ""}` : p.action === "skip" ? `Skip ${c}` : `Note on ${c}: ${short(p.text)}`;
    return { id: `${p.decision_id}:${p.action}:${p.answered_at}`, at: p.answered_at, item_key: `pr:${p.repo}/${p.pr}`, label: `${p.repo} #${p.pr}`, link: p.pr_link, kind: "review", text, ref: `${p.repo}#${p.pr}:${p.comment_id}` };
  }
  if (nonBlank(p.id) && nonBlank(p.item_key) && nonBlank(p.text) && nonBlank(p.at)) {
    const a = { id: p.id, at: p.at, item_key: p.item_key, label: short(p.label) || p.item_key, kind: ["note", "answer", "custom", "click", "review", "revise"].includes(p.kind) ? p.kind : "note", text: short(p.text) };
    for (const k of ["link", "reply_to", "ref"]) if (nonBlank(p[k])) a[k] = p[k];
    return a;
  }
  return null;
}
// The open questions in a plan: a "## N. Questions for the owner" section when there is one (each numbered item is the
// question, its "- My pick:" sub-bullet the recommended answer), else section 6 ("## 6. Open questions ..."), one per
// top-level list item, with the first bold span as the question and the text after "Recommendation:" as the answer.
function planQuestions(md) {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  let start = lines.findIndex((l) => /^#{2,3}\s*(\d+[.)]?\s+)?Questions for the owner\b/i.test(l));
  const forHuman = start >= 0;
  if (!forHuman) start = lines.findIndex((l) => /^#{2,3}\s*6[.)]?\s/.test(l));
  if (start < 0) return [];
  const items = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,2}\s/.test(l)) break;
    if (/^([-*]|\d+[.)])\s+/.test(l)) items.push(l.replace(/^([-*]|\d+[.)])\s+/, ""));
    else if (items.length && l.trim()) items[items.length - 1] += "\n" + l.trim();
  }
  return items.map((body, n) => {
    const bold = body.match(/\*\*([^*]+?)\*\*/);
    let question;
    if (forHuman && bold && body.trimStart().startsWith("**")) question = bold[1].trim().replace(/\*+/g, "");
    else if (forHuman) {
      const head = [];
      for (const l of body.split("\n")) { if (/^[-*]\s/.test(l)) break; head.push(l.trim()); }
      question = head.join(" ").replace(/\*+/g, "").trim();
    } else question = (bold ? bold[1] : body.split(/(?<=[.?!])\s/)[0]).trim();
    const qid = question.match(/^(Q\d+)\s*[—–:-]\s*/);
    const id = qid ? qid[1] : "Q" + (n + 1);
    if (qid) question = question.slice(qid[0].length);
    const rec = (forHuman && body.match(/^[-*]\s+\**My pick\**\s*:?\**\s*([\s\S]+?)(?=\n[-*]\s|$)/im)) ||
      body.match(/Recommend(?:ation|ed)?(?:\s+for now)?\s*:?\**\s*:?\s*([\s\S]+)$/i);
    const recommendation = rec ? rec[1].replace(/\*+/g, "").replace(/\s+/g, " ").trim() : undefined;
    const ctx = body.match(/^[-*]?\s*\**Context\**\s*:\**\s*([\s\S]+?)(?=\n[-*]\s|$)/im);
    const context = ctx ? ctx[1].replace(/\*+$/g, "").trim() : undefined;
    return { id, question, body, ...(recommendation ? { recommendation } : {}), ...(context ? { context } : {}) };
  });
}
// `ev` is extra detail for the ticket ledger only (src/ticket-events.ts logEvent); it is never written to the log line.
const log = (o, ev = {}) => { const line = JSON.stringify({ at: new Date().toISOString(), ...(process.env.AGENT_BOT ? { bot: process.env.AGENT_BOT } : {}), ...o }); writeLog(sql(), JSON.parse(line), ev); boardOp(JSON.parse(line)); };
const addTomb = (o) => { sql().prepare("INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)").run(o.id, JSON.stringify(o)); };
const logLines = () => sql().prepare("SELECT json FROM ui_log ORDER BY id").all().map((r) => r.json);
const tombstones = () => sql().prepare("SELECT json FROM ui_tombstones ORDER BY id").all().map((r) => JSON.parse(r.json));
// The latest tombstone line for id (a clear {id, reason, at, card?} or a restore marker {id, restored, at}), or undefined.
const lastTomb = (id) => tombstones().filter((t) => t.id === id).pop();
// A card id the board knows: on the board (open or answered) or archived. Used by repeat_of.
const inArchive = (id) => Boolean(sql().prepare("SELECT 1 FROM archive_cards WHERE card_id = ?").get(id));
const cardKnown = (b, id) => cardKnownIn(sql(), b, id);
// ab say / notify / note refuse text that names a bot card id Eric cannot see waiting on him (hidden, stale, answered, cleared, archived, unknown): src/notice-card-ids.ts.
function refuseHiddenCardIds(label, b, ...texts) {
  const bad = hiddenCardIds(texts, b, (id) => { const t = lastTomb(id); return t && !t.restored ? "cleared" : inArchive(id) ? "archived" : null; });
  if (!bad.length) return;
  refusalErrors = bad.map((x) => raiseError("card_not_open", "card " + x.id + " is not open: " + x.why));
  dieRefuse(2, label + ": the text names " + bad.length + " card id" + (bad.length > 1 ? "s" : "") + " Eric cannot see waiting on him: " + bad.map((x) => x.id + " (" + x.why + ")").join("; ") + ". Remove " + (bad.length > 1 ? "them" : "it") + " or name the open card that replaces it.", "card_not_open");
}
async function served() {
  if (process.env.AB_NO_SERVER) return null;
  try { const r = await fetch(URL_ + "/__ab/board?view=all", { cache: "no-store" }); return r.ok ? await r.json() : null; } catch { return null; }
}
// Which database is a board document from? Its earliest decision (created_at, then id). Counts can differ by a race, so they are not identity.
function boardPrint(b) {
  const ds = Array.isArray(b?.decisions) ? b.decisions : [];
  const first = [...ds].sort((x, y) => String(x.created_at ?? "").localeCompare(String(y.created_at ?? "")) || String(x.id ?? "").localeCompare(String(y.id ?? "")))[0];
  return { empty: !first, firstId: first?.id, firstAt: first?.created_at, count: ds.length };
}
function differentBoards(a, b) {
  const x = boardPrint(a), y = boardPrint(b);
  if (x.empty || y.empty) return x.empty !== y.empty;
  return x.firstId !== y.firstId || x.firstAt !== y.firstAt;
}
const wrongDbMsg = () => "ab is using this database file: " + DB_PATH + ". The live board server at " + URL_ + " is serving a different database. Set AGENT_BOARD_DB to the database file the server opened; the default ./agent-board.db is not the live board.";
// Writes refuse (exit 2, board untouched) when ab's file is not the database the live server serves. Server down: let waitServed's exit 3 cover it.
async function requireSameLiveDb(localBoard) {
  if (process.env.AB_NO_SERVER || !localBoard) return;
  const remote = await served();
  if (remote && differentBoards(localBoard, remote)) die(2, wrongDbMsg());
}
async function waitServed(pred, ms = 4000) {
  unlock();                                           // written already; don't block other writers while polling
  if (process.env.AB_NO_SERVER) return true;
  const end = Date.now() + ms;
  while (Date.now() < end) { const b = await served(); if (b && pred(b)) return true; await new Promise((r) => setTimeout(r, 250)); }
  return false;
}
function flag(args, name) { const k = args.indexOf(name); if (k < 0) return undefined; const v = args[k + 1]; args.splice(k, 2); return v; }
// Open Home and Dr. Assistant cards: the one rule Home uses (onEricsTurn, src/board-view.ts). A statement (ab say) is never open.
const isOpen = (d, b = {}) => onEricsTurn(d, b);


const [cmd, ...args] = process.argv.slice(2);
// help / --help / rules / schema print in full on the first read in a session (a bot's conversation, src/context-reads.ts sessionOf), then one
// "unchanged (<hash>)" line while the text is the same; --fresh prints it again. Every call records its bot: the caller's own (--bot / AGENT_BOT),
// else the bot its session named in an ab context read; telemetry carries it too (Eric, Dec 14 2026, card eggbot-bots-spend-cap: "Cut empty re-wakes").
function printOnce(what, text) {
  const fresh = args.includes("--fresh");
  const r = onceInSession(sql(), { what, text, fresh, bot: callerBot() ?? null, session: sessionOf() });
  if (r.bot) adoptBot(r.bot);
  cliObserve({ meta: { unchanged: r.unchanged, text_hash: r.hash, caller_bot: r.bot } });
  process.stdout.write(r.out.endsWith("\n") ? r.out : r.out + "\n");
}
// --help / -h / "ab help [cmd]" prints the usage from this file's header and exits 0: asking for help is never a refusal (no notice, no wake).
// The help header (this file's leading // comment block): what ab help prints, and where ab brief takes each command's synopsis from.
function helpHead() { const head = []; for (const l of fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1)) { if (!l.startsWith("//")) break; head.push(l.replace(/^\/\/ ?/, "")); } return head; }
if (cmd === "help" || cmd === "--help" || cmd === "-h" || args.includes("--help") || args.includes("-h")) {
  const want = cmd === "help" || cmd === "--help" || cmd === "-h" ? (args.find((a) => !a.startsWith("-")) ?? "") : cmd;
  const head = helpHead();
  // Short by default (src/short-output.ts): one command's section (from this header, else its ab rules section), else the one-line index; --full prints the whole header.
  const full = args.includes(FULL_FLAG);
  let out = null;
  if (want && !full) { const start = head.findIndex((l) => new RegExp("^\\s+ab " + want.replace(/[^\w-]/g, "") + "\\b").test(l)); if (start >= 0) { let end = start + 1; while (end < head.length && !/^\s+ab \w/.test(head[end])) end++; out = head.slice(start, end).join("\n"); } else out = markdownSection(rulesMarkdown(), want); }
  if (out !== null) printOnce("ab help " + want, out);
  else if (full) printOnce("ab help --full", head.join("\n"));
  else printOnce("ab help", helpIndex(head));
  process.exit(0);
}
const input = () => (args[0] && args[0].trim().startsWith("{") ? args[0] : fs.readFileSync(0, "utf8"));
// Input that is not valid JSON is bad input: exit 2, nothing written.
const parseInput = (text) => { try { return JSON.parse(text); } catch (e) { die(2, cmd + ": input is not valid JSON (" + e.message + ")", RAISE_CMDS.includes(cmd) ? "not_json" : undefined); } };

// ---- GitHub refresh (read only, through gh): CI failures and change requests on My PRs, Ready to approve on PRs
// that ask for the user's review, and whether posted review comments still exist. Skipped in tests (AB_NO_SERVER)
// and with AB_NO_GH=1. Runs the gh calls first, then applies the results under the lock.
const ghEnabled = () => !process.env.AB_NO_SERVER && !process.env.AB_NO_GH;
const prKeyOf = (link) => { const m = String(link ?? "").match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/); return m ? { repo: m[1], number: Number(m[2]) } : null; };
function ghCollect(b, { mine = true, others = true, posted = true } = {}) {
  const out = { mine: {}, others: {}, comments: [], errors: [] };
  const tryIt = (what, fn) => { try { return fn(); } catch (e) { out.errors.push(what + ": " + String(e.message ?? e).split("\n")[0].slice(0, 200)); return undefined; } };
  if (mine) for (const p of b.glance?.mine ?? []) {
    const key = "mypr:" + p.repo + "/" + p.number; const r = { ci: null, changes: null };
    // Failing: refresh what failed (keep the last report if nothing failed yet on a new run). Passing: clear it.
    if (p.ci === "failing") r.ci = tryIt(key + " ci", () => ciReport(p.repo, p.number)) ?? undefined;
    else if (p.ci === "passing") r.ci = null;
    else r.ci = undefined;
    if (p.state === "changes requested") { const pr = tryIt(key + " reviews", () => prData(p.repo, p.number)); if (pr) r.changes = changesFacts(pr, r.ci?.text ?? ""); else r.changes = undefined; }
    out.mine[key] = r;
  }
  if (others) for (const o of b.glance?.others ?? []) {
    if (!/review requested/i.test(o.who ?? "")) continue; const k = prKeyOf(o.link); if (!k) continue;
    const pr = tryIt("pr:" + k.repo + "/" + k.number, () => prData(k.repo, k.number));
    if (pr) out.others["pr:" + k.repo + "/" + k.number] = approvalState(pr);
  }
  if (posted) for (const d of b.reviews ?? []) {
    const posts = d.comments.filter((c) => c.status === "posted"); if (!posts.length) continue;
    let mineList = null;
    for (const c of posts) {
      if (c.url) {
        const r = tryIt(d.repo + "#" + d.pr + " " + c.id, () => reviewCommentCheck(c.url));
        if (r?.state === "deleted") out.comments.push({ repo: d.repo, pr: d.pr, id: c.id, deleted: true });
        else if (r?.state === "unknown") out.errors.push(`${d.repo}#${d.pr} ${c.id}: could not confirm comment exists (${r.reason})`);
        continue;
      }
      if (!/[./]/.test(c.path)) continue;
      mineList ??= tryIt(d.repo + "#" + d.pr + " comments", () => myReviewComments(d.repo, d.pr)) ?? [];
      // Same file and line, else the only unclaimed comment of mine on that file.
      const onFile = mineList.filter((m) => !m.claimed && (m.path === c.path || m.path.endsWith("/" + c.path) || c.path.endsWith(m.path)));
      const hit = onFile.find((m) => c.line != null && (m.line === c.line || m.original_line === c.line)) ?? (onFile.length === 1 ? onFile[0] : undefined);
      if (hit) { hit.claimed = true; out.comments.push({ repo: d.repo, pr: d.pr, id: c.id, url: hit.url }); }
    }
  }
  return out;
}
function ghApply(b, got) {
  const all = b.details && typeof b.details === "object" ? b.details : (b.details = {});
  const now = new Date().toISOString(); const needsBrief = [];
  const tidy = (k) => { const d = all[k]; if (d && Object.keys(d).every((x) => x === "updated_at")) delete all[k]; };
  for (const [k, r] of Object.entries(got.mine)) {
    const d = (all[k] ??= {});
    if (r.ci !== undefined) { if (r.ci) d.ci_report = r.ci.report; else delete d.ci_report; }
    if (r.changes !== undefined) {
      if (r.changes) { d.review_facts = r.changes.facts; d.review_scope = r.changes.scope; d.review_sig = r.changes.sig; if (d.review_brief_sig !== r.changes.sig) needsBrief.push(k); }
      else for (const x of ["review_facts", "review_scope", "review_sig", "review_plain", "review_questions", "review_brief_sig"]) delete d[x];
    }
    d.updated_at = now; tidy(k);
  }
  for (const [k, a] of Object.entries(got.others)) { const d = (all[k] ??= {}); if (a) d.approval = a; else delete d.approval; d.updated_at = now; tidy(k); }
  const ET = new Date().toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }) + " ET";
  for (const c of got.comments) {
    const d = (b.reviews ?? []).find((r) => r.repo === c.repo && r.pr === c.pr); const x = d?.comments.find((y) => y.id === c.id); if (!x) continue;
    if (c.deleted) { x.status = "skipped"; x.note = "deleted on GitHub (found " + ET + ")"; } else if (c.url) x.url = c.url;
  }
  return { needs_brief: needsBrief, approvals: got.others, ci: Object.keys(got.mine).filter((k) => all[k]?.ci_report), changes: Object.keys(got.mine).filter((k) => all[k]?.review_facts), comments: got.comments, errors: got.errors };
}

function decisionReviewPr(d) {
  const link = d.glance?.pr?.link ?? (typeof d.card_ref === "string" && /^https?:\/\//.test(d.card_ref) ? d.card_ref : "");
  const fromLink = /github\.com\/(?:[^/]+\/)?([\w.-]+)\/pull\/(\d+)/.exec(link);
  if (fromLink) return { repo: fromLink[1], pr: Number(fromLink[2]) };
  const fromGroup = /^pr:([\w.-]+)\/(\d+)$/.exec(d.group ?? "");
  if (fromGroup) return { repo: fromGroup[1], pr: Number(fromGroup[2]) };
  return null;
}
function perFindingCardsForPr(b, repo, pr) {
  return (b.decisions ?? []).filter((d) => {
    const p = decisionReviewPr(d);
    return p && p.repo === repo && p.pr === pr && isPerFindingReviewCard(d) && !d.superseded_by;
  });
}
function findingOnCard(d, id) {
  const raw = String(id ?? "").trim();
  const n = raw.replace(/^#/, "").replace(/^f/i, "");
  return (d.post_comments ?? []).find((c, i) => {
    const fn = findingNumberOf(c, i + 1);
    return String(fn) === n || c.id === raw || (c.n != null && String(c.n) === n);
  });
}


// Required shape for ab raise / ab assistant. Existing open cards are not rewritten to this shape; they still render.

function slackDraftFromFlags(rest, bot) {
  const usage = "usage: ab slack-draft --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> --id <id> --channel-id C… --channel \"#name\" --text \"...\" --why \"...\" --group ROWS-1234 --card-ref <url> [--thread ts] [--thread-link url] [--title \"...\"] [--priority high|medium|low] [--text-file f]";
  const take = (name) => flag(rest, name);
  bot = bot ?? take("--bot");
  const id = take("--id");
  const channelId = take("--channel-id");
  const channel = take("--channel");
  const textFile = take("--text-file");
  let text = take("--text");
  const why = take("--why");
  const group = take("--group");
  const cardRef = take("--card-ref") ?? take("--link");
  const thread = take("--thread");
  const threadLink = take("--thread-link");
  const title = take("--title");
  const priority = take("--priority");
  if (textFile !== undefined) {
    if (text !== undefined) dieRefuse(2, "slack-draft: use --text or --text-file, not both", "bad_flag");
    try { text = fs.readFileSync(textFile, "utf8"); } catch { dieRefuse(2, "slack-draft: cannot read --text-file " + textFile, "bad_flag"); }
  }
  if (!BOARD_BOTS.has(bot) || !id || !channelId || !channel || !text || !why || !group || !cardRef) dieRefuse(2, "slack-draft: " + usage, "bad_slack_draft");
  return slackDraftCard({ id, bot, why, group, card_ref: cardRef, title, priority,
    slack: { channel_id: channelId, channel, text, ...(thread !== undefined ? { thread_ts: thread } : {}), ...(threadLink !== undefined ? { permalink: threadLink } : {}) } });
}

// The same payload a refusal already answered is refused before lint runs: nothing about it changed, so the answer cannot either.
function refuseIdenticalResubmit(cmdName, bot, d) {
  if (CHECK_ONLY || LEGACY_STRIKES || !strikeItem) return;
  // Keyed by the card's board state too: the same payload after Eric answers, clears or reopens the card is a new question for the board.
  let state = "";
  try { const io = boardIO(), f = io.load(), c = "b" in f ? (f.b.decisions ?? []).find((x) => x.id === strikeItem) : null; state = JSON.stringify([c?.updated_at ?? null, c?.answer?.at ?? null, io.isCleared(strikeItem), io.archived(strikeItem)]); } catch { /* unreadable: payload only */ }
  payloadHash = createHash("sha256").update(cmdName + "\0" + (bot ?? "") + "\0" + JSON.stringify(d) + "\0" + state).digest("hex").slice(0, 16);
  if (refusedBefore(payloadHash)) dieRefuse(4, "identical_resubmit: this exact " + cmdName + " payload for " + strikeItem + " was already refused. " + TERMINAL_TAIL, "identical_resubmit");
}

// The same question from the same bot on the same PR or ticket under a new id: terminal (src/duplicate-question.ts). A re-raise of an existing id is not a new id.
function refuseDuplicateQuestion(cmdName, bot, d) {
  if (LEGACY_STRIKES || typeof d.id !== "string") return;
  let cards = [], board = {};
  try { const f = boardIO().load(); board = "b" in f ? f.b : {}; cards = board.decisions ?? []; } catch { return; }
  if (cards.some((c) => c?.id === d.id)) return;
  // Only a card still open, by the rule Home uses (cardStillOpen), blocks a new one: an answered card does not.
  const dup = duplicateQuestion(cards, d, bot, (c) => cardStillOpen(c, board));
  if (dup) dieRefuse(4, "duplicate_question: " + cmdName + " " + d.id + " asks the same question as your " + dup.state + " card " + dup.id + " on " + d.group + ". " + TERMINAL_TAIL, "duplicate_question");
}

// A new QA ready card for a PR and commit that already have an open ready card, in either id format (openQaReadyDuplicate, src/raise-core.ts): terminal.
function refuseDuplicateQaReady(d) {
  if (LEGACY_STRIKES || typeof d.id !== "string") return;
  let cards = [];
  try { const f = boardIO().load(); cards = "b" in f ? (f.b.decisions ?? []) : []; } catch { return; }
  if (cards.some((c) => c?.id === d.id)) return;
  const msg = openQaReadyDuplicate(cards, d.id);
  if (msg) dieRefuse(4, "duplicate_qa_ready: " + msg, "duplicate_qa_ready");
}

// A QA ready card for a teammate PR whose current base is not dev: refused, naming the base and Eric's rule (Dec 29 2026, card qa-pr-2511-ready-9a3d50d;
// src/base-gate.ts). --check refuses it too. The board raises the card itself once the PR targets dev.
function refuseBaseNotDev(d) {
  let msg = null;
  try { msg = teammateReadyBaseRefusal(sql(), d); } catch { return; }
  if (msg) dieRefuse(4, "base_not_dev: " + msg, "base_not_dev");
}

// An OK Eric already gave on another card for the same post target or blocker, within 7 days: terminal too (src/repeat-ok.ts). repeat_of is the way to ask again.
function refuseRepeatOk(cmdName, d) {
  if (LEGACY_STRIKES || typeof d.id !== "string") return;
  let cards = [];
  try { const f = boardIO().load(); cards = "b" in f ? (f.b.decisions ?? []) : []; } catch { return; }
  if (cards.some((c) => c?.id === d.id)) return;
  const hit = repeatOk(cards, d);
  if (hit) dieRefuse(4, "repeat_ok: " + repeatOkMessage(cmdName, d, hit) + " " + TERMINAL_TAIL, "repeat_ok");
}

// The refusals of a bot reply on a card whose text is already out: a sent card is terminal (exit 4, already_sent); an answered card that only a sent Slack
// draft is left beside must not go back to Eric's turn (exit 2, slack_only_wait; src/slack-only-wait.ts). Runs on the peeked board for --check too.
function refuseSentReply(board, card, status, question) {
  const sent = sentOutReplyError(card, status, question);
  if (sent) dieRefuse(4, "reply: " + sent, "already_sent");
  const replied = new Set(sql().prepare("SELECT card_id FROM slack_reply_seen").all().map((r) => String(r.card_id)));
  const only = slackOnlyReplyError(board, card, status, question, replied);
  if (only) dieRefuse(2, "reply: " + only, "slack_only_wait");
}

if (cmd === "raise" || cmd === "assistant" || cmd === "slack-draft") {
  const asAssistant = cmd === "assistant";
  const asSlack = cmd === "slack-draft";
  const cmdName = asAssistant ? "assistant" : asSlack ? "slack-draft" : "raise";
  if (CHECK_ONLY) args.splice(args.indexOf("--check"), 1);
  const raisedByFlag = flag(args, "--bot");
  const videoFlag = flag(args, "--video");
  // --changed / --force-card: Planner says the plan changed or needs Eric's call, so a generic plan card is raised normally (src/plan-autoroute.ts).
  const planChanged = ["--changed", "--force-card"].map((f) => args.includes(f) && (args.splice(args.indexOf(f), 1), true)).some(Boolean);
  if (raisedByFlag !== undefined && !BOARD_BOTS.has(raisedByFlag)) dieRefuse(2, cmdName + ": --bot must be Planner, QA, Engineer, dr eggbot or Grok Bot", "bad_bot");
  if (videoFlag !== undefined && !nonBlank(videoFlag)) dieRefuse(2, cmdName + ": --video needs a path to an .mp4 file", "bad_video");
  const jsonInput = args[0] && String(args[0]).trim().startsWith("{");
  const d = asSlack && !jsonInput ? slackDraftFromFlags(args, raisedByFlag) : parseInput(input());
  if (!d || typeof d !== "object" || Array.isArray(d)) dieRefuse(2, cmdName + ": input must be a JSON object", "not_object");
  if (typeof d.id === "string" && d.id.trim()) strikeItem = d.id.trim();
  // QA ready ids: the short format is stored as qa-pr-<N>-ready-<sha> (storedQaReadyId, src/raise-core.ts), so the duplicate checks see the stored id.
  if (typeof d.id === "string") { try { const f = boardIO().load(); if ("b" in f) d.id = storedQaReadyId(f.b, d.id); } catch { /* writeRaise decides */ } }
  try { raiseDraft = structuredClone(d); } catch { raiseDraft = null; }
  refuseIdenticalResubmit(cmdName, raisedByFlag, d);
  // A closed card (Eric answered, cleared, archived, sent, or the script closed it) is refused before any field rule, with what to do instead (GB-330).
  if (typeof d.id === "string" && d.id.trim()) { const closed = closedCardRefusal(boardIO(), { ...d, id: d.id.trim() }); if (closed) dieRefuse(closed.code, closed.msg, closed.rule); }
  refuseDuplicateQaReady(d);
  refuseBaseNotDev(d);
  refuseDuplicateQuestion(cmdName, raisedByFlag, d);
  refuseRepeatOk(cmdName, d);
  const link = d.link; delete d.link;                 // card-only field, not board schema
  if (link && !d.card_ref) d.card_ref = link;
  if (asAssistant) {
    if (d.section !== undefined && d.section !== "assistant") dieRefuse(2, 'assistant: section must be "assistant"', "assistant_misuse");
    d.section = "assistant";
  } else if (d.section !== undefined || d.rule !== undefined || d.seen !== undefined || d.proposed_fix !== undefined || d.bot !== undefined || d.fixes !== undefined) {
    dieRefuse(2, cmdName + ": Dr. Assistant findings use ab assistant '<json>', not raise", "assistant_misuse");
  }
  for (const k of Object.keys(d)) {
    if (k === "video") dieRefuse(2, cmdName + ": use --video <path to .mp4> to attach a video (don't put it in the JSON)", "video_in_json");
    if (!ALLOWED.has(k)) dieRefuse(2, "unknown field " + k + " (allowed: " + [...ALLOWED].join(", ") + ", link)", "unknown_field");
  }
  if (isSlackDraft(d) || asSlack) {
    d.kind = "slack_draft";
    if (d.slack && typeof d.slack === "object" && !Array.isArray(d.slack)) d.slack = normalizeSlack(d.slack);
  }
  if (raisedByFlag) d.raised_by = raisedByFlag;
  fillAuthor(d);                                      // left out: the id's bot prefix, else the caller's bot (--bot / AGENT_BOT)
  if (d.raised_by !== undefined && !BOARD_BOTS.has(d.raised_by)) dieRefuse(2, cmdName + ": --bot / raised_by must be Planner, QA, Engineer, dr eggbot or Grok Bot", "bad_bot");
  if (!asAssistant) adoptBot(d.raised_by);            // raised_by in the JSON names the bot too: telemetry and children carry it
  const lint = lintRaise(d, cmdName);
  if (lint) dieRefuse(2, lint.msg, lint.rule);
  if (CHECK_ONLY) {                                  // --check runs the real write's refusals too (lifecycle, cleared/archived, stored-card shape: group, link, priority), storing nothing
    const dry = writeRaise(boardIO(), structuredClone(d), { cmd: cmdName, dryRun: true });
    if (!dry.ok) dieRefuse(2, dry.msg, dry.rule);
  }
  if (CHECK_ONLY) {
    let heldBase = null;
    try { heldBase = reviewCardBaseHold(sql(), d); } catch { /* base unreadable: not held */ }
    const held = heldBase ? { held: true, reason: BASE_NOT_DEV + ": the PR targets " + heldBase + ", not dev; the card is saved but held off Eric's Home until it targets dev" } : {};
    console.log(JSON.stringify({ ok: true, check: true, id: d.id, ...held, note: "passes the raise rules; nothing written. Run the same command without --check to post." })); process.exit(0);
  }
  await requireSameLiveDb(load(true).b);
  // Generic Planner plan card on a ticket whose intake Eric approved: no card, straight to QA (src/plan-autoroute.ts).
  if (cmdName === "raise") {
    const { planAutoRouteCheck, autoRoutePlanToQa } = await import("../src/plan-autoroute.ts");
    const rc = planAutoRouteCheck(sql(), d, { changed: planChanged });
    if (rc.route) {
      lock();
      // An earlier copy of this plan card still open on his board comes down too (no tombstone, so the id can be raised later with --changed).
      { const f = load(); const k = (f.b.decisions ?? []).findIndex((x) => x.id === d.id);
        if (k >= 0 && !f.b.decisions[k].answer) { f.b.decisions.splice(k, 1); save(f, f.b); log({ op: "plan_autoroute_removed", id: d.id }); } }
      if (videoFlag !== undefined) d.video = videoFlag;
      const res = await autoRoutePlanToQa(sql(), d, rc);
      unlock?.();
      log({ op: "plan_autoroute", id: d.id, ticket: res.ticket, intake: res.intake, qa_wake: res.qa_wake });
      console.error("raise: " + d.id + " was not raised: Eric already approved the approach on " + res.intake + ", so the plan went straight to QA (QA wake: " + res.qa_wake + "). Nothing is on Eric's board for it. If the plan changed or needs his call, raise it again with --changed.");
      console.log(JSON.stringify({ ok: true, routed_to_qa: true, card_raised: false, id: d.id, ...res }));
      process.exit(0);
    }
  }
  lock();
  const wrote = writeRaise(boardIO(), d, { cmd: cmdName, video: videoFlag !== undefined ? (id) => copyReplyVideo(videoFlag, id, cmdName) : undefined });
  if (!wrote.ok) dieRefuse(wrote.code, wrote.msg, wrote.rule);
  for (const a of wrote.unreadAnswers) console.error("raise: " + d.id + " re-raised before you read his answer (" + a.at + "), verbatim: " + a.text);
  const title = wrote.stored.title;
  const posted = confirmed("card", d.id, d.raised_by ?? "", d.reraised_at ?? d.created_at ?? new Date().toISOString());
  const live = await waitServed((b) => b.decisions.some((x) => x.id === d.id && !x.answer && x.question === d.question));
  log({ op: asSlack ? "slack-draft" : asAssistant ? "assistant" : "raise", id: d.id, live, ...(d.repeat_of ? { repeat_of: d.repeat_of, card_bot: d.raised_by } : {}) });
  if (!live) {
    const remote = await served();
    if (remote && differentBoards(load(true).b, remote)) die(3, "this write went to " + DB_PATH + ". " + wrongDbMsg() + " Do NOT send the chat card.");
    die(3, "written to the board but the live board at " + URL_ + " does not serve it. Is the board server running (npm start)? Do NOT send the chat card until this passes.");
  }
  // A card whose sha is not the group's stamped SHA is stale the moment it lands (cardStale; ui/src/triage.ts hides it the same way):
  // never on Home, `ab open` skips it and `ab show` says closed. raise said POSTED anyway, so four Engineer push cards sat hidden
  // with nobody told (#2314, #2313, #2328, #2103, Dec 9-10 2026). Say so instead: exit 3, written but not on Home.
  // The one test of "visible to Eric" (ericsTurn, src/board-view.ts): its why starts "stale:" for a hidden SHA (ab's own cardStale is gone since a135d36).
  { const nb = load(true).b, nowCard = nb.decisions?.find((x) => x.id === d.id), turn = nowCard ? ericsTurn(nowCard, nb) : null;
    if (nowCard && !nowCard.answer && turn && !turn.open && turn.why.startsWith("stale:")) {
      const g = nowCard.group, st = nb.stamps?.[g], hd = nb.heads?.[g];
      log({ op: "raise_hidden_stale", id: d.id, group: g, sha: nowCard.sha, stamp: st ?? null, head: hd ?? null });
      die(3, "written, but hidden from Eric's Home as stale: card sha " + String(nowCard.sha).slice(0, 9) + " is not the " + (st && !sameSha(nowCard.sha, st) ? "stamped SHA for " + g + " (" + String(st).slice(0, 9) + ")" : nowCard.superseded_by ? "current card (superseded_by " + nowCard.superseded_by + ")" : "PR head for " + g + " (" + String(hd).slice(0, 9) + ")") + ". Run hooks/bin/ci and `ab stamp " + g + " <sha>` for that commit, then re-raise. Do NOT tell Eric it is on the board.");
    }
    // A QA review-comment card for a teammate PR not targeting dev is saved but held off Home (src/base-gate.ts): no POSTED line, nothing to tell Eric.
    if (nowCard && turn && !turn.open && turn.held && turn.why.startsWith(BASE_NOT_DEV)) {
      log({ op: "raise_held_base_not_dev", id: d.id, why: turn.why });
      console.error("raise: " + d.id + " saved with QA's drafts, but held off Eric's Home: " + turn.why + ". Eric's rule (Dec 29 2026): no review notifications for teammate PRs not pointing at dev. The board shows it once the PR targets dev. Do NOT tell Eric it is on the board.");
      console.log(JSON.stringify({ ok: true, board: "live", held: true, reason: turn.why, decision_id: d.id }, null, 2));
      process.exit(0);
    } }
  if (posted) announce(posted);
  console.log(JSON.stringify({ ok: true, board: "live", ...(posted ? { posted } : {}), ...(wrote.unreadAnswers.length ? { unread_answers: wrote.unreadAnswers } : {}), card: {
    title, context: d.context, question: d.question, ...(d.details ? { details: detailsText(d.details) } : {}), what_happens_after: d.what_happens_after,
    options: d.options.map((o) => o.label), multiSelect: !!d.multiSelect, allowCustom: d.allowCustom !== false,
    link: d.card_ref, decision_id: d.id, priority: priorityOf(d),
    ...(d.video ? { video: d.video } : {}),
    ...(isSlackDraft(d) ? { kind: "slack_draft", slack: d.slack } : {}),
    ...(asAssistant ? { section: "assistant", bot: d.bot, rule: d.rule, ...(d.seen ? { seen: d.seen } : {}), ...(d.proposed_fix ? { proposed_fix: d.proposed_fix } : {}), ...(d.fixes ? { fixes: d.fixes } : {}) } : {}),
    footer: "Also on your Action Board: http://" + HOST + ":" + PORT + (asAssistant ? "/#assistant" : "") + " (" + d.id + ")" } }, null, 2));
} else if (cmd === "say" || cmd === "notify") {
  const sayCmd = cmd; // notify is an alias of say: one code path
  if (CHECK_ONLY) args.splice(args.indexOf("--check"), 1);
  // ab say|notify --bot <name> --text "..." [--ref <card id, PR/ticket link, or wake item key>] [--answers <ask id>] [--next "1:15 PM ET"]: a bot's
  // statement that needs no answer. Never a card, never waits on Eric. Three paths (notification gate, src/notices.ts postNotice):
  //   (a) it answers one of Eric's board questions (--answers <ask id>, or his open question on the --ref item) -> NOTIFICATION;
  //   (b) --eric-said "<what Eric said, where/when>" (+ --ref <card id> to point at a card): Eric authorized this notification outside the
  //       board (chat, voice call, group chat) -> NOTIFICATION even without a question (Eric, Dec 23 2026);
  //   (c) neither -> activity-log row only (plus a completion record for its --ref); a no_question result tells the bot about (b).
  // Example (b): ab notify --bot "dr eggbot" --text "A new card is up for your decision." --ref <card id> --eric-said "Eric asked on the voice call to notify him when a new card is up"
  const NO_QUESTION = ["--options", "--option", "--question", "--multi", "--multiSelect", "--allow-custom", "--priority", "--what-happens-after", "--context"];
  for (const a of args) if (NO_QUESTION.includes(a.split("=")[0])) dieRefuse(2, sayCmd + ": " + a.split("=")[0] + " is not allowed: a statement has no options and no question (use ab raise to ask Eric something)", "say_has_question");
  // A flag given twice left the second copy behind as "unexpected argument --text", which hid the cause (Grok Bot notify refused, Dec 2 2026 11:08 AM ET). Name it.
  for (const f of ["--bot", "--text", "--title", "--ref", "--link", "--next", "--answers", "--eric-said"]) { const n = args.filter((a) => a === f).length; if (n > 1) dieRefuse(2, sayCmd + ": " + f + " was given " + n + " times; pass it once (put the whole message in ONE --text, or --text - with a quoted heredoc)", "say_usage"); }
  const sayBot = flag(args, "--bot") ?? callerBot(), sayNext = flag(args, "--next");
  let sayTitle = flag(args, "--title");
  // --text - reads the text from stdin (a quoted heredoc: --text - <<'EOF'), so long text never rides in a shell variable that can arrive empty (Engineer say_no_text twice, Dec 1 2026 6 PM).
  let sayText = flag(args, "--text");
  if (sayText === "-") { try { sayText = fs.readFileSync(0, "utf8"); } catch { sayText = ""; } }
  let sayRef = flag(args, "--ref");
  const sayLink = flag(args, "--link");
  // --answers <ask id>: the question of Eric's this answers. Only such a statement becomes a notification (src/notices.ts eligibleAsk);
  // without it the board finds his open question on the --ref item itself, and anything else goes to the activity log.
  const sayAnswers = flag(args, "--answers");
  // --eric-said "<what Eric authorized>": Eric authorized this notification outside the board, so it is a notification even without a question of his (Dec 23 2026).
  const sayEricSaid = flag(args, "--eric-said");
  if (sayEricSaid !== undefined && !String(sayEricSaid ?? "").trim()) dieRefuse(2, sayCmd + ": --eric-said needs what Eric authorized (his words or where he said it)", "say_usage");
  if (sayLink !== undefined) { if (sayRef !== undefined) dieRefuse(2, sayCmd + ": give --ref or --link, not both", "say_usage"); sayRef = sayLink; }
  // Strikes count per --ref, like raise counts per card: Engineer posting a batch of statements on different PRs with one shared slip
  // (placeholder card ids as --ref on #2024, #1838, #2103) woke triage on the 2nd though each retry posted 13s later (Dec 8 2026 7:59 AM ET).
  if (typeof sayRef === "string" && sayRef.trim()) strikeItem = "ref-" + sayRef.trim();
  if (args.length) dieRefuse(2, sayCmd + ": unexpected argument " + args[0] + " (usage: ab " + sayCmd + " --bot <name> --text \"...\" [--title \"short complete line\"] [--ref <card id, PR/ticket link, or wake item key> | --link <url>] [--answers <ask id>] [--eric-said \"<what Eric said, where/when>\"] [--next \"1:15 PM ET\"] [--check])", "say_usage");
  if (!BOARD_BOTS.has(sayBot)) dieRefuse(2, sayCmd + ": --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> is required", sayBot === undefined ? "no_bot" : "bad_bot");
  adoptBot(sayBot);
  // An empty --text usually means an unset shell variable (--text "$MSG"): Engineer say refused, argv 77 bytes, Dec 1 2026 6 PM. Say so, so the retry fixes the cause.
  if (typeof sayText !== "string" || !sayText.trim()) dieRefuse(2, sayCmd + ": --text is required (what you want Eric to know)" + (typeof sayText === "string" ? "; it arrived empty, likely an unset or empty shell variable. Write it inline in single quotes, or pass --text - with a quoted heredoc: ab say --bot <name> --text - <<'EOF' (text) EOF" : ""), "say_no_text");
  // A CI-status line (queued, pending, "not failed") is CI progress: it goes to the activity log like any statement nobody asked for (no refusal).
  const ciOnly = ciStatusOnly(sayText, sayTitle);
  // Only a statement that reaches Eric (an answer to his question) is held to the reading rules below; an activity-log line is kept as written.
  const rawRefKey = typeof sayRef === "string" && sayRef ? (isItemKey(sayRef) ? sayRef : /^https?:/.test(sayRef) ? null : "decision:" + sayRef.replace(/^decision:/, "")) : null;
  const toEric = !("reason" in eligibleAsk(sql(), { bot: sayBot, answers: sayAnswers ?? null, link: sayRef ?? null, itemKey: rawRefKey, text: sayText })) || !!sayEricSaid;
  // Bare ticket ids and PR numbers are linked here, not refused: a PR number takes the --ref's repo, else rows-backend (Dec 1 2026 Engineer refusal).
  // An over-long prose paragraph is split at sentence ends, not refused (Engineer say refused for 294 chars, Dec 1 2026), same as raise context.
  const text = splitLongParagraphs(linkBarePrs(linkBareTickets(fenceBareCode(sayText.trim())), refRepo(sayRef ?? sayLink) ?? "rows-backend"));
  if (toEric && visibleLen(text) > SAY_MAX) dieRefuse(2, sayCmd + ": text is " + visibleLen(text) + " visible chars; keep it to " + SAY_MAX + " or fewer, in short paragraphs or bullets", "say_too_long");
  const para = paragraphError(text, "text");
  if (toEric && para) dieRefuse(2, sayCmd + ": " + para, "long_paragraph");
  if (toEric && words(text).length < SAY_MIN_WORDS) dieRefuse(2, sayCmd + ": text needs at least " + SAY_MIN_WORDS + " plain words besides ids", "say_too_short");
  // Bare ticket ids and PR numbers in --title are linked like the text, not refused (Engineer say refused ticket_link for a bare #2016 in the title, Dec 1 2026 8 PM).
  if (typeof sayTitle === "string" && sayTitle.trim()) sayTitle = linkBarePrs(linkBareTickets(sayTitle.trim()), refRepo(sayRef ?? sayLink) ?? "rows-backend");
  if (sayTitle !== undefined) {
    if (typeof sayTitle !== "string" || !sayTitle.trim()) dieRefuse(2, sayCmd + ": --title is blank; pass a short complete line (100 visible chars or fewer) or leave it out", "say_bad_title");
    const te = noticeTitleError(sayTitle);
    if (te) dieRefuse(2, sayCmd + ": " + te + " (not truncated)", "say_bad_title");
  }
  if (sayNext !== undefined && !nonBlank(sayNext)) dieRefuse(2, sayCmd + ": --next, if given, cannot be blank", "say_bad_next");
  const linkErr = cardTicketLinkError({ text, ...(sayTitle !== undefined ? { title: sayTitle.trim() } : {}) });
  if (toEric && linkErr) dieRefuse(2, sayCmd + ": " + linkErr, "ticket_link");
  let storedRef = sayRef ?? null;
  if (sayRef !== undefined) {
    sayRef = workItemProofKey(sayRef);
    const parsed = parseSayRef(sayRef);
    if (parsed.kind === "bad") dieRefuse(2, sayCmd + ": --ref must be an https link (PR or ticket), the id of a card on the board, or a wake item key (decision:<id>, ticket:<id>, pr:<repo>/<n>, mypr:<repo>/<n>, prc:<repo>/<n>:<comment>, chk:<repo>/<n>:<name>, …)", "bad_ref");
    if (parsed.kind === "card") storedRef = parsed.id;
    else if (parsed.kind === "item") storedRef = parsed.key;
    else storedRef = parsed.stored;
  }
  // --check runs the same card-on-board refusal as the real post (an Engineer say refused bad_ref twice in a row, Dec 7 2026 4:09 PM ET).
  function refuseUnknownSayCard(b) {
    if (sayRef === undefined) return;
    const parsed = parseSayRef(sayRef);
    if (parsed.kind !== "card" || parsed.fromKey || cardKnown(b, parsed.id)) return;
    // A wake's "-> card <id> (re-raise this id)" names a card that may not be raised yet (a whole-review item, engineer-prc-2014-r6247875730):
    // proof by that id is stored as the wake item's own key, not refused (Engineer say refused bad_ref, Dec 8 2026 4:07 PM ET).
    const wakeKey = wakeItemKeyForCard(parsed.id);
    if (wakeKey) { storedRef = wakeKey; return; }
    // A card id that names a PR (engineer-pr-1976-...) gets the exact link to pass, so the first retry posts.
    const pr = /(?:^|-)prc?-(\d{3,6})(?:-|$)/.exec(parsed.id); // prc-: pr-watch card ids (engineer-prc-2024-blk-…), Dec 8 2026
    const hint = pr ? " (for example --ref https://github.com/ROWSHR/" + (refRepo(sayRef) ?? "rows-backend") + "/pull/" + pr[1] + ")" : " (an https PR or ticket link, or a wake item key such as pr:rows-backend/<n>)";
    dieRefuse(2, sayCmd + ": --ref " + sayRef + " is not a card on the board; give its link instead" + hint, "bad_ref");
  }
  function wakeItemKeyForCard(id) {
    if (!/-prc-\d{3,6}-r?\d+$/.test(id)) return null;
    try {
      const row = sql().prepare("SELECT item_key FROM wake_targets WHERE item_ref LIKE ? ORDER BY rowid DESC LIMIT 1").get("%-> card " + id + " (re-raise this id)%");
      return row && isItemKey(row.item_key) ? row.item_key : null;
    } catch { return null; }
  }
  if (CHECK_ONLY) { const cb = load(true).b; refuseUnknownSayCard(cb); refuseHiddenCardIds(sayCmd, cb, sayText, sayTitle); }
  if (CHECK_ONLY) { console.log(JSON.stringify({ ok: true, check: true, chars: text.length, note: "passes the " + sayCmd + " rules; nothing written. Run the same command without --check to post." })); process.exit(0); }
  await requireSameLiveDb(load(true).b);
  lock();
  const f = load();
  refuseUnknownSayCard(f.b);
  refuseHiddenCardIds(sayCmd, f.b, sayText, sayTitle);
  const at = new Date().toISOString();
  const title = noticeTitle(text, sayTitle) || null;
  let out;
  try {
    out = postNotice(sql(), { bot: sayBot, text, link: storedRef, title, next_update: sayNext === undefined ? null : sayNext.trim(), at, answers: sayAnswers ?? null, itemKey: storedRef && isItemKey(storedRef) ? storedRef : storedRef && !/^https?:/.test(storedRef) ? "decision:" + storedRef : null, kind: "bot.statement", dedupe: true, ericSaid: sayEricSaid ?? null, ...(ciOnly ? { category: "ci" } : {}) });
  } catch (e) { die(6, "NOT POSTED: the notice could not be written (" + String(e?.message ?? e).slice(0, 200) + ")", "not_posted"); }
  if (sayAnswers && !sayEricSaid && out.channel === "activity") dieRefuse(2, sayCmd + ": --answers " + sayAnswers + " is not an open question of Eric's (" + out.reason + "); the statement was kept in the activity log only", "bad_answers");
  if (out.channel === "activity") {
    // Not an answer to Eric: an activity-log row plus, for a wake item or card, a structured completion record (what pr-watch and
    // rewake read as this bot's claim; objective GitHub state still decides resolution). The log row keeps ref and text so the
    // existing proof readers (pr-watch commentSaid, rewake) see it exactly as before.
    const itemKey = storedRef && (isItemKey(storedRef) ? storedRef : !/^https?:/.test(storedRef) ? "decision:" + storedRef : null);
    const completion_id = itemKey || storedRef ? recordCompletion(sql(), { itemKey: itemKey ?? storedRef, bot: sayBot, outcome: "done", source: "say", evidence: { activity_id: out.activity_id, ...(storedRef && /^https?:/.test(storedRef) ? { url: storedRef } : {}) }, at }) : null;
    log({ op: "say", as: sayCmd, id: null, activity_id: out.activity_id, kind: "activity", ref: storedRef, text: text.slice(0, 2000), ...(out.duplicate_of ? { deduped: true } : {}) });
    // A repeat of this bot's line on the same item and head within a few minutes (card eggbot-bots-say-dedupe): the first line stands, the command still succeeds.
    // A QA FAIL that repeats the previous FAIL on the PR with the same pending drafts and no new finding (src/qa-repeat-fail.ts): kept off Eric's board.
    if (out.reason === "repeat_fail") { console.log(JSON.stringify({ ok: true, posted: null, channel: "activity", deduped: true, reason: "repeat_fail", activity_id: out.activity_id, duplicate_of: out.duplicate_of, completion_id, bot: sayBot, ref: storedRef, created_at: at, note: "Not posted: this FAIL repeats your previous FAIL on this PR (activity " + out.duplicate_of + ") with the same pending drafts and no new finding, so Eric gets nothing new. Nothing to retry. Name the new finding (\"New: ...\") or update the drafts if something changed." })); process.exit(0); }
    if (out.duplicate_of) { console.log(JSON.stringify({ ok: true, posted: null, channel: "activity", deduped: true, activity_id: out.activity_id, completion_id, bot: sayBot, ref: storedRef, created_at: at, note: "Already said: you wrote a line on this item at this head, about the same push, or the same line on this PR at this head (one statement covers every failed check of a head), in the last few minutes (activity " + out.activity_id + "), so this one was not added. Nothing to retry." })); process.exit(0); }
    console.error("LOGGED activity " + out.activity_id + " " + at + " (not a notification: " + out.reason + ")");
    if (out.reason === "no_question") console.error('HINT: if Eric asked you to send this as a notification, add --eric-said "<what Eric said, where/when>" and --ref <card id>.');
    console.log(JSON.stringify({ ok: true, posted: null, channel: "activity", activity_id: out.activity_id, completion_id, reason: out.reason, bot: sayBot, ref: storedRef, created_at: at, note: "Logged to the activity log, not shown to Eric: only an answer to a question he asked (--answers <ask id>, or his open question on the --ref item) becomes a notification. Cards are for decisions." + (out.reason === "no_question" ? ' If Eric asked you (in chat, on a voice call, in a group chat, anywhere outside the board) to send this as a notification, send it again with --eric-said "<what Eric said, where/when>" and --ref <card id>, e.g. ab notify --bot <name> --text "..." --ref <card id> --eric-said "Eric asked on the voice call to notify him when a new card is up".' : "") }));
    process.exit(0);
  }
  const id = out.id;
  const posted = confirmed("notice", id, sayBot, at);
  log({ op: "say", as: sayCmd, id, kind: "notice", answers: out.ask_id });
  announce(posted);
  console.log(JSON.stringify({ ok: true, posted, id, bot: sayBot, title, text, ref: storedRef, link: storedRef, next_update: sayNext === undefined ? null : sayNext.trim(), created_at: at }));
} else if (cmd === "done") {
  // ab done <item key> --bot <name> --outcome <...> [--until C] [--sha S] [--url U] [--note "..."]: structured completion evidence (src/completion.ts). Never a notice.
  const doneBot = flag(args, "--bot") ?? callerBot(), outcome = flag(args, "--outcome"), until = flag(args, "--until"), sha = flag(args, "--sha"), url = flag(args, "--url"), note = flag(args, "--note");
  const key = args[0];
  if (!key || args.length > 1) die(2, "usage: ab done <item key> --bot <name> --outcome <" + COMPLETION_OUTCOMES.join("|") + "> [--until <condition>] [--sha S] [--url U] [--note \"...\"]");
  if (!BOARD_BOTS.has(doneBot)) die(2, "done: --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> is required", doneBot === undefined ? "no_bot" : "bad_bot");
  adoptBot(doneBot);
  if (!isOutcome(outcome)) die(2, "done: --outcome must be one of " + COMPLETION_OUTCOMES.join(", "), "bad_outcome");
  if (until !== undefined && outcome !== "waiting") die(2, "done: --until only goes with --outcome waiting", "until_needs_waiting");
  if (until !== undefined && !isValidUntil(String(until))) die(2, "done: --until must be change, head_change, reviewer_state, non_repeat or reply_from:<login> (comma-separated for several)", "bad_until");
  const parsed = parseSayRef(workItemProofKey(key));
  if (parsed.kind === "bad") die(2, "done: " + key + " is not a wake item key, card id or https link", "bad_ref");
  const itemKey = parsed.kind === "item" ? parsed.key : parsed.kind === "card" ? "decision:" + parsed.id : parsed.stored;
  const at = new Date().toISOString();
  // A waiting record says what it waits for, and on a PR comment which thread, author and file, so pr-watch stays quiet there (src/thread-wait.ts).
  const waitFields = outcome === "waiting" ? waitEvidence(sql(), itemKey, { until: until ?? null, sha: sha ?? null }) : {};
  const id = recordCompletion(sql(), { itemKey, bot: doneBot, outcome, sha: sha ?? null, evidence: { ...waitFields, ...(url ? { url } : {}), ...(note ? { note: String(note).slice(0, 500) } : {}) }, source: "bot", at });
  recordActivity(sql(), { kind: "completion." + outcome, category: "completion", bot: doneBot, itemKey, text: note ? String(note).slice(0, 2000) : null, data: { completion_id: id, ...(sha ? { sha } : {}), ...(url ? { url } : {}) }, at });
  log({ op: "done", key: itemKey, outcome, completion_id: id });
  console.log(JSON.stringify({ ok: true, id, item_key: itemKey, outcome, created_at: at }));
} else if (cmd === "writes") {
  // ab writes [on|off] --bot <name> --eric-said "...": the GitHub writes switch (src/github-writes.ts). No argument: status, read-only.
  // on/off only with Eric's own words asking for it (Eric, Dec 16 2026 1:19 PM ET: he flips it himself, in chat or with the board chip).
  const { githubWritesView, setGithubWrites } = await import("../src/github-writes.ts");
  const wBot = flag(args, "--bot") ?? callerBot(), said = flag(args, "--eric-said");
  const want = args[0];
  if (want === undefined) console.log(JSON.stringify({ ok: true, ...githubWritesView(sql()) }));
  else {
    if ((want !== "on" && want !== "off") || args.length > 1) die(2, "usage: ab writes [on|off] --bot <name> --eric-said \"Eric's own words\"");
    if (!BOARD_BOTS.has(wBot)) die(2, "writes: --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> is required", wBot === undefined ? "no_bot" : "bad_bot");
    if (!said || !String(said).trim()) die(2, "writes: --eric-said \"...\" (Eric's own words asking for it) is required; only Eric flips the switch", "no_eric_words");
    adoptBot(wBot);
    setGithubWrites(sql(), want === "on", { by: wBot + " for Eric", said: String(said).slice(0, 500) });
    console.log(JSON.stringify({ ok: true, ...githubWritesView(sql()) }));
  }
} else if (cmd === "activity") {
  // ab activity [--bot B] [--pr repo#N] [--since ISO] [--limit N] [--json] [--full]: the activity log, newest first (read-only).
  // Short by default (src/short-output.ts): ACTIVITY.limit rows, --limit up to ACTIVITY.maxLimit, each text clipped; --full lifts both.
  const lim = flag(args, "--limit"), json = args.includes("--json"), full = args.includes(FULL_FLAG);
  const asked = lim ? Number(lim) : ACTIVITY.limit;
  if (!Number.isInteger(asked) || asked < 1) die(2, "activity: --limit must be a positive integer");
  const limit = full ? asked : Math.min(asked, ACTIVITY.maxLimit);
  const rows = listActivity(sql(), { bot: flag(args, "--bot"), pr: flag(args, "--pr"), since: flag(args, "--since"), limit });
  const cut = (t, n) => { const x = String(t ?? "").replace(/\s+/g, " ").trim(); return full || x.length <= n ? x : x.slice(0, n - 1) + "…"; };
  const capped = !full && asked > limit;
  if (json) console.log(JSON.stringify({ ok: true, rows: full ? rows : rows.map((r) => (r.text ? { ...r, text: cut(r.text, ACTIVITY.jsonText) } : r)), ...(full ? {} : { short: true }), ...(capped ? { limit_capped_at: limit } : {}) }));
  else {
    for (const r of rows) console.log(r.at + "  " + r.template + (r.text ? "\n    " + cut(r.text, ACTIVITY.text) : ""));
    if (!full && (capped || rows.length === limit)) console.log("(newest " + rows.length + (capped ? ", --limit capped at " + limit : "") + "; texts clipped; --full for more rows and whole texts)");
  }
} else if (cmd === "auth") {
  // ab auth check|list|grant|revoke: persistent authorization (src/authorization.ts). A new sha never invalidates it.
  const sub = args.shift();
  const pr = flag(args, "--pr"), repo = flag(args, "--repo"), ticket = flag(args, "--ticket"), branch = flag(args, "--branch"), workItem = flag(args, "--work-item");
  const q = { repo: repo ?? null, pr: pr ? Number(String(pr).replace(/^#/, "")) : null, ticket: ticket ?? null, branch: branch ?? null, workItem: workItem ?? null };
  const AUTH_USAGE = "usage: ab auth check --pr N [--repo R] [--ticket ROWS-N] [--branch B] | ab auth list [--pr N] [--ticket T] [--all] | ab auth grant --bot \"Grok Bot\" --source <ref> --quote \"Eric's words\" --said-at ISO --scope \"what\" [--pr N --repo R] [--ticket T] [--branch B] [--work-item K] | ab auth revoke <id> --reason \"...\" | ab auth use <id> --action push --sha S --outcome <minted|pushed|refused> [--pr N] [--branch B]";
  if (sub === "check") {
    const a = activeAuthorizationFor(sql(), q);
    if (!a) { attentionEvent("auth.missing", { refs: [q.pr ? "pr:" + (q.repo ?? "rows-backend") + "/" + q.pr : null, q.ticket, q.branch], outcome: "no_authorization", meta: { ...q } }); console.log(JSON.stringify({ ok: false, rule: "no_authorization", hint: "No active authorization covers this PR, ticket or branch. Standing fix kinds use write-approval --standing; a behavior change outside an approved plan or decision needs a decision card (ab build decision)." })); process.exit(3); }
    console.log(JSON.stringify({ ok: true, authorization: a }));
  } else if (sub === "list") {
    const all = args.includes("--all");
    const rows = q.pr || q.ticket || q.branch || q.workItem ? authorizationsFor(sql(), q, { all }) : sql().prepare("SELECT * FROM authorizations " + (all ? "" : "WHERE status = 'active' ") + "ORDER BY granted_at DESC LIMIT 100").all();
    console.log(JSON.stringify({ ok: true, authorizations: rows }));
  } else if (sub === "grant") {
    // Eric's chat words (the bot he talks to records them, like write-approval --eric-yes). Board answers grant automatically.
    const gBot = flag(args, "--bot") ?? callerBot(), source = flag(args, "--source"), quote = flag(args, "--quote"), saidAt = flag(args, "--said-at"), scope = flag(args, "--scope");
    if (gBot !== "Grok Bot") die(2, "auth grant: only Grok Bot records Eric's chat words (--bot \"Grok Bot\"); his board answers grant automatically", "bad_bot");
    if (!nonBlank(source) || !nonBlank(quote) || !nonBlank(saidAt) || !nonBlank(scope) || Number.isNaN(Date.parse(saidAt))) die(2, "auth grant: " + AUTH_USAGE);
    if (!q.pr && !q.ticket && !q.branch && !q.workItem) die(2, "auth grant: name what it covers: --pr, --ticket, --branch or --work-item");
    const a = grantAuthorization(sql(), { sourceKind: "eric_words", sourceId: source, quote, grantedAt: new Date(saidAt).toISOString(), scope, ...q, createdBy: gBot });
    log({ op: "auth-grant", id: a.id });
    console.log(JSON.stringify({ ok: true, authorization: a }));
  } else if (sub === "revoke") {
    const id = args[0], reason = flag(args, "--reason");
    if (!id || !nonBlank(reason)) die(2, "auth revoke: " + AUTH_USAGE);
    const ok = revokeAuthorization(sql(), id, { reason });
    log({ op: "auth-revoke", id });
    console.log(JSON.stringify({ ok, id }));
  } else if (sub === "use") {
    // hooks/bin/write-approval and push record each use: ab auth use <id> --action push --sha S --outcome minted|pushed|refused
    const id = args[0], action = flag(args, "--action"), sha = flag(args, "--sha"), outcome = flag(args, "--outcome");
    if (!id || !nonBlank(action) || !nonBlank(outcome)) die(2, "usage: ab auth use <id> --action push --sha S --outcome <minted|pushed|refused> [--pr N] [--branch B]");
    recordAuthorizationUse(sql(), { authId: id, action, sha: sha ?? null, repo: q.repo, pr: q.pr, branch: q.branch, outcome });
    console.log(JSON.stringify({ ok: true }));
  } else { console.log(AUTH_USAGE); process.exit(sub === "--help" || sub === "help" ? 0 : 2); }
} else if (cmd === "note") {
  if (CHECK_ONLY) args.splice(args.indexOf("--check"), 1);
  // ab note <id> --title ... --bot ... [--body ...|stdin]: a general note on the Notes tab (src/page-notes.ts). Never a card, never waits on Eric.
  const dismiss = args.includes("--dismiss"), restore = args.includes("--restore");
  for (const a of ["--dismiss", "--restore"]) while (args.includes(a)) args.splice(args.indexOf(a), 1);
  for (const f of ["--bot", "--title", "--body", "--reason"]) { const n = args.filter((a) => a === f).length; if (n > 1) dieRefuse(2, "note: " + f + " was given " + n + " times; pass it once", "note_usage"); }
  const noteBot = flag(args, "--bot") ?? callerBot(), noteTitle = flag(args, "--title"), reason = flag(args, "--reason");
  let noteBody = flag(args, "--body");
  const id = args.shift();
  if (dismiss && restore) die(2, "note: pick --dismiss or --restore, not both");
  if (args.length || !id) die(2, "note: " + (args.length ? "unexpected argument " + args[0] : "the note id is required") + "\n" + NOTE_USAGE);
  if (dismiss || restore) {
    const ok = (dismiss ? dismissNote : restoreNote)(sql(), id, new Date().toISOString(), ...(dismiss ? [reason ?? "dismissed with ab note"] : []));
    if (!ok) die(5, "note: no " + (dismiss ? "live" : "dismissed") + " note " + id);
    log({ op: "note", id, status: dismiss ? "dismissed" : "restored" });
    console.log(JSON.stringify({ ok: true, status: dismiss ? "dismissed" : "restored", id }));
    process.exit(0);
  }
  if (BOARD_BOTS.has(noteBot)) adoptBot(noteBot);
  if (typeof id === "string") strikeItem = "note-" + id;
  // The body is stdin (a file redirect or a quoted heredoc) unless --body is given; --body - also reads stdin.
  if (noteBody === undefined || noteBody === "-") { try { noteBody = fs.readFileSync(0, "utf8"); } catch { noteBody = ""; } }
  // Bare ticket ids and PR numbers are linked, not refused (same as ab say).
  const link = (t) => linkBarePrs(linkBareTickets(t), "rows-backend");
  const note = { id, bot: noteBot, title: typeof noteTitle === "string" ? link(noteTitle.trim()) : noteTitle, body: link(fenceBareCode(noteBody.trim())) };
  const bad = noteError(note);
  if (bad) dieRefuse(2, bad.error + "\n" + NOTE_USAGE, bad.rule);
  const linkErr = cardTicketLinkError({ text: note.body, title: note.title });
  if (linkErr) dieRefuse(2, "note: " + linkErr, "ticket_link");
  refuseHiddenCardIds("note", load(true).b, noteBody, noteTitle);
  if (CHECK_ONLY) { console.log(JSON.stringify({ ok: true, check: true, chars: note.body.length, note: "passes the note rules; nothing written. Run the same command without --check to post." })); process.exit(0); }
  await requireSameLiveDb(load(true).b);
  lock();
  const at = new Date().toISOString();
  let r;
  try { r = postNote(sql(), note, at); } catch (e) { die(6, "NOT POSTED: the note could not be written (" + String(e?.message ?? e).slice(0, 200) + ")", "not_posted"); }
  const posted = confirmed("note", id, noteBot, at);
  log({ op: "note", id, status: r.status });
  announce(posted);
  const dismissed = r.note.cleared_at !== null;
  if (r.kept_edit) console.error("ab: note " + id + ": Eric edited this note, so his text stays; your version is saved as the bot's latest and he can switch to it.");
  if (dismissed) console.error("ab: note " + id + ": Eric dismissed this note; it stays hidden (your version is saved).");
  console.log(JSON.stringify({ ok: true, posted, id, status: r.status, bot: noteBot, title: r.note.title, kept_edit: r.kept_edit, dismissed }));
} else if (cmd === "answer") {
  const by = flag(args, "--by"), at = flag(args, "--at") || new Date().toISOString(), custom = flag(args, "--custom");
  const action = flag(args, "--action");
  const sendText = flag(args, "--text");
  const id = args[0];
  if (!id || !["chat", "app"].includes(by)) die(2, "usage: ab answer <id> <opt[,opt]>|--custom text|--action send --text \"...\"|--action decline --by chat|app [--at ISO]");
  markRead("decision:" + id);
  lock(); const f = load(); const d = f.b.decisions.find((x) => x.id === id);
  if (!d) die(5, "no decision " + id + " on the board");
  if (d.answer) { console.log(JSON.stringify({ ok: true, status: "already-answered", answer: d.answer })); process.exit(0); }
  let a;
  if (action !== undefined) {
    if (action !== "send" && action !== "decline") die(2, "answer: --action must be send or decline");
    if (action === "send") {
      const t = (sendText ?? "").trim(); if (!t) die(2, "answer: --action send needs --text with the final message");
      a = { answer: "send", answer_label: "Send to Slack", answered_by: by, answered_at: at, action: "send", text: t };
    } else {
      a = { answer: "decline", answer_label: "Don't send", answered_by: by, answered_at: at, action: "decline" };
    }
  } else if (custom !== undefined) { const t = custom.trim(); if (!t) die(2, "blank custom text"); a = { answer: "custom", answer_label: t, answered_by: by, answered_at: at, custom_text: t }; }
  else {
    const pick = (args[1] || "").split(",").filter(Boolean); if (!pick.length) die(2, "need an option id");
    for (const x of pick) if (!d.options.some((o) => o.id === x)) die(2, "unknown option " + x);
    if (pick.length > 1 && !d.multiSelect) die(2, id + " is single-select");
    const p = d.options.filter((o) => pick.includes(o.id));
    a = d.multiSelect ? { answer: p.map((o) => o.id), answer_label: p.map((o) => o.label), answered_by: by, answered_at: at } : { answer: p[0].id, answer_label: p[0].label, answered_by: by, answered_at: at };
  }
  d.updated_at = new Date().toISOString(); d.answer = a; clearNote(d); save(f, f.b);
  const live = await waitServed((b) => b.decisions.some((x) => x.id === id && x.answer));
  log({ op: "answer", id, by, live });
  const auth = authorizeFromAnswer(sql(), d, at);
  console.log(JSON.stringify({ ok: true, status: "answered", live, answer: a, ...(auth ? { authorization: auth.id } : {}) }));
} else if (cmd === "clear") {
  const reason = flag(args, "--reason"); const id = args[0];
  if (!id || !reason) die(2, "usage: ab clear <id> --reason \"why\"");
  lock(); const f = load(); const card = f.b.decisions.find((x) => x.id === id);
  if (!card) die(5, "no decision " + id);
  const at = new Date().toISOString();
  // His "Not relevant anymore" on a review card also settles its open comments as Don't post: with one left open the board derives the card again.
  if (reason === NOT_RELEVANT_REASON) dismissCardRows(f.b, card, at);
  f.b.decisions = f.b.decisions.filter((x) => x.id !== id);
  save(f, f.b);
  // The tombstone keeps the removed card as it was, so ab restore can bring it back.
  addTomb({ id, reason, at, card });
  log({ op: "clear", id });
  console.log(JSON.stringify({ ok: true, status: "cleared", id }));
} else if (cmd === "review-close") {
  // ab review-close <repo>#<pr> --state merged|closed: the PR is over, so its drafted review stops asking Eric anything (the board's review-push-watch runs this).
  const state = flag(args, "--state"); const m = /^([\w.-]+)#(\d+)$/.exec(args[0] ?? "");
  if (!m || !["merged", "closed"].includes(state)) die(2, "usage: ab review-close <repo>#<pr> --state merged|closed");
  lock(); const f = load(); const at = new Date().toISOString();
  const r = closeReview(f.b, m[1], Number(m[2]), state, at);
  if (r.changed) {
    save(f, f.b);
    for (const card of r.removed) { addTomb({ id: card.id, reason: "PR " + state + "; nothing left to answer", at, card }); log({ op: "clear", id: card.id }); }
    log({ op: "review-close", pr: args[0], state });
  }
  console.log(JSON.stringify({ ok: true, pr: args[0], state, settled: r.settled, cleared: r.removed.map((c) => c.id) }));
} else if (cmd === "slack-posted") {
  // --board is the board's own record after it posted a Send itself (src/slack-send.ts): it also clears any send error and stores the posted text.
  const channel = flag(args, "--channel"), ts = flag(args, "--ts"), permalink = flag(args, "--permalink"), by = flag(args, "--bot") ?? process.env.AGENT_BOT;
  const viaBoard = args.includes("--board"); if (viaBoard) args.splice(args.indexOf("--board"), 1);
  const postedText = flag(args, "--text");
  const id = args[0];
  if (!id || !channel || !ts || args.length !== 1) die(2, "usage: ab slack-posted <card-id> --channel C… --ts 1234.5678 [--permalink https://…] [--bot <name>]");
  if (!/^[CGD][A-Z0-9]{8,}$/i.test(channel)) die(2, "slack-posted: --channel must be a Slack channel id (starts with C, G or D)");
  if (!/^\d+\.\d+$/.test(ts)) die(2, "slack-posted: --ts must look like a Slack timestamp (for example 1732650000.123456)");
  if (permalink !== undefined && !/^https:\/\//.test(permalink)) die(2, "slack-posted: --permalink must be an https URL");
  lock(); const f = load(); const d = f.b.decisions.find((x) => x.id === id);
  if (!d) die(5, "no decision " + id + " on the board");
  if (!isSlackDraft(d)) die(2, "slack-posted: " + id + " is not a slack_draft card");
  d.slack_posted = { channel, ts, ...(permalink !== undefined ? { permalink } : {}), at: new Date().toISOString(), ...(BOARD_BOTS.has(by) ? { by } : d.raised_by ? { by: d.raised_by } : {}), ...(viaBoard ? { via: "board", ...(postedText !== undefined ? { text: postedText } : {}) } : {}) };
  if (viaBoard) delete d.slack_error;
  save(f, f.b);
  log({ op: "slack-posted", id, channel, ts, ...(permalink !== undefined ? { permalink } : {}) });
  console.log(JSON.stringify({ ok: true, id, slack_posted: d.slack_posted }));
} else if (cmd === "posted") {
  // ab posted <card-id> --url https://… [--id N] [--bot <name>] [--board] [--text "..."]: records that a github_post card's comment is on GitHub.
  // The board writes this itself after it posted Eric's text (src/github-post.ts); it also clears any send error. Never run it for a card the board posts.
  const url = flag(args, "--url"), cid = flag(args, "--id"), by = flag(args, "--bot") ?? process.env.AGENT_BOT, postedText = flag(args, "--text");
  const viaBoard = args.includes("--board"); if (viaBoard) args.splice(args.indexOf("--board"), 1);
  const id = args[0];
  if (!id || !url || args.length !== 1) die(2, "usage: ab posted <card-id> --url https://… [--id N] [--bot <name>] [--board] [--text \"...\"]");
  if (!/^https:\/\//.test(url)) die(2, "posted: --url must be an https URL");
  lock(); const f = load(); const d = postRecord(f.b, id);
  if (!d) die(5, "no decision " + id + " on the board");
  if (isSlackDraft(d)) die(2, "posted: " + id + " is a slack_draft card (use slack-posted)");
  d.posted = { url, ...(cid !== undefined ? { id: cid } : {}), at: new Date().toISOString(), ...(BOARD_BOTS.has(by) ? { by } : d.raised_by ? { by: d.raised_by } : {}), ...(viaBoard ? { via: "board", ...(postedText !== undefined ? { text: postedText } : {}) } : {}) };
  if (viaBoard) { delete d.send_error; delete d.post_hold; }
  save(f, f.b);
  log({ op: "posted", id, url });
  console.log(JSON.stringify({ ok: true, id, posted: d.posted }));
} else if (cmd === "slack-error" || cmd === "send-error") {
  // ab send-error <card-id> [--message "..."] [--maybe-posted]: the board's Send to Slack / Post to GitHub failed; the card shows the message and stays open.
  // (slack-error is the old name.) No --message clears it. --maybe-posted: the destination may have taken the text (a timeout), so the next tap looks for it before posting.
  // Stored as slack_error on a Slack draft and send_error on any other card.
  const maybe = args.includes("--maybe-posted"); if (maybe) args.splice(args.indexOf("--maybe-posted"), 1);
  const message = flag(args, "--message"), id = args[0];
  if (!id || args.length !== 1) die(2, "usage: ab send-error <card-id> [--message \"...\"] [--maybe-posted]");
  lock(); const f = load(); const d = postRecord(f.b, id);
  if (!d) die(5, "no decision " + id + " on the board");
  const field = isSlackDraft(d) ? "slack_error" : "send_error";
  if (message === undefined) delete d[field]; else d[field] = { message: message.slice(0, 300), at: new Date().toISOString(), ...(maybe ? { maybe_posted: true } : {}) };
  save(f, f.b);
  log({ op: "send-error", id, cleared: message === undefined });
  console.log(JSON.stringify({ ok: true, id, [field]: d[field] ?? null }));
} else if (cmd === "post-hold") {
  // ab post-hold <card-id> [--reason needs_sha|not_on_branch|retry|returned --message "..." --text "..." [--sha S] [--attempt N --next ISO]]: Board-only.
  // The board's outbox for a reply Eric already approved: held until its fix commit is on the PR branch (src/fix-claim.ts), queued after a GitHub error
  // (retry, with backoff in --next), or handed back to its bot (returned). The board posts the stored text by itself. No --message clears the hold.
  const message = flag(args, "--message"), reason = flag(args, "--reason"), text = flag(args, "--text"), holdSha = flag(args, "--sha"), id = args[0];
  const holdAttempt = flag(args, "--attempt"), holdNext = flag(args, "--next");
  if (!id || args.length !== 1) die(2, "usage: ab post-hold <card-id> [--reason needs_sha|not_on_branch|retry|returned --message \"...\" --text \"...\" [--sha S] [--attempt N --next ISO]]");
  if (message !== undefined && (!["needs_sha", "not_on_branch", "retry", "returned"].includes(reason) || !nonBlank(text))) die(2, "post-hold: --reason needs_sha|not_on_branch|retry|returned and --text go with --message");
  if (holdAttempt !== undefined && !/^\d+$/.test(holdAttempt)) die(2, "post-hold: --attempt must be a whole number");
  if (holdNext !== undefined && Number.isNaN(Date.parse(holdNext))) die(2, "post-hold: --next must be an ISO time");
  if (holdSha !== undefined && !FIX_SHA_RE.test(holdSha)) die(2, "post-hold: --sha must be a commit sha");
  lock(); const f = load(); const d = postRecord(f.b, id);
  if (!d) die(5, "no decision " + id + " on the board");
  if (message === undefined) delete d.post_hold;
  else {
    delete d.send_error; // queued or handed back: no longer an error on the card
    const was = d.post_hold;
    const same = was && was.reason === reason && (was.sha ?? null) === (holdSha ?? null);
    d.post_hold = { reason, message: message.slice(0, 300), text, at: same ? was.at : new Date().toISOString(), ...(holdSha ? { sha: holdSha.toLowerCase() } : {}), ...(holdAttempt !== undefined ? { attempt: Number(holdAttempt) } : {}), ...(holdNext ? { next_at: new Date(holdNext).toISOString() } : {}) };
  }
  save(f, f.b);
  log({ op: "post-hold", id, cleared: message === undefined });
  console.log(JSON.stringify({ ok: true, id, post_hold: d.post_hold ? { ...d.post_hold, text: undefined } : null }));
} else if (cmd === "fix-sha") {
  // ab fix-sha <card-id> <sha> [--finding N]: the commit that holds the fix a reply claims. Fills {commit} in the reply and lets the board post it, by itself,
  // once the commit is on the PR branch on GitHub. Per-finding review cards take --finding N. Never posts anything itself.
  const finding = flag(args, "--finding"), id = args[0], sha = args[1];
  if (!id || !sha || args.length !== 2) die(2, "usage: ab fix-sha <card-id> <sha> [--finding N]");
  if (!FIX_SHA_RE.test(sha)) die(2, "fix-sha: <sha> must be a commit sha (7 to 40 hex characters)");
  lock(); const f = load(); const d = postRecord(f.b, id);
  if (!d) die(5, "no decision " + id + " on the board");
  if (Array.isArray(d.post_comments) && d.post_comments.length) {
    const n = finding === undefined ? (d.post_comments.length === 1 ? findingNumber(d.post_comments[0], 0) : null) : Number(finding.replace(/^#?f?/, ""));
    const c = n === null ? undefined : d.post_comments.find((x, i) => findingNumber(x, i) === n);
    if (!c) die(2, "fix-sha: " + id + " has several findings; pass --finding N (one of " + d.post_comments.map((x, i) => findingNumber(x, i)).join(", ") + ")");
    if (c.status === "posted" || c.status === "skipped") die(4, "fix-sha: finding " + n + " is already " + c.status);
    c.fix_sha = sha.toLowerCase();
  } else {
    if (githubDraftOf(d) === null) die(2, "fix-sha: " + id + " is not a GitHub reply card");
    if (d.posted) die(4, "fix-sha: " + id + " is already posted");
    d.fix_sha = sha.toLowerCase();
  }
  save(f, f.b);
  log({ op: "fix-sha", id, sha: sha.slice(0, 9) });
  console.log(JSON.stringify({ ok: true, id, fix_sha: sha.toLowerCase() }));
} else if (cmd === "answers-comment") {
  // ab answers-comment <card-id> --url <comment URL> --bot <Grok Bot|the card's bot>: points an approved, unposted reply at the comment it answers
  // (src/answers-comment-fix.ts). engineer-prc-2446-5090251032 was approved with its id on a sibling thread and no supported way to correct it (Dec 30 2026).
  const url = flag(args, "--url"), acBot = flag(args, "--bot"), id = args[0];
  if (!id || args.length !== 1 || !nonBlank(url) || !nonBlank(acBot)) die(2, "usage: ab answers-comment <card-id> --url <comment URL: github.com/<owner>/<repo>/pull/<n>#discussion_r<id> or #issuecomment-<id>> --bot <Grok Bot|the card's bot>");
  lock(); const f = load(); const d = postRecord(f.b, id);
  if (!d) die(5, "no decision " + id + " on the board");
  const r = setAnswersComment(d, url, acBot);
  if (!r.ok) die(r.code, "answers-comment: " + r.error);
  save(f, f.b);
  log({ op: "answers-comment", id, url: r.answers_comment.url, bot: acBot, requeued: r.requeued });
  console.log(JSON.stringify({ ok: true, id, answers_comment: r.answers_comment, requeued: r.requeued, post_hold: d.post_hold ? { ...d.post_hold, text: undefined } : null }));
} else if (cmd === "restore") {
  const id = args[0];
  if (!id || args.length !== 1) die(2, "usage: ab restore <id>");
  lock(); const f = load();
  if (f.b.decisions.some((x) => x.id === id)) die(4, id + " is already on the board");
  const t = lastTomb(id);
  if (!t || t.restored) die(5, "nothing to restore for " + id);
  if (!t.card || typeof t.card !== "object") die(4, id + " was cleared without a saved card; it cannot be restored");
  // Back at the end and open again; every other field (priority, created_at, updated_at) as it was saved.
  const { answer, ...card } = t.card;
  f.b.decisions.push(card); save(f, f.b);
  addTomb({ id, restored: true, at: new Date().toISOString() });
  await waitServed((b) => b.decisions.some((x) => x.id === id));
  log({ op: "restore", id });
  console.log(JSON.stringify({ ok: true, status: "restored", id }));
} else if (cmd === "priority") {
  const [id, level] = args;
  if (!id || !isPriority(level) || args.length !== 2) die(2, "usage: ab priority <id> <high|medium|low>");
  lock(); const f = load(); const d = f.b.decisions.find((x) => x.id === id);
  if (!d) die(5, "no decision " + id + " on the board");
  if (d.answer) die(4, id + " is already answered");
  const was = priorityOf(d);
  // Only this card's priority changes; its updated_at stays (save() moves the board's own updated_at).
  d.priority = level; save(f, f.b);
  const live = await waitServed((b) => b.decisions.some((x) => x.id === id && x.priority === level));
  log({ op: "priority", id, priority: level });
  console.log(JSON.stringify({ ok: true, id, priority: level, was, live }));
} else if (cmd === "glance") {
  const g = parseInput(fs.readFileSync(0, "utf8"));
  if (!g || typeof g !== "object" || Array.isArray(g)) die(2, "glance: input must be a JSON object");
  for (const k of ["waiting", "tickets"]) if (!Array.isArray(g[k])) die(2, "glance." + k + " must be an array");
  if ("parked" in g && !Array.isArray(g.parked)) die(2, "glance.parked must be an array");
  if (g.parked?.length) die(2, "glance.parked is retired: raise those as decisions with \"ab raise\" instead");
  // others: someone else's PR involving the user. Missing means []; each item is exactly {title, author, who, link}.
  const others = g.others ?? [];
  if (!Array.isArray(others)) die(2, "glance.others must be an array");
  const OTHER_KEYS = ["title", "author", "who", "link"];
  others.forEach((o, n) => {
    const at = "glance.others[" + n + "]";
    if (!o || typeof o !== "object" || Array.isArray(o)) die(2, at + " must be an object {title, author, who, link}");
    for (const k of Object.keys(o)) if (!OTHER_KEYS.includes(k)) die(2, at + " has unknown key " + k);
    for (const k of OTHER_KEYS) if (typeof o[k] !== "string" || !o[k].trim()) die(2, at + "." + k + " must be a non-blank string");
    if (!/^https?:\/\//.test(o.link)) die(2, at + ".link must start with http:// or https://");
  });
  lock(); const f = load(); f.b.glance = { waiting: g.waiting, tickets: g.tickets, others, ...(Array.isArray(f.b.glance?.mine) ? { mine: f.b.glance.mine } : {}) };
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "glance", live });
  console.log(JSON.stringify({ ok: true, live, counts: { waiting: g.waiting.length, tickets: g.tickets.length, others: others.length } }));
} else if (cmd === "pr-status") {
  const p = parsePrNote(args, process.env.AGENT_BOT || "Engineer");
  if (!p.ok) die(2, p.error);
  if (p.card) { let b = {}; try { b = JSON.parse(docGet("board") ?? "{}"); } catch {} if (!(b.decisions ?? []).some((d) => d.id === p.card)) die(5, "pr-status: no card " + p.card + " on the board"); }
  const saved = savePrNote(sql(), p.repo, p.number, p, new Date());
  console.log(JSON.stringify({ ok: true, ...saved }));
} else if (cmd === "mypr") {
  // My PRs: replaces glance.mine with the user's own open PRs.
  const raw = args[0] === undefined || args[0] === "-" ? fs.readFileSync(0, "utf8") : args[0];
  const list = parseInput(raw);
  if (!Array.isArray(list)) die(2, "mypr: input must be a JSON array of {repo, number, title, link, state, ci?, reviews?}");
  const KEYS = ["repo", "number", "title", "link", "state", "ci", "reviews"];
  list.forEach((p, n) => {
    const at = "mypr[" + n + "]";
    if (!p || typeof p !== "object" || Array.isArray(p)) die(2, at + " must be an object");
    for (const k of Object.keys(p)) if (!KEYS.includes(k)) die(2, at + " has unknown key " + k);
    for (const k of ["repo", "title", "link"]) if (!nonBlank(p[k])) die(2, at + "." + k + " must be a non-blank string");
    if (!isHttp(p.link)) die(2, at + ".link must start with http:// or https://");
    if (!Number.isInteger(p.number) || p.number < 1) die(2, at + ".number must be a positive integer");
    if (!MYPR_STATES.includes(p.state)) die(2, at + ".state must be one of " + MYPR_STATES.join(", "));
    if ("ci" in p && !MYPR_CI.includes(p.ci)) die(2, at + ".ci must be one of " + MYPR_CI.join(", "));
    if ("reviews" in p && (!Number.isInteger(p.reviews) || p.reviews < 0)) die(2, at + ".reviews must be a non-negative integer");
  });
  const got = ghEnabled() && !args.includes("--no-gh") ? ghCollect({ glance: { mine: list } }, { others: false, posted: false }) : null;
  lock(); const f = load(); f.b.glance = { ...f.b.glance, mine: list };
  const gh = got ? ghApply(f.b, got) : null;
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "mypr", count: list.length, live, gh: !!gh });
  console.log(JSON.stringify({ ok: true, live, count: list.length, ...(gh ? { gh } : {}) }));
} else if (cmd === "reviews" && args.includes("--pr")) {
  // ab reviews --pr N [--repo R]: that PR's drafted-review rows with their status; a declined row shows when Eric declined it and his note.
  const n = Number(flag(args, "--pr")); const repoF = flag(args, "--repo");
  if (!Number.isInteger(n) || n < 1) die(2, "reviews: --pr must be a positive integer (ab reviews --pr N [--repo R])");
  const rb = load().b;
  const hits = (rb.reviews ?? []).filter((r) => r.pr === n && (repoF === undefined || r.repo === reviewRepo(repoF)));
  cliObserve({ meta: { mode: "pr", pr_filter: n, repo_filter: repoF ?? null }, metrics: { records: hits.length, rows: hits.reduce((k, r) => k + (r.comments ?? []).length, 0) } });
  if (!hits.length) die(5, "reviews: no drafted review for PR " + n);
  const clipText = (t, k) => { const x = String(t ?? "").replace(/\s+/g, " ").trim(); return x.length > k ? x.slice(0, k - 1) + "…" : x; };
  for (const r of hits) {
    console.log(r.repo + "#" + r.pr + " " + clipText(r.verdict, 100) + (r.done ? " (done)" : ""));
    for (const c of r.comments ?? []) {
      const dec = isDeclinedRow(c) ? " by " + (c.declined.by ?? "Eric") + " " + c.declined.at + (c.declined.note ? ' note: "' + clipText(c.declined.note, 300) + '"' : "") : "";
      // Whether Eric can see it: the same rule as Home (rowVisibility -> ericsTurn), so a pending row on a hidden card says so.
      const v = r.closed ? { state: "settled" } : rowVisibility(rb, r, c);
      const seen = rowVisibilityLabel(v) ? " [" + rowVisibilityLabel(v) + "]" : "";
      console.log("  " + c.id + " " + (isDeclinedRow(c) ? "declined" : c.status) + dec + seen + " " + c.path + ":" + (c.line ?? "-") + " " + clipText(c.title || c.body, 80));
    }
  }
} else if (cmd === "reviews") {
  // Drafted reviews: upserts each draft by repo + pr (--replace replaces the whole list).
  const replace = args.includes("--replace"); const rest = args.filter((a) => a !== "--replace");
  const raw = rest[0] === undefined || rest[0] === "-" ? fs.readFileSync(0, "utf8") : rest[0];
  const list = parseInput(raw);
  cliObserve({ meta: { mode: replace ? "upsert_replace" : "upsert", input_sha256: typeof raw === "string" ? hashOf(raw).slice(0, 32) : null }, metrics: { input_bytes: typeof raw === "string" ? Buffer.byteLength(raw) : null, records: Array.isArray(list) ? list.length : null } });
  if (!Array.isArray(list)) die(2, "reviews: input must be a JSON array of {repo, pr, verdict, notes?, done?, comments:[...]}");
  list.forEach((d, n) => {
    const at = "reviews[" + n + "]";
    if (!d || typeof d !== "object" || Array.isArray(d)) die(2, at + " must be an object");
    for (const k of Object.keys(d)) if (!["repo", "pr", "verdict", "notes", "done", "comments"].includes(k)) die(2, at + " has unknown key " + k);
    if (!nonBlank(d.repo)) die(2, at + ".repo must be a non-blank string like app");
    d.repo = reviewRepo(d.repo); // "ROWSHR/rows-backend" and "rows-backend" are one review (src/review-rows.ts reviewRepo)
    if (!Number.isInteger(d.pr) || d.pr < 1) die(2, at + ".pr must be a positive integer");
    if (!nonBlank(d.verdict)) die(2, at + ".verdict must be a non-blank string");
    if ("notes" in d && typeof d.notes !== "string") die(2, at + ".notes must be a string");
    if ("done" in d && typeof d.done !== "boolean") die(2, at + ".done must be true or false");
    if (!Array.isArray(d.comments)) die(2, at + ".comments must be an array");
    const ids = new Set();
    d.comments.forEach((c, m) => {
      const ct = at + ".comments[" + m + "]";
      if (!c || typeof c !== "object" || Array.isArray(c)) die(2, ct + " must be an object");
      for (const k of Object.keys(c)) if (!["id", "severity", "title", "path", "line", "start_line", "head", "context", "body", "status", "url", "note"].includes(k)) die(2, ct + " has unknown key " + k);
      if (typeof c.id !== "string" || !/^[\w.-]{1,40}$/.test(c.id) || c.id === "pr") die(2, ct + ".id must be a short id like c1 (not \"pr\")");
      if (ids.has(c.id)) die(2, ct + ".id " + c.id + " is a duplicate"); ids.add(c.id);
      if (!REVIEW_SEVERITIES.includes(c.severity)) die(2, ct + ".severity must be one of " + REVIEW_SEVERITIES.join(", "));
      if (!nonBlank(c.path) || !nonBlank(c.body)) die(2, ct + ".path and .body must be non-blank strings");
      if (!(c.line === null || (Number.isInteger(c.line) && c.line > 0))) die(2, ct + ".line must be a positive integer or null");
      if ("title" in c && typeof c.title !== "string") die(2, ct + ".title must be a string");
      if ("start_line" in c && !(Number.isInteger(c.start_line) && c.start_line > 0 && (c.line === null || c.start_line <= c.line))) die(2, ct + ".start_line must be a positive integer no greater than line (the first line of a multi-line comment)");
      if ("head" in c && !(typeof c.head === "string" && /^[0-9a-f]{7,40}$/i.test(c.head))) die(2, ct + ".head must be the 7-40 hex SHA the comment was drafted at");
      if ("url" in c && !isHttp(c.url)) die(2, ct + ".url must start with http:// or https://");
      if ("note" in c && typeof c.note !== "string") die(2, ct + ".note must be a string");
      if (!REVIEW_STATUSES.includes(c.status)) die(2, ct + ".status must be one of " + REVIEW_STATUSES.join(", "));
      if ("context" in c && typeof c.context !== "string") die(2, ct + ".context must be a string (the story for Eric, never posted)");
      if (c.status === "pending") { const e = contextInBodyError(c.body, ct + ".body") ?? missingContextError(c, ct); if (e) die(2, e); }
      if (typeof c.context === "string") c.context = decodeEntities(c.context);
      // Bodies are raw Markdown: store `->`, never `-&gt;`.
      c.body = decodeEntities(c.body).replace(/^(\s*)```suggestions\b/gm, "$1```suggestion");
      if (typeof c.title === "string") c.title = decodeEntities(c.title);
      applyQuietSwap(c);
    });
  });
  lock(); const f = load();
  // A finding Eric already skipped on this PR comes back skipped, never open (see src/declined.ts).
  for (const d of list) {
    const prev = (Array.isArray(f.b.reviews) ? f.b.reviews : []).find((r) => r.repo === d.repo && r.pr === d.pr);
    // A pending comment that matches a row Eric declined (src/review-rows.ts declinedHit) is not re-raised: the row stays declined.
    const rows = prev?.comments ?? [];
    const back = new Set();
    const mapped = d.comments.map((c) => {
      const hit = c.status !== "posted" ? declinedHit(rows, c) : undefined;
      if (!hit) return c;
      declinedNotice(d.repo, d.pr, hit.id);
      back.add(hit.id);
      return { ...hit };
    });
    // Declined rows the new pass left out stay on the record, so a later pass cannot bring them back.
    for (const r of rows) if (isDeclinedRow(r)) back.add(r.id);
    const out = []; const seen = new Set();
    for (const c of mapped) {
      if (isDeclinedRow(c) && back.has(c.id)) { if (!seen.has(c.id)) { seen.add(c.id); out.push(c); } continue; }
      let id = c.id;
      for (let n = 1; back.has(id) || seen.has(id); n++) id = "c" + (mapped.length + rows.length + n); // a new comment never takes a declined row's id
      seen.add(id); out.push(id === c.id ? c : { ...c, id });
    }
    for (const r of rows) if (isDeclinedRow(r) && !seen.has(r.id)) { seen.add(r.id); out.push({ ...r }); }
    d.comments = out;
    const known = declinedOf(prev);
    d.comments = carryDeclined(known, d.comments).comments;
    carryPendingBot(prev?.comments, d.comments, (c) => c.id, new Date(), true);
    // Row-only state (answered on either view, the head it was drafted at, the reply to his question) survives a re-send.
    for (const c of d.comments) {
      const was = (prev?.comments ?? []).find((q) => q.id === c.id); if (!was) continue;
      // His edited-and-approved text is the row's body: a pass with QA's original draft is the same comment, still answered.
      // A failed post whose anchor moved is a fresh pending comment: no answered or auto_post carried over (but his approved body stays).
      const moved = clearFailedPostOnReanchor(was, c);
      // A hidden comment (code changed on the PR) stays hidden until QA re-raises it at a newer head or new lines.
      if (was.code_changed && !c.code_changed && (c.head === undefined || c.head === was.head) && ["path", "line", "start_line"].every((k) => c[k] === was[k])) c.code_changed = was.code_changed;
      if (keepsApproved(was, c.body)) { c.body = was.body; if (moved) continue; c.answered = was.answered; for (const k of ["auto_post", "posted_comment_id", "url", "status"]) if (was[k] !== undefined) c[k] = was[k]; continue; }
      if (!moved && was.answered && was.body === c.body && c.status === "pending") { c.answered = was.answered; if (was.auto_post) c.auto_post = was.auto_post; }
      for (const k of ["head", "answer_to_question", "start_line"]) if (!(moved && k === "start_line") && was[k] !== undefined && c[k] === undefined && was.body === c.body) c[k] = was[k];
    }
    const all = declinedOf({ declined: known, comments: d.comments });
    if (all.length) d.declined = all;
  }
  const keep = replace ? [] : (Array.isArray(f.b.reviews) ? f.b.reviews : []).filter((r) => !list.some((d) => d.repo === r.repo && d.pr === r.pr));
  f.b.reviews = [...keep, ...list];
  if (ghEnabled() && !args.includes("--no-gh")) { unlock(); const got = ghCollect(f.b, { mine: false }); lock(); const g = load(); g.b.reviews = f.b.reviews; ghApply(g.b, got); Object.assign(f, g); }
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "reviews", count: list.length, prs: list.map((d) => d.repo + "#" + d.pr), replace, live });
  // Drafts on a teammate PR not targeting dev are saved, but their card is held off Eric's Home until it does (src/base-gate.ts markBaseGated).
  const nb = load(true).b, sent = new Set(list.map((d) => d.repo + "#" + d.pr));
  const heldPrs = (nb.decisions ?? []).filter((x) => nb.base_gated?.[x.id] && sent.has(cardPr(x)?.repo + "#" + cardPr(x)?.pr)).map((x) => x.id);
  console.log(JSON.stringify({ ok: true, live, set: list.map((d) => d.repo + "#" + d.pr), total: f.b.reviews.length, ...(heldPrs.length ? { held_base_not_dev: heldPrs } : {}) }));
} else if (cmd === "gh-refresh") {
  // ab gh-refresh: the whole GitHub refresh (CI failures, change requests, Ready to approve, deleted comments).
  // Prints needs_brief: My PRs whose change requests have no up-to-date plain-words brief yet.
  if (!ghEnabled()) die(2, "gh-refresh: gh is disabled (AB_NO_GH or AB_NO_SERVER)");
  const got = ghCollect(load().b);
  lock(); const f = load(); const gh = ghApply(f.b, got);
  // Cards hidden only because merge-only commits moved the stamp come back (src/merge-only-cards.ts carryMergeOnly).
  let mo = { carried: [], duplicates: [] };
  try { mo = carryMergeOnly(f.b, sql()); } catch { /* git unreadable: nothing carried */ }
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  unlock();
  // Check items still waiting on CI: a rerun that went green since pr-watch's last pass clears now, and its draft is re-evaluated (board idea 113).
  const { settleStaleChecks } = await import("../src/work-ledger.ts");
  const { prDataAsync } = await import("./gh-enrich.mjs");
  const { qaRecordsOf } = await import("../src/feed.ts");
  let work;
  try { work = await settleStaleChecks(sql(), new Date(), { read: (repo, n) => prDataAsync(repo, n, "ROWSHR"), qaRecords: qaRecordsOf }); }
  catch (e) { work = { prs: [], resolved: [], running: [], drafts: [], errors: [String(e?.message ?? e).split("\n")[0].slice(0, 200)] }; }
  log({ op: "gh-refresh", ci: gh.ci.length, changes: gh.changes.length, errors: gh.errors.length, work_resolved: work.resolved, work_drafts: work.drafts });
  if (mo.carried.length || mo.duplicates.length) log({ op: "merge-only-carry", by: "script", source: "gh-refresh", carried: mo.carried.map((c) => c.id), carried_to: mo.carried.map((c) => c.id + "@" + String(c.to).slice(0, 9)), duplicates: mo.duplicates });
  console.log(JSON.stringify({ ok: true, live, ...gh, work }));
} else if (cmd === "review-status") {
  // ab review-status <repo>#<pr> <comment-id> <pending|posted|skipped> [--url <posted comment>] [--note "why"]
  //   [--answer-to-question "text"] [--body "revised will-post text"]
  //   or   ab review-status <repo>#<pr> <comment-id> --answer-to-question "text" [--body "text"]
  //   or   ab review-status <repo>#<pr> --done [--undone]
  // comment-id is a drafted-review id (c1) or a per-comment ops card finding number (1, #1, f1); with two cards on the PR, --card <id> names which.
  const urlFlag = flag(args, "--url"), noteFlag = flag(args, "--note");
  const answerQFlag = flag(args, "--answer-to-question"), bodyFlag = flag(args, "--body"), contextFlag = flag(args, "--context");
  const codeChangedFlag = flag(args, "--code-changed"), headFlag = flag(args, "--head");
  const autoFlag = flag(args, "--auto-post"), autoReason = flag(args, "--auto-reason"), autoAttempt = flag(args, "--auto-attempt"), commentIdFlag = flag(args, "--comment-id");
  // --card <id>: only that card's finding. Finding numbers are per card, so "1" on a PR with two cards named both (rows-backend#2024, Dec 10 2026).
  const cardFlag = flag(args, "--card");
  // --clear-post (with pending; board-only, src/review-auto-post.ts REPLAY_TAPS wrongPost): the row was marked posted with a reply that is not its own, so its
  // posted link, comment id and post state go.
  const clearPost = args.includes("--clear-post");
  if (clearPost && !args.includes("pending")) die(2, "review-status: --clear-post goes with pending");
  if (autoFlag !== undefined && !["posting", "posted", "failed", "holding"].includes(autoFlag)) die(2, "review-status: --auto-post must be posting, posted, failed or holding");
  const autoSha = flag(args, "--auto-sha"), autoNext = flag(args, "--auto-next");
  if (autoNext !== undefined && Number.isNaN(Date.parse(autoNext))) die(2, "review-status: --auto-next must be an ISO time");
  if (autoAttempt !== undefined && !/^\d+$/.test(autoAttempt)) die(2, "review-status: --auto-attempt must be a whole number");
  if (codeChangedFlag !== undefined && !/^[0-9a-f]{7,40}$/i.test(codeChangedFlag)) die(2, "review-status: --code-changed must be the new head SHA");
  if (headFlag !== undefined && !/^[0-9a-f]{7,40}$/i.test(headFlag)) die(2, "review-status: --head must be a commit SHA");
  const stampAuto = (c) => {
    if (autoFlag !== undefined) c.auto_post = { state: autoFlag, at: new Date().toISOString(), attempt: Number(autoAttempt ?? 1), ...(c.answered?.at ? { for: c.answered.at } : {}), ...(autoReason ? { reason: autoReason.slice(0, 40) } : {}), ...(autoSha && FIX_SHA_RE.test(autoSha) ? { sha: autoSha.toLowerCase() } : {}), ...(autoNext ? { next_at: new Date(autoNext).toISOString() } : {}) };
    if (commentIdFlag !== undefined) c.posted_comment_id = commentIdFlag.slice(0, 40);
  };
  if (urlFlag !== undefined && !isHttp(urlFlag)) die(2, "review-status: --url must start with http:// or https://");
  if (bodyFlag !== undefined && !nonBlank(bodyFlag)) die(2, "review-status: --body must be the revised Will post text");
  if (bodyFlag !== undefined) { const e = contextInBodyError(bodyFlag, "review-status: --body"); if (e) die(2, e); }
  if (answerQFlag !== undefined && !nonBlank(answerQFlag)) die(2, "review-status: --answer-to-question must be the reply to show on the card");
  // --start-line 0|none clears the range; --line and --start-line otherwise take a positive whole number.
  const startFlag = flag(args, "--start-line"), lineFlag = flag(args, "--line");
  const clearStart = startFlag === "0" || startFlag === "none";
  if (startFlag !== undefined && !clearStart && !/^[1-9]\d*$/.test(startFlag)) die(2, "review-status: --start-line must be a positive whole number (0 or none clears it)");
  if (lineFlag !== undefined && !/^[1-9]\d*$/.test(lineFlag)) die(2, "review-status: --line must be a positive whole number");
  const done = args.includes("--done"), undone = args.includes("--undone"); const rest = args.filter((a) => a !== "--done" && a !== "--undone" && a !== "--clear-post");
  const m = /^([\w.-]+)#(\d+)$/.exec(rest[0] ?? "");
  const hasRewrite = answerQFlag !== undefined || bodyFlag !== undefined || contextFlag !== undefined;
  const hasAnchor = startFlag !== undefined || lineFlag !== undefined;
  const hasStatus = rest.length === 3 && REVIEW_STATUSES.includes(rest[2]);
  const rewriteOnly = rest.length === 2 && (hasRewrite || autoFlag !== undefined || hasAnchor || codeChangedFlag !== undefined || headFlag !== undefined);
  if (!m || (!done && !undone && !hasStatus && !rewriteOnly)) die(2, "review-status: usage: ab review-status <repo>#<pr> <comment-id> <pending|posted|skipped> [--url <github link>] [--note \"why\"] [--answer-to-question \"text\"] [--body \"revised will-post text\"] | ab review-status <repo>#<pr> <comment-id> [--start-line N|none] [--line N] | ab review-status <repo>#<pr> <comment-id> --answer-to-question \"text\" [--body \"text\"] | ab review-status <repo>#<pr> --done|--undone");
  lock(); const f = load();
  const drafted = (f.b.reviews ?? []).find((r) => r.repo === m[1] && r.pr === Number(m[2]));
  const cards = perFindingCardsForPr(f.b, m[1], Number(m[2])).filter((d) => cardFlag === undefined || d.id === cardFlag);
  if (cardFlag !== undefined && cards.length === 0) die(5, "review-status: " + rest[0] + " has no per-comment review card " + cardFlag);
  if (!drafted && cards.length === 0) die(5, "review-status: no drafted review or per-comment review card for " + rest[0]);
  if (done || undone) {
    if (!drafted) die(2, "review-status: --done/--undone is for drafted reviews on the Reviews tab");
    drafted.done = done;
  } else {
    const addressed = rest[2] === "addressed";
    if (addressed && !nonBlank(noteFlag)) die(2, "review-status: addressed needs --note \"fixed at <sha>\" (what already fixed it)");
    const id = rest[1], status = addressed ? "skipped" : hasStatus ? rest[2] : undefined;
    // A card finding and the Reviews row it links to (finding.review === row.id) are one record: every update below goes
    // to both, each once. applyUpdate is the single per-target update; `row` picks the row's or the finding's field names.
    const applyUpdate = (c, row) => {
      if (status !== undefined) { c.status = status; clearNote(c); } else if (hasRewrite) clearNote(c);
      // A rewrite answers his note: --body replaces the draft, and either flag takes it off QA's plate.
      if (bodyFlag !== undefined) c.body = quietSwapText(bodyFlag.trim());
      if (contextFlag !== undefined) { if (contextFlag.trim()) c.context = contextFlag.trim(); else delete c.context; }
      if (answerQFlag !== undefined) c.answer_to_question = answerQFlag.trim();
      if (hasRewrite) reaskItem(c, new Date());
      if (urlFlag !== undefined) {
        c[row ? "url" : "posted_url"] = urlFlag;
        const rid = /#discussion_r(\d+)/.exec(urlFlag)?.[1]; // the comment id GitHub puts in the link
        if (rid && commentIdFlag === undefined && status === "posted") c.posted_comment_id = rid;
      }
      if (noteFlag !== undefined) { if (noteFlag.trim()) c.note = noteFlag.trim(); else delete c.note; }
      // Addressed: settled skipped with QA's note, not declined (declined is only Eric's Don't post, see declinedHit).
      if (addressed) { c.addressed = { at: new Date().toISOString(), by: "QA" }; delete c.code_changed; }
      if (codeChangedFlag !== undefined && c.status !== "posted" && c.status !== "skipped") c.code_changed = { head: codeChangedFlag, at: new Date().toISOString() };
      if (headFlag !== undefined) c.head = headFlag;
      if (clearPost) { delete c[row ? "url" : "posted_url"]; delete c.posted_comment_id; delete c.auto_post; }
      stampAuto(c);
    };
    const rows = new Set(), found = new Set(), out = [];
    const rowById = (rid) => drafted?.comments.find((x) => x.id === rid);
    const direct = rowById(id);
    if (direct) rows.add(direct);
    for (const card of cards) {
      const c = findingOnCard(card, id);
      if (c) found.add({ card, c });
    }
    if (!direct && found.size === 0) die(5, "review-status: " + rest[0] + " has no comment " + id);
    if (!direct && found.size > 1) die(2, "review-status: finding " + id + " is on more than one card for " + rest[0] + " (" + [...found].map((x) => x.card.id).join(", ") + "); pass --card <id>");
    if (hasAnchor && !direct) die(2, "review-status: --line/--start-line are only for drafted-review rows");
    if (status === "posted" && !direct && urlFlag === undefined) die(2, "review-status: posted needs --url <github comment or review link>");
    // Link both ways before anything is applied.
    for (const { c } of found) { const r = typeof c.review === "string" ? rowById(c.review) : undefined; if (r) rows.add(r); }
    for (const card of cards) for (const c of card.post_comments ?? []) {
      if (c && typeof c.review === "string" && [...rows].some((r) => r.id === c.review) && ![...found].some((x) => x.c === c)) found.add({ card, c });
    }
    if (direct && (hasAnchor || headFlag !== undefined)) {
      const c = direct;
      if (hasAnchor && c.status === "posted") die(2, "review-status: " + id + " is already posted; the anchor can't change");
      const line = lineFlag !== undefined ? Number(lineFlag) : c.line;
      const start = startFlag === undefined ? c.start_line : clearStart ? undefined : Number(startFlag);
      if (hasAnchor && Number.isInteger(start) && Number.isInteger(line) && start > line) die(2, "review-status: start_line (" + start + ") must be no greater than line (" + line + ")");
      const before = { ...c };
      if (lineFlag !== undefined) c.line = line;
      if (startFlag !== undefined) { if (start === undefined) delete c.start_line; else c.start_line = start; }
      if (headFlag !== undefined) c.head = headFlag;
      clearFailedPostOnReanchor(before, c); // a failed post that moves is a fresh pending comment
      delete c.code_changed; // the anchor was rechecked by QA: shown again
    }
    for (const r of rows) applyUpdate(r, true);
    for (const { card, c } of found) {
      applyUpdate(c, false);
      out.push({ card: card.id, n: c.n ?? id, ...(c.status ? { status: c.status } : {}), ...(c.posted_url ? { posted_url: c.posted_url } : {}), ...(c.note ? { note: c.note } : {}), ...(c.answer_to_question ? { answer_to_question: c.answer_to_question } : {}) });
    }
    const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
    log({ op: "review-status", pr: rest[0], comment: id, status, ...(addressed ? { addressed: true } : {}), ...(codeChangedFlag !== undefined ? { code_changed: true } : {}) });
    console.log(JSON.stringify({
      ok: true, live, pr: rest[0],
      ...(drafted ? { done: drafted.done ?? false, comments: drafted.comments.map((c) => ({ id: c.id, status: c.status, ...(c.line !== undefined ? { line: c.line } : {}), ...(c.start_line !== undefined ? { start_line: c.start_line } : {}) })) } : {}),
      ...(out.length ? { findings: out } : {}),
    }));
  }
  if (done || undone) {
    const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
    log({ op: "review-status", pr: rest[0], comment: rest[1] ?? null, status: done ? "done" : "undone" });
    console.log(JSON.stringify({ ok: true, live, pr: rest[0], done: drafted.done ?? false, comments: drafted.comments.map((c) => ({ id: c.id, status: c.status })) }));
  }
} else if (cmd === "detail") {
  // ab detail <key> '<json>' | ab detail <key> [-] < detail.json   merges {summary?, plan?, discussion?, actions?, questions?}
  // ab detail <key> --clear                                          removes the item's detail
  const key = detailKeyOf(args[0]);
  if (!key) die(2, "detail: usage: ab detail <key> [json|-] | ab detail <key> --clear (key like ticket:PROJ-2512, pr:app/209, mypr:app/209, waiting:<slug>, decision:<id>, page:tickets)");
  lock(); const f = load(); const all = f.b.details && typeof f.b.details === "object" ? f.b.details : {};
  if (args[1] === "--clear") { delete all[key]; }
  else {
    const raw = args[1] === undefined || args[1] === "-" ? fs.readFileSync(0, "utf8") : args[1];
    const d = parseInput(raw);
    const err = detailError(d); if (err) die(2, "detail: " + err);
    // A plan question re-asked under the same id with changed words is a fresh ask (asked_at); his older answer is history.
    if (Array.isArray(d.questions)) for (const q of d.questions) {
      const was = (all[key]?.questions ?? []).find((x) => x?.id === q?.id);
      if (q && typeof q === "object") carryItem(was, q, Boolean(was) && (was.question !== q.question || (was.context ?? "") !== (q.context ?? "")), { field: "asked_at", now: new Date() });
    }
    all[key] = { ...(all[key] ?? {}), ...d, updated_at: new Date().toISOString() };
  }
  f.b.details = all;
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "detail", key, cleared: args[1] === "--clear" });
  console.log(JSON.stringify({ ok: true, live, key, fields: all[key] ? Object.keys(all[key]) : [] }));
} else if (cmd === "ticket") {
  // ab ticket <key> <ticket.md> --plain "text" | --plain-file <f.md>: the full ticket plus a short plain-words
  // summary, shown above the questions and plan. Every ticket or plan-question item that asks the user something needs it.
  const plainText = flag(args, "--plain"); const plainFile = flag(args, "--plain-file");
  const rest = args.filter((a, i) => !["--plain", "--plain-file"].includes(a) && !["--plain", "--plain-file"].includes(args[i - 1]));
  const key = detailKeyOf(rest[0]);
  if (!key || !rest[1]) die(2, 'ticket: usage: ab ticket <key> <ticket.md> --plain "text" | --plain-file <f.md>');
  if (!fs.existsSync(rest[1])) die(2, "ticket: file not found: " + rest[1]);
  const text = fs.readFileSync(rest[1], "utf8");
  if (!text.trim()) die(2, "ticket: file is empty: " + rest[1]);
  if (plainFile !== undefined && !fs.existsSync(plainFile)) die(2, "ticket: file not found: " + plainFile);
  const plain = (plainFile !== undefined ? fs.readFileSync(plainFile, "utf8") : plainText ?? "").trim();
  if (!plain) die(2, 'ticket: an "In plain words" summary is required (--plain "text" or --plain-file <f.md>)');
  lock(); const f = load(); const all = f.b.details && typeof f.b.details === "object" ? f.b.details : {};
  all[key] = { ...(all[key] ?? {}), ticket: text, ticket_file: path.basename(rest[1]), plain, updated_at: new Date().toISOString() };
  f.b.details = all;
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "ticket", key, file: path.basename(rest[1]) });
  console.log(JSON.stringify({ ok: true, live, key, chars: text.length, plain: plain.length }));
} else if (cmd === "ask") {
  // ab ask '<json>' | ab ask - < payload.json: records what the owner'sent (a webhook payload: item.message,
  // decision.answered, decision.clarify, decision.not_relevant, review.answer; or a ready ask) in board.asks, so the
  // Conversation view shows it from any browser. Same id twice is a no-op. The /__ab/webhook forwarder calls this.
  const raw = args[0] === undefined || args[0] === "-" ? fs.readFileSync(0, "utf8") : args[0];
  let p; try { p = JSON.parse(raw); } catch { die(2, "ask: input must be JSON"); }
  // A page load re-sends the browser's delivered history (ui/src/App.tsx), almost all of it already stored. Answer that
  // without the board lock: a burst of such re-sends must not hold the lock against real writes (Dec 31 2026: 45 lost to exit 5).
  // The same checks run again under the lock below, so a write that does change something is never skipped.
  { const peek = load(); const a = askOf(p, peek.b); if (!a || !nonBlank(a.at)) die(2, "ask: not an ask or a known webhook payload");
    const why = askNoop(peek.b, a, recordResponse(peek.b, p).settled);
    if (why) { console.log(JSON.stringify({ ok: true, live: false, id: a.id, [why]: true, settled: false })); process.exit(0); } }
  lock(); const f = load();
  const a = askOf(p, f.b); if (!a || !nonBlank(a.at)) die(2, "ask: not an ask or a known webhook payload");
  const asks = Array.isArray(f.b.asks) ? f.b.asks : [];
  // A card answer is stored on the card here, in the same write that records the ask, so the answer survives a refresh,
  // another browser and a bot re-raise. A browser re-sending an answer the board already has heals a card that missed it.
  // One shared lifecycle: a note (finding note, revise note) parks and clears the card, an answer settles it. A revise
  // note is never an answer and never a Send.
  const { noted, settled } = recordResponse(f.b, p);
  const kept = askNoop(f.b, a, false); // duplicate, archived or dropped: heal the card at most, never re-add the ask
  if (kept && kept !== "before_reset") {
    if (settled) { save(f, f.b); log({ op: noted ? "note-pending" : "answer", id: p.decision_id, by: "app", healed: true }); }
    console.log(JSON.stringify({ ok: true, live: false, id: a.id, [kept]: true, settled })); process.exit(0);
  }
  // After ab wipe, a browser re-sending its old local history must not bring it back.
  if (kept === "before_reset") { console.log(JSON.stringify({ ok: true, live: false, id: a.id, before_reset: true })); process.exit(0); }
  if (settled && !noted) { const d = f.b.decisions.find((x) => x.id === p.decision_id); d.updated_at = new Date().toISOString(); }
  f.b.asks = [...asks, a].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0)).slice(-1000);
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "ask", id: a.id, key: a.item_key, kind: a.kind, settled });
  // His answer on a decision or plan card about a PR or ticket authorizes the approved work through push (src/authorization.ts).
  const auth = settled && !noted ? authorizeFromAnswer(sql(), f.b.decisions.find((x) => x.id === p.decision_id), a.at) : null;
  console.log(JSON.stringify({ ok: true, live, id: a.id, key: a.item_key, kind: a.kind, settled, ...(auth ? { authorization: auth.id } : {}) }));
} else if (cmd === "split-context") {
  // ab split-context [--dry-run]: moves a leading context story ("What this PR adds", "The gap", ...) out of every open
  // drafted comment's body into its context field, so only the ask is posted. Unclear shapes are left. Safe to rerun.
  // -> {"ok","moved":[ids],"dry_run"}
  // --backup <db>: an earlier board DB (the pre-split backup) to recover a comment's story from. Then a finding with no
  // context takes its card's context, and a Reviews-tab comment takes the context of the card finding for the same comment.
  // missing lists open drafts that still have none (the board shows "No context from the bot"; the bot must re-raise).
  const dry = args.includes("--dry-run"); const backup = flag(args, "--backup");
  let earlier;
  if (backup !== undefined) {
    if (!fs.existsSync(backup)) die(2, "split-context: --backup file not found");
    const { DatabaseSync } = await import("node:sqlite");
    const bdb = new DatabaseSync(backup, { readOnly: true });
    earlier = JSON.parse(bdb.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get()?.json ?? "{}"); bdb.close();
  }
  lock(); const f = load();
  const moved = splitBoardContext(f.b);
  const recovered = recoverBoardContext(f.b, earlier);
  if ((moved.length || recovered.length) && !dry) save(f, f.b);
  const missing = missingContext(f.b);
  log({ op: "split-context", count: moved.length, recovered: recovered.length, missing: missing.length, dry });
  console.log(JSON.stringify({ ok: true, moved, recovered, missing, dry_run: dry }));
} else if (cmd === "review-rows") {
  // ab review-rows [--dry-run]: the one-time move to one record per drafted review. Every card with findings (QA's
  // qa-<pr>-drafts) on a PR that has a drafted review becomes that review's `card` and leaves board.decisions; his answers,
  // notes and the drafted text stay on the rows. save() does this on every write; this runs it once and counts.
  // Safe to rerun. -> {"ok","migrated","skipped","done","dropped","linked":["repo#pr:cN"],"closed":[...],"dry_run"}
  //   migrated: cards moved now. done: reviews that already had their card. skipped: cards left on Home (no drafted review
  //   for the PR). dropped: superseded cards the record already has.
  const dry = args.includes("--dry-run");
  lock(); const f = load();
  const { migrated, skipped, done, dropped, linked } = migrateCards(f.b);
  // Answers he gave before rows kept them: his latest Post / Don't post on either view closes the row on both.
  const closed = backfillAnswers(f.b);
  if ((migrated || dropped || linked.length || closed.length) && !dry) save(f, f.b);
  log({ op: "review-rows", migrated, skipped, done, dropped, closed: closed.length, dry });
  console.log(JSON.stringify({ ok: true, migrated, skipped, done, dropped, linked, closed, dry_run: dry }));
} else if (cmd === "heal-answers") {
  // ab heal-answers: closes every card he answered that the board never marked answered (an answer ask exists, the card
  // has no answer, and the answer came after the card's latest revision) and parks findings whose last word from him is a
  // note (pending_bot). Safe to rerun. -> {"ok","healed":[ids],"parked":[findings]}
  lock(); const f = load();
  const healed = healAnswers(f.b);
  const parked = healNotes(f.b);
  if (healed.length || parked.length) save(f, f.b);
  log({ op: "heal-answers", count: healed.length, parked: parked.length });
  console.log(JSON.stringify({ ok: true, healed, parked }));
} else if (cmd === "reply") {
  // ab reply [--check] <item> "text" [--image path] [--alt "text"] [--question "q" --option "Label" ...]: appends a Assistant reply
  // (Markdown, links) to the item's thread with a timestamp. This is how to answer the owner on the board. The image is copied
  // into app/public/replies/. A question shows its options as one-click answers that go to the webhook as item.message.
  // The item moves to Needs you with an unread dot until the owner opens it. <item> is a detail key (pr:app/203,
  // mypr:app/209, ticket:PROJ-2512, decision:<id>, prc:<repo>/<n>:<comment>, chk:<repo>/<n>:<name>, and other wake keys),
  // a bare ticket key, or repo#N / #N for a PR.
  // ab reply <item> --progress "one short line" (max 90 chars): what the Where it's up to column on Home shows; alone, or with text / --status.
  // ab reply <item> --at <iso> "text": replaces the text of the existing reply with that timestamp (other fields stay).
  // ab reply --check ... : lint only, including the Slack-draft rule; writes nothing, no refusal notice.
  if (CHECK_ONLY) args.splice(args.indexOf("--check"), 1);
  const image = flag(args, "--image"); const video = flag(args, "--video"); const alt = flag(args, "--alt"); const question = flag(args, "--question"); const status = flag(args, "--status"); const progress = flag(args, "--progress");
  const qContext = flag(args, "--context"); const svg = flag(args, "--svg"); const suggestion = flag(args, "--suggestion");
  const answersCommentFlag = flag(args, "--answers-comment"); const postTextFlag = flag(args, "--post-text");
  const noPostTextFlag = args.includes("--no-post-text");
  if (noPostTextFlag) args.splice(args.indexOf("--no-post-text"), 1);
  if (postTextFlag !== undefined && noPostTextFlag) die(2, "reply: use --post-text or --no-post-text, not both");
  const atFlag = flag(args, "--at");
  const replyBotFlag = flag(args, "--bot");
  if (status !== undefined && !STATUS_RE.test(status)) die(2, "reply: --status must be working, done, passed:assistant, passed:ops or waiting:<who>");
  if (progress !== undefined && (!nonBlank(progress) || progress.trim().length > 90)) die(2, "reply: --progress must be one short line, 1 to 90 characters (it sets the Where it's up to column on Home)");
  const options = []; for (let o; (o = flag(args, "--option")) !== undefined; ) options.push(o);
  const [target, text] = args;
  if (text !== undefined && (!nonBlank(text) || text.trimStart().startsWith("--"))) die(2, 'reply: the text must not be empty or start with "--" (a mistyped flag such as --text would be posted as the reply). Pass the reply as the second argument: ab reply <item> "text"');
  if (!nonBlank(target) || (!nonBlank(text) && status === undefined && progress === undefined && atFlag === undefined)) die(2, 'reply: usage: ab reply <item> "text" [--bot <name>] [--image path] [--video path.mp4] [--alt "text"] [--svg file.svg] [--question "q" --context "short paragraph" --option "Label" ... [--suggestion "text"] [--supersedes id,...] [--post-text "text" --answers-comment <json> | --no-post-text]] [--status working|done|passed:assistant|passed:ops|waiting:<who>] [--progress \"one short line\"] (text is optional with --status or --progress); or ab reply <item> --at <iso> "text" to replace an existing reply\'s text');
  if (question !== undefined && (!nonBlank(question) || options.length < 2 || !options.every(nonBlank))) die(2, "reply: --question needs text and at least two --option values");
  if (question === undefined && options.length) die(2, "reply: --option needs --question");
  if (question !== undefined) { const e = contextParaError(qContext); if (e) die(2, "reply: --question " + e); }
  if (question === undefined && qContext !== undefined) die(2, "reply: --context goes with --question");
  if (question === undefined && (answersCommentFlag !== undefined || postTextFlag !== undefined || noPostTextFlag)) die(2, "reply: --answers-comment / --post-text / --no-post-text go with --question");
  let parsedAnswersComment;
  if (answersCommentFlag !== undefined) {
    try { parsedAnswersComment = JSON.parse(answersCommentFlag === "-" ? fs.readFileSync(0, "utf8") : answersCommentFlag); }
    catch (e) { die(2, "reply: --answers-comment is not valid JSON (" + e.message + ")"); }
  }
  const parsedPostText = noPostTextFlag ? null : postTextFlag;
  if (question === undefined && suggestion !== undefined) die(2, "reply: --suggestion goes with --question");
  if (svg !== undefined && image !== undefined) die(2, "reply: use --image or --svg, not both");
  if (video !== undefined && (image !== undefined || svg !== undefined)) die(2, "reply: use --video or --image/--svg, not both");
  if (video !== undefined && !nonBlank(video)) die(2, "reply: --video needs a path to an .mp4 file");
  if (svg !== undefined && (!fs.existsSync(svg) || !/\.svg$/i.test(svg))) die(2, "reply: --svg needs an .svg file: " + svg);
  const cleanSvg = svg !== undefined ? sanitizeSvg(fs.readFileSync(svg, "utf8")) : undefined;
  if (svg !== undefined && !cleanSvg) die(2, "reply: not an SVG: " + svg);
  const supersedes = flag(args, "--supersedes");
  if (supersedes !== undefined && (question === undefined || !nonBlank(supersedes))) die(2, "reply: --supersedes <question-id,...> needs --question");
  const bulk = bulkProblems(options.map((label) => ({ label })));
  if (bulk.length) die(2, "reply: " + bulk[0]);
  // A thread question with post_text gets the app's GitHub post block (editable text, Post, Don't post), so a made-up "Post ..." option
  // would hand Eric the comment outside that card (Engineer's "Post the reply only" on #2360, Dec 14 2026 2:42-2:49 PM ET).
  if (question !== undefined && typeof parsedPostText === "string" && parsedPostText.trim() && options.some((label) => /^\s*post\b/i.test(label))) {
    dieRefuse(2, "reply: a question with --post-text must not offer an option starting with \"Post\". Give --post-text plus --answers-comment only, with options that are not about posting: the app draws the editable text with Post and Don't post itself.", "post_option");
  }
  if (image !== undefined && !fs.existsSync(image)) die(2, "reply: image not found: " + image);
  if (image !== undefined && !/\.(png|jpe?g|gif|webp|svg)$/i.test(image)) die(2, "reply: image must be png, jpg, gif, webp or svg");
  const peek = load(true).b;
  let peekKey = detailKeyOf(target);
  const peekPr = /^(?:([\w.-]+)#|#)(\d+)$/.exec(target);
  if (peekPr) {
    const n = Number(peekPr[2]); const repo = peekPr[1];
    const mine = (peek.glance?.mine ?? []).find((m) => m.number === n && (!repo || m.repo === repo));
    const other = (peek.glance?.others ?? []).find((o) => new RegExp(`/${repo ? repo.replace(/[.]/g, "\\.") : "[\\w.-]+"}/pull/${n}(?:$|[/?#])`).test(o.link ?? ""));
    if (mine) peekKey = `mypr:${mine.repo}/${n}`;
    else if (other) peekKey = `pr:${/\/([\w.-]+)\/pull\//.exec(other.link)[1]}/${n}`;
    else die(2, "reply: no PR " + target + " on the board");
  }
  if (!peekKey) die(2, "reply: bad item " + target);
  const peekCard = peekKey.startsWith("decision:") ? (peek.decisions ?? []).find((x) => x.id === peekKey.slice(9)) : undefined;
  // Every bot reply stores which bot wrote it (a question on a prc: key showed under Unknown, Dec 10 2026 11:46 AM ET): --bot, else
  // AGENT_BOT, else the card the key names, else the one bot the board woke for that key. Refused only when none of them says.
  strikeItem = "reply-" + peekKey;
  if (replyBotFlag !== undefined && !BOARD_BOTS.has(replyBotFlag)) dieRefuse(2, "reply: --bot must be " + [...BOARD_BOTS].join(", "), "bad_bot");
  const replyBot = replyBotFlag ?? callerBot() ?? botOfKey(peek, peekKey) ?? wokenBotOf(sql(), peekKey);
  if (!replyBot) dieRefuse(2, "reply: --bot <" + [...BOARD_BOTS].join("|") + "> is required; " + peekKey + " does not say which bot is writing", "no_bot");
  adoptBot(replyBot);
  const slackMisuse = (peekCard && isSlackDraft(peekCard)) ? null : misplacedSlackDraftError({ text, question, context: qContext, options: options.map((label) => ({ label })) });
  if (slackMisuse) dieRefuse(2, "reply: " + slackMisuse, "use_slack_draft");
  const needsStatusPeek = atFlag === undefined && replyStatusError(peekCard, status, question);
  if (needsStatusPeek) dieRefuse(2, "reply: " + needsStatusPeek, "reply_needs_status");
  if (atFlag === undefined) refuseSentReply(peek, peekCard, status, question);
  if (CHECK_ONLY) { console.log(JSON.stringify({ ok: true, check: true, note: "passes the reply rules; nothing written. Run the same command without --check to post." })); process.exit(0); }
  await requireSameLiveDb(load(true).b);
  lock(); const f = load();
  let key = detailKeyOf(target);
  const pr = /^(?:([\w.-]+)#|#)(\d+)$/.exec(target);
  if (pr) {
    const n = Number(pr[2]); const repo = pr[1];
    const mine = (f.b.glance?.mine ?? []).find((m) => m.number === n && (!repo || m.repo === repo));
    const other = (f.b.glance?.others ?? []).find((o) => new RegExp(`/${repo ? repo.replace(/[.]/g, "\\.") : "[\\w.-]+"}/pull/${n}(?:$|[/?#])`).test(o.link ?? ""));
    if (mine) key = `mypr:${mine.repo}/${n}`;
    else if (other) key = `pr:${/\/([\w.-]+)\/pull\//.exec(other.link)[1]}/${n}`;
    else die(2, "reply: no PR " + target + " on the board");
  }
  if (!key) die(2, "reply: bad item " + target);
  const card = key.startsWith("decision:") ? (f.b.decisions ?? []).find((x) => x.id === key.slice(9)) : undefined;
  const needsStatus = atFlag === undefined && replyStatusError(card, status, question);
  if (needsStatus) dieRefuse(2, "reply: " + needsStatus, "reply_needs_status");
  if (atFlag === undefined) refuseSentReply(f.b, card, status, question);
  if (atFlag !== undefined) {
    if (!nonBlank(atFlag) || Number.isNaN(Date.parse(atFlag))) die(2, "reply: --at must be an ISO timestamp of an existing reply");
    if (question !== undefined || image !== undefined || video !== undefined || svg !== undefined || suggestion !== undefined || qContext !== undefined || supersedes !== undefined || status !== undefined || progress !== undefined || options.length) die(2, "reply: --at only updates the reply text");
    if (!nonBlank(text)) die(2, 'reply: usage: ab reply <item> --at <iso> "text"');
    const all = f.b.details && typeof f.b.details === "object" ? f.b.details : {};
    const prior = all[key]?.thread ?? [];
    const entry = prior.find((t) => t.at === atFlag);
    if (!entry) die(2, `reply: no reply at ${atFlag} on ${key}`);
    entry.text = text.trim();
    const updated = new Date().toISOString();
    all[key] = { ...(all[key] ?? {}), thread: prior, updated_at: updated };
    f.b.details = all;
    const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
    log({ op: "reply", key, at: atFlag, edited: true });
    console.log(JSON.stringify({ ok: true, live, key, at: atFlag, edited: true, replies: all[key].thread.length }));
  } else {
  const at = new Date().toISOString();
  markRead(key);
  const entry = { at, from: "bot", bot: replyBot, text: (text ?? "").trim() };
  if (status !== undefined) entry.status = status;
  if (progress !== undefined) entry.progress = progress.trim();
  if (image !== undefined) {
    const dir = REPLIES_DIR;
    fs.mkdirSync(dir, { recursive: true });
    const name = `${key.replace(/[^\w.-]+/g, "-")}-${Date.now()}${path.extname(image).toLowerCase()}`;
    fs.copyFileSync(image, path.join(dir, name));
    entry.image = "/replies/" + name;
    if (nonBlank(alt)) entry.image_alt = alt;
  }
  if (cleanSvg) {
    const dir = REPLIES_DIR;
    fs.mkdirSync(dir, { recursive: true });
    const name = `${key.replace(/[^\w.-]+/g, "-")}-${Date.now()}.svg`;
    fs.writeFileSync(path.join(dir, name), cleanSvg);
    entry.image = "/replies/" + name;
    if (nonBlank(alt)) entry.image_alt = alt;
  }
  if (video !== undefined) {
    entry.video = copyReplyVideo(video, key, "reply");
  }
  if (question !== undefined) {
    const qslug = question.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
    entry.question = {
      id: `${qslug}-${Date.now().toString(36)}`,
      text: question.trim(),
      context: qContext.trim(),
      ...(nonBlank(suggestion) ? { suggestion: suggestion.trim() } : {}),
      ...(parsedAnswersComment !== undefined ? { answers_comment: parsedAnswersComment } : {}),
      ...(parsedPostText !== undefined ? { post_text: parsedPostText } : {}),
      options: options.map((o, i) => ({ id: "o" + (i + 1), label: o.trim() })),
    };
    const paErr = postApprovalError({ ...entry.question, group: key });
    if (paErr) die(2, "reply: " + paErr);
    // The same fix-claim rule as ab raise: a reply that says "fixed" with no commit is refused (the board holds it until the commit is on the PR branch).
    const fixErr = fixReplyError({ post_text: entry.question.post_text });
    if (fixErr) { refusalErrors = [raiseError("fix_reply_no_sha", fixErr)]; die(2, "reply: " + fixErr, "fix_reply_no_sha"); }
  }
  const all = f.b.details && typeof f.b.details === "object" ? f.b.details : {};
  const prior = all[key]?.thread ?? [];
  for (const id of supersedes ? supersedes.split(",").map((x) => x.trim()).filter(Boolean) : []) {
    const old = prior.find((t) => t.question?.id === id);
    if (!old) die(2, `reply: no question ${id} on ${key}`);
    old.question.superseded_by = entry.question.id;
  }
  if (entry.question && !supersedes) {
    const qLbl = (s) => /^(?:[A-Z]+-\d+\s+)?(Q\d+[a-z]?)\b\s*(?:[:.=]|$)/i.exec(String(s || "").trim())?.[1]?.toUpperCase();
    const normQ = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
    const answeredIds = new Set((f.b.asks ?? []).filter((a) => a.item_key === key && a.reply_to).map((a) => a.reply_to));
    const newLbl = qLbl(entry.question.text);
    for (const prev of prior) {
      const pq = prev.question;
      if (!pq || pq.superseded_by || answeredIds.has(pq.id)) continue;
      if (key.startsWith("decision:") || (newLbl && qLbl(pq.text) === newLbl) || normQ(pq.text) === normQ(entry.question.text)) {
        pq.superseded_by = entry.question.id;
      }
    }
  }
  all[key] = { ...(all[key] ?? {}), thread: [...prior, entry], updated_at: at };
  f.b.details = all;
  const reopened = reopenForEric(f.b, card, status, at, entry.question);
  // waiting:eric must leave the card where he sees it (the one rule Home uses): a stale, settled or note-held card would claim
  // "waiting on Eric" while he has nothing to see. Nothing is written.
  if (card && !entry.question && String(status ?? "").toLowerCase() === "waiting:eric") {
    const t = ericsTurn(card, f.b);
    if (!t.open) dieRefuse(2, "reply: --status waiting:eric on " + card.id + ", but that card is not visible to Eric (" + t.why + ")", "waiting_card_hidden");
  }
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "reply", key, at, reopened, image: entry.image, video: entry.video, question: entry.question?.id }, { text: entry.text });
  // QA passing a Planner plan Eric approved wakes Engineer, however the plan reached QA (src/plan-qa-pass.ts; ROWS-6972, Dec 29 2026).
  let engineer;
  if (replyBot === "QA" && !entry.question) {
    const { qaPassCheck, routeQaPassToEngineer } = await import("../src/plan-qa-pass.ts");
    const qc = qaPassCheck(sql(), { bot: replyBot, key, status, text: entry.text });
    if (qc.route) {
      const woke = await routeQaPassToEngineer(sql(), qc, { at });
      engineer = { woken: woke, ticket: qc.ticket };
      log({ op: "plan_qa_pass", key, ticket: qc.ticket, auth: qc.auth_id, woke });
      console.error("reply: QA passed the " + qc.ticket + " plan, so Engineer was woken to build it (wake " + (woke ? "delivered" : "not delivered") + "). Do not wake Engineer by hand.");
    } else if (/^decision:planner-rows-/i.test(key) && /not approved|already woken/.test(qc.why)) {
      engineer = { woken: false, why: qc.why };
      console.error("reply: Engineer not woken: " + qc.why);
    }
  }
  console.log(JSON.stringify({ ok: true, live, key, at, ...(reopened ? { reopened: true } : {}), replies: all[key].thread.length, image: entry.image, video: entry.video, question: entry.question?.id, ...(engineer ? { engineer } : {}) }));
  }
} else if (cmd === "show" || cmd === "thread") {
  const id = args.find((a) => !a.startsWith("--"));
  if (!nonBlank(id)) die(2, cmd + ": usage: ab show <card> [--json]  (ab thread <card> is the same)");
  const b = load().b;
  const key = detailKeyOf(id);
  const d = (b.decisions ?? []).find((x) => x.id === id);
  const replies = b.details?.[key]?.thread ?? [];
  if (!d && !replies.length) die(2, cmd + ": no card " + id + " on the board");
  const turn = d ? ericsTurn(d, b) : null;
  const status = turn ? (turn.open ? "open" : "closed") : "n/a";
  const why = turn && !turn.open ? turn.why : undefined;
  if (args.includes("--json")) console.log(JSON.stringify({ id, bot: d?.raised_by ?? d?.bot ?? null, title: d?.title ?? null, status, ...(why ? { why } : {}), replies }));
  else {
    console.log(`${id} bot: ${d?.raised_by ?? d?.bot ?? "?"} | ${d?.title ?? "(no title)"} [${status}${why ? ": " + why : ""}]`);
    for (const t of replies) console.log(`[at ${t.at}] ${t.from}: ${t.text ?? ""}`);
  }
} else if (cmd === "read") {
  if (!nonBlank(args[0]) || /\s/.test(args[0])) die(2, "usage: ab read <decision id | item key>");
  const key = detailKeyOf(args[0]) ?? "decision:" + args[0];
  markRead(key);
  console.log(JSON.stringify({ ok: true, key, read: true }));
} else if (cmd === "wipe") {
  // ab wipe --yes: empties the board (cards, items, PRs, reviews, details, threads, asks) and sets reset_at, so asks
  // older than the wipe are ignored when a browser re-syncs. Keeps ticket_summaries. Back up the board database first.
  if (!args.includes("--yes")) die(2, "wipe: usage: ab wipe --yes (back up the board database, AGENT_BOARD_DB, first)");
  lock(); const f = load();
  const at = new Date().toISOString();
  f.b = { updated_at: f.b.updated_at, reset_at: at, decisions: [], glance: { waiting: [], tickets: [], others: [], mine: [] }, reviews: [], details: {}, asks: [], ticket_summaries: f.b.ticket_summaries ?? {} };
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "wipe", at });
  console.log(JSON.stringify({ ok: true, live, reset_at: at }));
} else if (cmd === "qa-record" || cmd === "qa-escape" || cmd === "qa-finding") {
  // QA's review record, kept in telemetry.db (not the board): per-criterion results per review, escapes, and the finding survival log. Strict input, idempotent upserts.
  const bot = flag(args, "--bot") ?? process.env.AGENT_BOT;
  const importFile = cmd === "qa-finding" ? flag(args, "--import") : undefined;
  // Short form: ab qa-record --bot QA --pass|--fail <repo>#<pr> <sha> [--note "..."] (src/qa-record.ts parseQaShort).
  const shortVerdict = cmd === "qa-record" ? ["--pass", "--fail"].find((f) => args.includes(f)) : undefined;
  if (shortVerdict) args.splice(args.indexOf(shortVerdict), 1);
  const shortNote = shortVerdict ? flag(args, "--note") : undefined;
  const [parse, USAGE] = { "qa-record": [parseQaRecord, QA_RECORD_USAGE], "qa-escape": [parseQaEscape, QA_ESCAPE_USAGE], "qa-finding": [parseQaFinding, QA_FINDING_USAGE] }[cmd];
  if (!BOARD_BOTS.has(bot)) die(2, cmd + ": usage: ab " + cmd + " --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> '" + USAGE + "' (or the JSON on stdin)" + (importFile === undefined && cmd === "qa-finding" ? " or --import <finding-log.jsonl>" : ""));
  let lines = ""; let parsed;
  if (importFile !== undefined) { try { lines = fs.readFileSync(importFile, "utf8"); } catch (e) { die(2, cmd + ": cannot read --import file " + importFile + " (" + String(e.code ?? e.message).slice(0, 60) + ")"); } }
  else if (shortVerdict) {
    parsed = parseQaShort(args[0], args[1], shortVerdict === "--pass", shortNote);
    if (!parsed.ok) die(2, parsed.error + "; expected " + QA_PASS_USAGE);
  } else {
    const text = args[0] && args[0].trim().startsWith("{") ? args[0] : fs.readFileSync(0, "utf8");
    let json; try { json = JSON.parse(text); } catch (e) { die(2, cmd + ": input is not valid JSON (" + e.message + "); expected " + USAGE); }
    parsed = parse(json);
    if (!parsed.ok) die(2, parsed.error + "; expected " + USAGE);
  }
  if (telemetryDisabled()) die(1, cmd + ": telemetry is off here (AB_TELEMETRY_DISABLE or a test run without TELEMETRY_DB); nothing was recorded");
  let db; try { db = openTelemetryDb(telemetryDbPath()); } catch (e) { die(1, cmd + ": cannot open the telemetry store (" + String(e.message ?? e).split("\n")[0].slice(0, 120) + "); nothing was recorded"); }
  try {
    const v = parsed?.value;
    if (importFile !== undefined) console.log(JSON.stringify({ ok: true, ...importQaFindings(db, lines, bot) }));
    else if (cmd === "qa-finding") console.log(JSON.stringify({ ok: true, fid: v.fid, stage: v.stage, created: saveQaFinding(db, v, bot).created }));
    else if (cmd === "qa-record") { const r = saveQaRecord(db, v, bot); console.log(JSON.stringify({ ok: true, repo: v.repo, pr: v.pr, sha: v.sha, verdict: v.verdict, criteria: v.criteria.length, ...r })); }
    else console.log(JSON.stringify({ ok: true, repo: v.repo, pr: v.pr, ref: v.ref, created: saveQaEscape(db, v, bot) }));
  } catch (e) { die(1, cmd + ": could not write the telemetry store (" + String(e.message ?? e).split("\n")[0].slice(0, 120) + ")"); }
  finally { try { db.close(); } catch { /* ignore */ } }
} else if (cmd === "idea") {
  const { addIdea, listIdeas, FIX_KINDS } = await import("../src/ideas.ts");
  if (args.includes("--list")) console.log(JSON.stringify(listIdeas(sql())));
  else {
    const bot = flag(args, "--bot") ?? process.env.AGENT_BOT;
    const text = flag(args, "--text"), ref = flag(args, "--ref"), fix = flag(args, "--fix");
    if (!BOARD_BOTS.has(bot) || isBlank(text) || (fix !== undefined && !FIX_KINDS.includes(fix))) die(2, "idea: usage: ab idea --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> --text \"...\" [--ref <repo>#<pr>|<card>] [--fix " + FIX_KINDS.join("|") + "]");
    console.log(JSON.stringify({ ok: true, ...addIdea(sql(), { bot, text, ref, fix }, new Date().toISOString()) }));
  }
} else if (cmd === "video-built") {
  // planner-video's mode-none result: the board wakes Planner only if no card carries this video in 30 minutes (src/video-built.ts).
  const ticket = flag(args, "--ticket"), video = flag(args, "--video"), specSha = flag(args, "--spec-sha");
  if (!ticket || !video || !specSha || !fs.existsSync(video)) die(2, "video-built: usage: ab video-built --ticket ROWS-N --video <mp4> --spec-sha <sha>");
  const { recordVideoBuilt } = await import("../src/video-built.ts");
  console.log(JSON.stringify({ ok: true, ...recordVideoBuilt(sql(), { ticket, video, spec_sha: specSha }, new Date().toISOString()) }));
} else if (cmd === "spike-verdict") {
  // Grok Bot's verdict on a box resource alert, kept in telemetry.db. Strict input, idempotent upsert on (resource, alert_at).
  const bot = flag(args, "--bot") ?? process.env.AGENT_BOT;
  if (!BOARD_BOTS.has(bot)) die(2, "spike-verdict: usage: ab spike-verdict --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> '" + SPIKE_VERDICT_USAGE + "' (or the JSON on stdin)");
  const text = args[0] && args[0].trim().startsWith("{") ? args[0] : fs.readFileSync(0, "utf8");
  let json; try { json = JSON.parse(text); } catch (e) { die(2, "spike-verdict: input is not valid JSON (" + e.message + "); expected " + SPIKE_VERDICT_USAGE); }
  const parsed = parseSpikeVerdict(json);
  if (!parsed.ok) die(2, parsed.error + "; expected " + SPIKE_VERDICT_USAGE);
  if (telemetryDisabled()) die(1, "spike-verdict: telemetry is off here (AB_TELEMETRY_DISABLE or a test run without TELEMETRY_DB); nothing was recorded");
  let db; try { db = openTelemetryDb(telemetryDbPath()); } catch (e) { die(1, "spike-verdict: cannot open the telemetry store (" + String(e.message ?? e).split("\n")[0].slice(0, 120) + "); nothing was recorded"); }
  try {
    const v = parsed.value;
    console.log(JSON.stringify({ ok: true, resource: v.resource, alert_at: v.alert_at, verdict: v.verdict, created: saveSpikeVerdict(db, v, bot) }));
  } catch (e) { die(1, "spike-verdict: could not write the telemetry store (" + String(e.message ?? e).split("\n")[0].slice(0, 120) + ")"); }
  finally { try { db.close(); } catch { /* ignore */ } }
} else if (cmd === "already-answered" && args.includes("--card")) {
  // ab already-answered --card <id> --repeat-of <earlier card id> [--bot <name>]: tags a card as a repeat of an earlier card he
  // already answered. Capture only: the card's text, stamps and answer flow are untouched (its updated_at stays, like ab priority).
  const id = flag(args, "--card"), of = flag(args, "--repeat-of"); flag(args, "--bot");
  if (!nonBlank(id) || !nonBlank(of) || args.length) die(2, "already-answered: usage: ab already-answered --card <id> --repeat-of <earlier card id> (or the plan-question form: ab already-answered <item> <Qid> ...)");
  lock(); const f = load(); const d = f.b.decisions.find((x) => x.id === id.trim());
  if (!d) die(5, "no decision " + id + " on the board");
  if (of.trim() === d.id) die(2, "already-answered: a card cannot repeat itself");
  if (!cardKnown(f.b, of.trim())) die(2, "already-answered: no open, answered or archived card " + of.trim());
  d.repeat_of = of.trim(); save(f, f.b);
  log({ op: "already-answered", id: d.id, repeat_of: d.repeat_of, card_bot: d.raised_by });
  console.log(JSON.stringify({ ok: true, status: "repeat-tagged", id: d.id, repeat_of: d.repeat_of }));
} else if (cmd === "already-answered") {
  // ab already-answered <item> <Qid> (--quote "his earlier words" --source "where" | --superseded-by "what replaces it")
  //   [--no-note]: marks a plan question as answered with the owner's own earlier words (or replaced by another question),
  // so the board never asks it again, and adds a one-line note on the item: You already answered this: "...".
  const quote = flag(args, "--quote"); const source = flag(args, "--source"); const sup = flag(args, "--superseded-by");
  const noNote = args.includes("--no-note"); const rest = args.filter((a) => a !== "--no-note");
  const [target, qid] = rest;
  const key = detailKeyOf(target ?? "");
  if (!key || !nonBlank(qid) || (quote === undefined) === (sup === undefined) || (quote !== undefined && (!nonBlank(quote) || !nonBlank(source))))
    die(2, 'already-answered: usage: ab already-answered <item> <Qid> (--quote "text" --source "where" | --superseded-by "text") [--no-note]');
  lock(); const f = load();
  const q = (f.b.details?.[key]?.questions ?? []).find((x) => x.id === qid);
  if (!q) die(2, `already-answered: no plan question ${qid} on ${key}`);
  const at = new Date().toISOString();
  if (quote !== undefined) { q.answered = { text: quote.trim(), source: source.trim(), at }; delete q.superseded_by; }
  else { q.superseded_by = sup.trim(); delete q.answered; }
  const det = f.b.details[key];
  if (!noNote) det.thread = [...(det.thread ?? []), { at, from: "bot", text: quote !== undefined ? `${qid}: You already answered this: "${quote.trim()}" (${source.trim()})` : `${qid}: replaced by ${sup.trim()}, so it's not asked here.` }];
  det.updated_at = at;
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "already-answered", key, question: qid, superseded: sup !== undefined });
  console.log(JSON.stringify({ ok: true, live, key, question: qid }));
} else if (cmd === "supersede") {
  // ab supersede <id> --by <id> [--force]: marks a Home decision as replaced so it is not an open ask.
  // ab supersede <item> <question-id> [--by <question-id>]: marks an earlier thread question as replaced, so the board
  // stops showing it as open (the newer question, if given, is the one the owner answers).
  const force = args.includes("--force"); if (force) args.splice(args.indexOf("--force"), 1);
  const by = flag(args, "--by");
  const [target, qid] = args;
  if (target && !qid && by) {
    lock(); const f = load();
    const d = f.b.decisions.find((x) => x.id === target);
    if (!d) die(5, "no decision " + target + " on the board");
    const other = f.b.decisions.find((x) => x.id === by);
    if (!other) die(5, "no decision " + by + " on the board");
    if (!d.answer && !d.superseded_by && !isStatement(d) && !relatedForSupersede(d, other) && !force) {
      die(2, "supersede: " + target + " is a live unanswered question and " + by + " is not about the same PR or comment; pass --force if you mean to close it");
    }
    d.superseded_by = by;
    if (!d.stale_reason) d.stale_reason = "Replaced by " + by;
    const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
    log({ op: "supersede", id: target, by });
    console.log(JSON.stringify({ ok: true, live, id: target, superseded_by: by }));
  } else {
  const key = detailKeyOf(target ?? "");
  if (!key || !nonBlank(qid)) die(2, "supersede: usage: ab supersede <id> --by <id> [--force]  or  ab supersede <item> <question-id> [--by <question-id>]");
  lock(); const f = load();
  const thread = f.b.details?.[key]?.thread ?? [];
  const t = thread.find((e) => e.question?.id === qid);
  if (!t) die(2, `supersede: no question ${qid} on ${key}`);
  if (by !== undefined && !thread.some((e) => e.question?.id === by)) die(2, `supersede: no question ${by} on ${key}`);
  t.question.superseded_by = by ?? "superseded";
  f.b.details[key].updated_at = new Date().toISOString();
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "supersede", key, question: qid, by: t.question.superseded_by });
  console.log(JSON.stringify({ ok: true, live, key, question: qid, superseded_by: t.question.superseded_by }));
  }
} else if ((cmd === "brief" && (args.includes("--bot") || (args[0] !== undefined && !args[0].trim().startsWith("{")))) || cmd === "handoff") {
  // ab brief <item> --bot B / ab handoff <item> --bot B < note (src/item-brief.ts): one fresh session per work item.
  const { parseBriefItem, briefKey, itemArg, renderBrief, seenOf, handoffNoteError, saveHandoff, lastBotMessage, fallbackHandoffNote, qaHandoffs, subagentEnvLine } = await import("../src/item-brief.ts");
  const { gatherBrief, clipCardText, feedPrs, findFeedPr } = await import("../src/item-brief-facts.ts");
  const bot = flag(args, "--bot") ?? process.env.AGENT_BOT;
  const usage = "usage: ab " + cmd + " <PR number | repo#N | card id> --bot <" + [...BOARD_BOTS].join("|") + ">" + (cmd === "handoff" ? ' --note "what was done, what is left"' : "");
  // --note is taken out first so its text is never read as the item.
  const noteFlag = cmd === "handoff" ? flag(args, "--note") : undefined;
  const raw = args.find((a, i) => !a.startsWith("--") && !["--bot", "--since"].includes(args[i - 1]));
  if (!BOARD_BOTS.has(bot) || raw === undefined) die(2, cmd + ": " + usage);
  const feed = feedPrs(sql());
  const bare = /^#?(\d+)$/.exec(raw.trim());
  const item = parseBriefItem(raw, (bare ? findFeedPr(feed.prs, null, Number(bare[1]))?.repo : null) ?? "rows-backend");
  if (!item) die(2, cmd + ": " + JSON.stringify(raw) + " is not a PR or a card id. " + usage);
  const b = load().b;
  let card = null;
  if (item.kind === "card") {
    card = (b.decisions ?? []).find((x) => x.id === item.id) ?? null;
    if (!card) { const row = sql().prepare("SELECT json FROM archive_cards WHERE card_id = ?").get(item.id); card = row ? JSON.parse(row.json) : null; }
    if (!card) die(5, cmd + ": no card " + item.id + " on the board or in the archive");
  }
  if (cmd === "handoff") {
    // --note wins over stdin. A terminal stdin is never waited on (no pipe given = no note).
    let note = noteFlag;
    if (note === undefined || !note.trim()) { let piped = ""; if (!process.stdin.isTTY) { try { piped = fs.readFileSync(0, "utf8"); } catch { piped = ""; } } if (piped.trim()) note = piped; }
    let auto = null;
    if (!note || !note.trim()) {
      // A blank note is not refused (card grok-bots-handoff-empty-note, Eric Dec 17 2026 12:25 AM ET): reuse the bot's newest board message.
      const m = lastBotMessage(sql(), b.details, item, bot);
      note = fallbackHandoffNote(m);
      auto = m ? (m.on_item ? "reused_last_message_on_item" : "reused_last_message") : "placeholder";
    }
    const bad = handoffNoteError(note);
    handoffParkKey = "handoff:" + bot + ":" + briefKey(item);
    if (bad) die(2, "handoff: " + bad, "handoff_note");
    const facts = gatherBrief(sql(), item, bot, b, card, { now: new Date(), defaultRepo: "rows-backend", files: () => null });
    const saved = saveHandoff(sql(), { item: briefKey(item), bot, note, head_sha: facts.pr?.head_sha ?? card?.sha ?? null, at: new Date().toISOString() }, seenOf(facts));
    try { clearRefusalWake(sql(), [handoffParkKey, "handoff:" + bot + ":" + saved.item]); } catch { /* best effort: the parked wake still fires */ }
    // Task-scoped sessions (docs/session-routing.md): the run's conversation id goes on the item's active session, if there is one.
    try { (await import("../src/session-route.ts")).noteHandoffRun(sql(), { role: bot, items: [saved.item, ...(facts.pr ? [facts.pr.repo.toLowerCase() + "#" + facts.pr.number] : [])], runtimeSessionId: sessionOf(), at: saved.at }); } catch { /* optional */ }
    log({ op: "handoff", item: saved.item, bot, ...(auto ? { auto } : {}) });
    if (auto) recordActivity(sql(), { kind: "handoff.auto_note", category: "internal", bot, itemKey: saved.item, source: "script", at: saved.at, text: bot + "'s handoff on " + saved.item + " came in blank; " + (auto === "placeholder" ? "stored \"no note given\" (nothing to reuse)" : "reused its last board message as the note") + ".", data: { handoff_id: saved.id, auto } });
    console.log(JSON.stringify({ ok: true, id: saved.id, item: saved.item, head_sha: saved.head_sha, at: saved.at, chars: saved.note.length, ...(auto ? { auto, note: saved.note } : {}), next: "ab brief " + itemArg(item) + " shows it" }));
  } else {
    const o = { bot, now: new Date(), timeZone: process.env.AGENT_BOARD_TIMEZONE || "America/New_York", full: true, isOpen: (d) => isOpen(d, b), isRead: () => true };
    const facts = gatherBrief(sql(), item, bot, b, card, { now: o.now, defaultRepo: "rows-backend", cardText: (d) => clipCardText(cardDetail(b, d, o).split("\n").slice(2).join("\n"), d.id, bot) });
    // QA starts from one read (src/qa-review-prep.ts). A test run never reads GitHub.
    const { isTestRun } = await import("../src/test-run.ts");
    if (bot === "QA" && facts.pr && !isTestRun()) {
      const { qaReviewPrep } = await import("../src/qa-review-prep.ts");
      facts.prep = await qaReviewPrep({ repo_full: facts.pr.repo_full ?? facts.pr.repo, number: facts.pr.number, title: facts.pr.title, branch: facts.pr.branch, base: facts.pr.base, head_sha: facts.pr.head_sha }, { lastHead: facts.since?.seen.head ?? null, handoffs: () => qaHandoffs(sql(), [facts.pr.repo.toLowerCase() + "#" + facts.pr.number]) }).catch((e) => ["REVIEW PREP unavailable: " + String(e?.message ?? e).split("\n")[0]]);
    }
    // USAGE: each named command's synopsis from the help header (src/short-output.ts helpSynopsis), so the subagent needs no ab help lookup.
    const { helpSynopsis } = await import("../src/short-output.ts");
    const head = helpHead();
    const text = renderBrief(facts, { full: args.includes("--full"), usage: (c) => helpSynopsis(head, c) });
    // Versioned (src/context-reads.ts versionedRead): the same brief again in this session is one line; --since <version> prints only what changed.
    const r = versionedRead(sql(), { key: botMemoKey(bot) + "|" + briefKey(item), what: "ab brief " + itemArg(item) + " --bot " + (/\s/.test(bot) ? JSON.stringify(bot) : bot), text,
      fresh: args.includes("--fresh"), since: flag(args, "--since") ?? null, session: sessionOf(), bot });
    // Work claim (src/work-claim.ts): another run of this bot already working this item at the same state is named first. Never breaks the brief.
    let claimed = null, held = null;
    try {
      const { noteBriefClaim, claimLine, stateVersion } = await import("../src/work-claim.ts");
      const { canonicalWorkItem } = await import("../src/session-item.ts");
      const { routingConfig } = await import("../src/session-route.ts");
      const workItem = item.kind === "pr" ? item.repo.toLowerCase() + "#" + item.number : canonicalWorkItem("decision:" + item.id, card);
      if (workItem) {
        claimed = noteBriefClaim(sql(), { role: bot, workItem, keys: [briefKey(item), ...(facts.pr ? [facts.pr.repo.toLowerCase() + "#" + facts.pr.number] : [])], holder: sessionOf(),
          run: process.env.CURSOR_REQUEST_ID?.trim() || null, parent: process.env.AB_PARENT_INVOCATION_ID?.trim() || null, state: stateVersion(seenOf(facts)), at: new Date().toISOString(), ttlMs: routingConfig().runTtlMs });
        held = claimLine(claimed, bot);
      }
    } catch { /* claims are advisory */ }
    // Telemetry identity for the subagent started from this brief (subagentEnvLine): outside the versioned text, so it never defeats the one-line repeat.
    const out = (held ? held + "\n" : "") + r.out + "\n" + subagentEnvLine(bot, process.env);
    cliObserve({ meta: { item: briefKey(item), kind: item.kind, read_mode: r.mode, version: r.version, ...(claimed ? { claim: claimed.outcome, claim_work_item: claimed.work_item, claim_held_by_at: claimed.held_by?.added_at ?? null } : {}) },
      metrics: { returned_bytes: Buffer.byteLength(out), full_bytes: Buffer.byteLength(text) } });
    console.log(out);
  }
} else if (cmd === "brief") {
  const brief = parseInput(args[0] && args[0].trim().startsWith("{") ? args[0] : fs.readFileSync(0, "utf8"));
  if (!brief || typeof brief !== "object" || Array.isArray(brief)) die(2, "brief: input must be a JSON object");
  const allowed = ["group", "title", "ticket", "summary", "svg", "pr_stand", "decisions", "gaps", "plan_link", "ticket_link"];
  for (const k of Object.keys(brief)) if (!allowed.includes(k)) die(2, "brief: unknown field " + k);
  if (isBlank(brief.group)) die(2, "brief: group is required");
  if (isBlank(brief.title)) die(2, "brief: title is required");
  if (isBlank(brief.summary)) die(2, "brief: summary is required (plain words, not a raw ticket dump)");
  if (brief.ticket) {
    if (typeof brief.ticket !== "object" || isBlank(brief.ticket.id) || isBlank(brief.ticket.summary)) die(2, "brief.ticket needs id and a one-line summary");
    if (/\n/.test(brief.ticket.summary) || brief.ticket.summary.trim().length > 160) die(2, "brief.ticket.summary must be one line, 160 characters or fewer");
  }
  if (brief.svg) {
    const e = svgError(brief.svg);
    if (e) die(2, "brief: " + e);
    brief.svg = sanitizeSvg(brief.svg);
  }
  for (const k of ["pr_stand", "plan_link", "ticket_link"]) if (k in brief && isBlank(brief[k])) die(2, "brief." + k + " must be a non-blank string when set");
  for (const k of ["decisions", "gaps"]) if (k in brief && (!Array.isArray(brief[k]) || brief[k].some((x) => isBlank(x)))) die(2, "brief." + k + " must be an array of non-blank strings");
  lock(); const f = load();
  f.b.briefs = { ...(f.b.briefs ?? {}), [brief.group]: brief };
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "brief", group: brief.group });
  console.log(JSON.stringify({ ok: true, live, group: brief.group }));
  } else if (cmd === "carry-cards") {
  // ab carry-cards --pr N --sha <stamped sha> [--dry-run]: open engineer-prc-N-<comment> cards hidden only because the stamp moved
  // get carried_sha = the stamp, so they stay on Eric's Home (src/carry-cards.ts, cardStale in ui/src/triage.ts).
  const { carryCards } = await import("../src/carry-cards.ts");
  const pr = String(flag(args, "--pr") ?? "").replace(/^#/, "");
  const sha = String(flag(args, "--sha") ?? "");
  const dry = args.includes("--dry-run");
  const rest = args.filter((a) => a !== "--dry-run");
  if (!/^\d+$/.test(pr) || !/^[0-9a-f]{7,40}$/i.test(sha) || rest.length) die(2, "usage: ab carry-cards --pr N --sha <stamped sha> [--dry-run]");
  if (dry) {
    const b = load(true).b;
    const r = carryCards(b, Number(pr), sha.toLowerCase(), (d) => { const t = ericsTurn(d, b); return t.open || (!t.open && (t.held || String(t.why ?? "").startsWith("stale:"))); }, true);
    console.log(JSON.stringify({ ok: true, dry_run: true, pr: Number(pr), sha, ...r }));
  } else {
    lock(); const f = load();
    const r = carryCards(f.b, Number(pr), sha.toLowerCase(), (d) => { const t = ericsTurn(d, f.b); return t.open || (!t.open && (t.held || String(t.why ?? "").startsWith("stale:"))); });
    if (!r.carried.length) { console.log(JSON.stringify({ ok: true, pr: Number(pr), sha, ...r, written: false })); }
    else {
      const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
      log({ op: "carry-cards", pr: Number(pr), sha, carried: r.carried.map((c) => c.id) });
      console.log(JSON.stringify({ ok: true, live, pr: Number(pr), sha, ...r, written: true }));
    }
  }
} else if (cmd === "stamp" || cmd === "heads") {
  const [group, sha] = args;
  if (isBlank(group) || isBlank(sha)) die(2, "usage: ab " + cmd + " <group> <sha>");
  lock(); const f = load();
  const key = cmd === "stamp" ? "stamps" : "heads";
  f.b[key] = { ...(f.b[key] ?? {}), [group]: sha };
  const superseded = [];
  for (const prev of f.b.decisions ?? []) {
    if (!prev.answer && !prev.superseded_by && (isPushCard(prev) || isUndoPassCard(prev)) && prev.group === group && prev.sha && !sameSha(prev.sha, sha)) {
      prev.superseded_by = "sha-changed";
      prev.stale_reason = (cmd === "stamp" ? "Stamped SHA moved to " : "PR head is now ") + String(sha).slice(0, 9);
      superseded.push(prev.id);
    }
  }
  // ab stamp (and so ab push-card): open cards the new stamp passed only by merge-only commits keep showing (src/merge-only-cards.ts carryMergeOnly).
  let mo = { carried: [], duplicates: [] };
  if (cmd === "stamp") { try { mo = carryMergeOnly(f.b, sql()); } catch { /* git unreadable: nothing carried */ } }
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: cmd, group, sha });
  if (mo.carried.length || mo.duplicates.length) log({ op: "merge-only-carry", by: "script", source: "stamp", carried: mo.carried.map((c) => c.id), carried_to: mo.carried.map((c) => c.id + "@" + String(c.to).slice(0, 9)), duplicates: mo.duplicates });
  console.log(JSON.stringify({ ok: true, live, group, sha, store: key, ...(superseded.length ? { superseded } : {}), ...(mo.carried.length ? { merge_only_carried: mo.carried.map((c) => c.id) } : {}) }));
} else if (cmd === "drop-bulk-options") {
  // ab drop-bulk-options: one-off cleanup for the t103u rule. Removes bulk-accept options from every card (unless it is
  // the answer already given) and strips "(pick)" from option labels on cards and thread questions. Idempotent.
  lock(); const f = load();
  let removed = 0, relabeled = 0;
  const unpick = (o) => { const l = String(o.label).replace(/\s*\(pick\)\s*/gi, " ").trim(); if (l !== o.label) { o.label = l; relabeled++; } };
  for (const d of f.b.decisions) {
    const keep = new Set([].concat(d.answer?.answer ?? []));
    const before = d.options.length;
    d.options = d.options.filter((o) => keep.has(o.id) || !BULK_RE.test(String(o.label).replace(/\(pick\)/gi, "")));
    removed += before - d.options.length;
    d.options.forEach(unpick);
  }
  for (const det of Object.values(f.b.details ?? {})) for (const t of det?.thread ?? []) t.question?.options.forEach(unpick);
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "drop-bulk-options", removed, relabeled });
  console.log(JSON.stringify({ ok: true, live, removed, relabeled }));
} else if (cmd === "plan") {
  // ab plan <key> <file.md> [--context file.json] [--no-questions]: attaches the plan file's full Markdown to the item, and (unless
  // --no-questions) its open questions (planQuestions: "Questions for the owner", else section 6) as quick answers. A bare ABC-123 key means ticket:ABC-123;
  // any other bare key means decision:<id>; page:tickets shows the text above My tickets.
  const noQ = args.includes("--no-questions"); const rest = args.filter((a) => a !== "--no-questions");
  const ctxFile = flag(rest, "--context");
  const key = detailKeyOf(rest[0]);
  if (!key || !rest[1]) die(2, "plan: usage: ab plan <key> <file.md> [--context file.json] [--no-questions]");
  if (!fs.existsSync(rest[1])) die(2, "plan: file not found: " + rest[1]);
  const text = fs.readFileSync(rest[1], "utf8");
  if (!text.trim()) die(2, "plan: file is empty: " + rest[1]);
  const questions = noQ ? [] : planQuestions(text);
  // Each question needs its context paragraph: a "- Context: ..." line under it in the plan, or --context <file.json>
  // mapping question ids to paragraphs ({"Q1": "..."}).
  let ctxMap = {};
  if (ctxFile !== undefined) { try { ctxMap = JSON.parse(fs.readFileSync(ctxFile, "utf8")); } catch { die(2, "plan: --context must be a JSON file of {\"Q1\": \"paragraph\"}"); } }
  for (const q of questions) {
    if (nonBlank(ctxMap[q.id])) q.context = ctxMap[q.id].trim();
    const e = contextParaError(q.context);
    if (e) die(2, `plan: ${q.id} ${e} (add a "- Context: ..." line under it, or pass --context file.json)`);
  }
  lock(); const f = load(); const all = f.b.details && typeof f.b.details === "object" ? f.b.details : {};
  // Keep answers the owner already gave (ab already-answered) when the same question comes back in a rebuilt plan.
  for (const q of questions) {
    const was = (all[key]?.questions ?? []).find((o) => o.id === q.id && o.question.trim() === q.question.trim());
    if (was?.answered) q.answered = was.answered;
    if (was?.superseded_by) q.superseded_by = was.superseded_by;
  }
  all[key] = { ...(all[key] ?? {}), plan: text, plan_file: path.basename(rest[1]), questions, updated_at: new Date().toISOString() };
  f.b.details = all;
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "plan", key, file: path.basename(rest[1]), questions: questions.length });
  console.log(JSON.stringify({ ok: true, live, key, chars: text.length, questions: questions.map((q) => q.id) }));
} else if (cmd === "open" || cmd === "check") {
  const chatArg = flag(args, "--chat");
  const f = load(true);
  if (f.error) { console.log(JSON.stringify({ ok: false, open_on_board: null, served_open: null, counts: null, priority_open: null, open_priority: null, assistant_open: null, problems: [f.error] }, null, 2)); process.exit(1); }
  // Glance list sizes in the file; a missing list (older files have no others) counts 0.
  const counts = Object.fromEntries(["waiting", "tickets", "others"].map((k) => [k, Array.isArray(f.b.glance?.[k]) ? f.b.glance[k].length : 0]));
  const fileB = f.b; const srv = await served();
  const isHomeOpen = (d) => isOpen(d, fileB) && d.section !== "assistant";
  const fileOpen = fileB.decisions.filter(isHomeOpen).map((d) => d.id);
  const assistantOpen = fileB.decisions.filter((d) => isOpen(d, fileB) && d.section === "assistant").map((d) => d.id);
  // Over open Home decisions only; a missing priority counts as medium. Dr. Assistant ids are in assistant_open.
  const openPriority = fileB.decisions.filter(isHomeOpen).map((d) => ({ id: d.id, priority: priorityOf(d) }));
  const priorityOpen = Object.fromEntries(PRIORITIES.map((p) => [p, openPriority.filter((x) => x.priority === p).length]));
  const srvOpen = srv ? srv.decisions.filter(isHomeOpen).map((d) => d.id) : null;
  const problems = [];
  if (!process.env.AB_NO_SERVER) {
    if (!srv) problems.push("live board not reachable at " + URL_ + " (dev server down?)");
    else if (srv.updated_at !== fileB.updated_at) problems.push("served board is stale: file " + fileB.updated_at + " vs served " + srv.updated_at);
  }
  // Review rows on his turn that no card on Home shows (the post-write check, src/review-rows.ts hiddenPendingRows), and unanswered cards
  // Home hides only because their SHA moved (any kind, not just push): both are named here so nothing is hidden with no signal.
  for (const g of hiddenPendingRows(fileB)) problems.push("review row " + g.repo + "#" + g.pr + " " + g.row + " is " + rowVisibilityLabel({ state: "hidden", card: g.card, why: g.why }));
  const staleHidden = fileB.decisions.filter((d) => !d.answer && !d.superseded_by).map((d) => ({ id: d.id, t: ericsTurn(d, fileB) })).filter((x) => !x.t.open && x.t.why.startsWith("stale:")).map((x) => ({ id: x.id, why: x.t.why }));
  let missing = [], boardOnly = [];
  if (chatArg !== undefined) {
    const chat = chatArg.split(",").map((s) => s.trim()).filter(Boolean);
    missing = chat.filter((id) => !fileOpen.includes(id));
    boardOnly = fileOpen.filter((id) => !chat.includes(id));
    const answered = new Set(fileB.decisions.filter((d) => d.answer).map((d) => d.id));
    for (const id of missing) problems.push(answered.has(id) ? "chat card " + id + " is answered on the board: clear the chat card" : "chat card " + id + " is NOT on the board: run ab raise for it");
    for (const id of boardOnly) problems.push("board decision " + id + " has no open chat card: card it from `ab raise` output, or ab clear it");
  }
  // Compact by default: one line, and served_open only when it differs from open_on_board. --full is the complete pretty view.
  const out = { ok: problems.length === 0, open_on_board: fileOpen, served_open: srvOpen, counts, priority_open: priorityOpen, open_priority: openPriority, assistant_open: assistantOpen, ...(staleHidden.length ? { stale_hidden: staleHidden } : {}), problems };
  if (args.includes("--full")) console.log(JSON.stringify(out, null, 2));
  else {
    const same = srvOpen && srvOpen.length === fileOpen.length && srvOpen.every((id, i) => id === fileOpen[i]);
    const { served_open, ...rest } = out;
    console.log(JSON.stringify({ ...rest, ...(same ? { served_open_same: true } : { served_open }) }));
  }
  if (cmd === "check" && problems.length) process.exit(1);
} else if (cmd === "context") {
  const readSha = readArgsHash(args), fresh = args.includes("--fresh"), session = sessionOf();
  if (fresh) args.splice(args.indexOf("--fresh"), 1);
  const bot = flag(args, "--bot") ?? process.env.AGENT_BOT;
  const intFlag = (name) => { const v = flag(args, name); if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 1) die(2, "context: " + name + " must be a positive integer"); return n; };
  const last = intFlag("--last"), clipN = intFlag("--clip"), asksN = intFlag("--asks"), page = intFlag("--page") ?? 1;
  const full = args.includes("--full"), noMark = args.includes("--no-mark"), cardId = flag(args, "--card"), since = flag(args, "--since"), reason = flag(args, "--reason");
  if (!BOARD_BOTS.has(bot)) die(2, "context: usage: ab context --bot <Planner|QA|Engineer|dr eggbot|Grok Bot> [--card <id> | --full --reason \"why\"] [--since <rev>] [--page N] [--last N] [--clip N] [--asks N] [--no-mark]");
  // The whole-board read is not a way to look up a past decision: that is ab decisions. It stays for a stated reason, paged.
  if (full && !nonBlank(reason)) die(2, "context: --full needs --reason \"why\". To check what Eric already decided, run ab decisions --pr N --ticket ROWS-N --terms \"...\"; for one card, ab context --bot " + bot + " --card <id>.");
  const b = load().b;
  const reads = new Map(sql().prepare("SELECT item_key, read_at FROM ui_item_read").all().map((r) => [r.item_key, r.read_at]));
  const o = { bot, now: new Date(), timeZone: process.env.AGENT_BOARD_TIMEZONE || "America/New_York", full, last, clip: clipN, asks: asksN, isOpen: (d) => isOpen(d, b), isRead: (a) => (reads.get(a.item_key) ?? "") >= a.at };
  let r;
  if (cardId !== undefined) {
    let d = (b.decisions ?? []).find((x) => x.id === cardId), board = b;
    if (!d) {
      const row = sql().prepare("SELECT json, details_json FROM archive_cards WHERE card_id = ?").get(cardId);
      if (!row) die(2, "context: no card " + cardId + " on the board or in the archive (ab decisions finds cards by PR, ticket and words)");
      d = JSON.parse(row.json);
      const asks = sql().prepare("SELECT json FROM archive_asks WHERE item_key = ?").all("decision:" + cardId).map((x) => JSON.parse(x.json));
      board = { ...b, details: { ...b.details, ["decision:" + cardId]: row.details_json ? JSON.parse(row.details_json) : undefined }, asks: [...(b.asks ?? []), ...asks] };
    }
    r = { text: cardDetail(board, d, o), read_keys: ["decision:" + cardId] };
  } else r = buildContext(b, o);
  const rev = contextRev(r.text);
  const mode = cardId !== undefined ? "card" : full ? "full" : "clipped";
  // The same read again with the same rev gets the unchanged line too (src/context-reads.ts); --fresh prints it again.
  // Keyed by the calling bot in a bot run (any turn: "unchanged since rev N" when its view has not moved since its last call); none outside one.
  const memo = session ? botMemoKey(bot) : null;
  const prior = fresh ? null : priorRead(sql(), memo, readSha);
  if ((since !== undefined && since === rev && page === 1) || (prior === rev && since === undefined)) {
    const auto = !(since !== undefined && since === rev);
    console.log("ab context: unchanged since rev " + rev + ". Nothing new for " + bot + "." + (auto ? " Same view as your last ab context read; pass --fresh to print it again." : " Drop --since to print the view again."));
    cliObserve({ meta: { mode, unchanged: true, auto_unchanged: auto, requested_rev: since ?? null, returned_rev: rev, page, reason: full ? reason : null, mark: false }, metrics: { returned_bytes: 0, full_bytes: Buffer.byteLength(r.text) } });
    process.exit(0);
  }
  const pages = paginate(r.text, PAGE_BYTES - 400);
  if (page > pages.length) die(2, "context: --page " + page + " is past the last page (" + pages.length + ")");
  const shownText = pages[page - 1];
  const again = ["ab context --bot " + JSON.stringify(bot).slice(1, -1), ...(cardId !== undefined ? ["--card", cardId] : []), ...(full ? ["--full", "--reason", JSON.stringify(reason)] : [])].join(" ");
  const foot = pages.length > 1 ? (page < pages.length ? "\n(page " + page + " of " + pages.length + "; next: " + again + " --page " + (page + 1) + ")" : "\n(page " + page + " of " + pages.length + ", the last)") : "";
  console.log(shownText + foot + "\nrev " + rev + " (ab context ... --since " + rev + " prints only \"unchanged\" if nothing changed)");
  rememberRead(sql(), memo, readSha, rev, undefined, { bot, session });
  { const sec = sectionBytes(shownText); cliObserve({ meta: { mode, page, pages: pages.length, reason: full ? reason : null, unchanged: false, requested_rev: since ?? null, returned_rev: rev, identical_in_invocation: prior === rev, section_names: sec.names, section_bytes: sec.bytes, last: last ?? null, clip: clipN ?? null, asks: asksN ?? null, mark: !noMark }, metrics: { returned_bytes: Buffer.byteLength(shownText), full_bytes: Buffer.byteLength(r.text), records_read_keys: r.read_keys.length, records_open_cards: (b.decisions ?? []).filter((d) => isOpen(d, b)).length, ...cardBlockBytes(shownText) } }); }
  // Only what this page showed counts as read: a message on a later page stays NEW.
  if (!noMark) for (const k of r.read_keys) if (pages.length === 1 || shownText.includes(k.startsWith("decision:") ? "• " + k.slice(9) + " " : " " + k)) markRead(k);
  } else if (cmd === "plans") {
  // ab plans: plan files -> status/base -> PRs -> open cards (src/plans-report.ts). Read-only.
  const { buildPlansReport, plansTable, fetchPrs } = await import("../src/plans-report.ts");
  const plansDir = flag(args, "--plans-dir") ?? process.env.AB_PLANS_DIR ?? "/workspace/plans";
  const repo = flag(args, "--repo") ?? "ROWSHR/rows-backend";
  const author = flag(args, "--author") ?? "aribennett1";
  const prsJson = flag(args, "--prs-json") ?? process.env.AB_PLANS_PRS_JSON;
  const table = args.includes("--table");
  const left = args.filter((a) => a !== "--table");
  if (left.length) die(2, "plans: unknown argument " + JSON.stringify(left[0]) + ". usage: ab plans [--plans-dir <dir>] [--repo R] [--author A] [--prs-json <file>] [--table]");
  let prs;
  try { prs = prsJson ? JSON.parse(fs.readFileSync(prsJson, "utf8")) : await fetchPrs(repo, author); } catch (e) { die(5, "plans: cannot read PRs: " + (e && e.message ? e.message : e)); }
  if (!Array.isArray(prs)) die(2, "plans: PR list must be a JSON array");
  const b = load(true).b ?? {};
  const openCards = (b.decisions ?? []).filter((d) => { const t = ericsTurn(d, b); return t.open || (!t.open && (t.held || String(t.why ?? "").startsWith("stale:"))); }).map((d) => ({ id: d.id, group: d.group, card_ref: d.card_ref }));
  const report = buildPlansReport({ plansDir, prs, openCards });
  console.log(table ? plansTable(report) : JSON.stringify(report));
} else if (cmd === "decisions") {
  const many = (name) => args.flatMap((a, i) => (a === name && args[i + 1] !== undefined ? [args[i + 1]] : []));
  const intFlag = (name, min) => { const v = flag(args, name); if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < min) die(2, "decisions: " + name + " must be a whole number, " + min + " or more"); return n; };
  const prs = many("--pr").flatMap((v) => v.split(",")).map((v) => v.trim().replace(/^#/, "")).filter(Boolean);
  const tickets = many("--ticket").flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  const terms = many("--terms").flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  for (const p of prs) if (!/^\d+$/.test(p)) die(2, "decisions: --pr must be a PR number, got " + JSON.stringify(p));
  for (const t of tickets) if (!/^ROWS-\d+$/i.test(t)) die(2, "decisions: --ticket must look like ROWS-1234, got " + JSON.stringify(t));
  if (!prs.length && !tickets.length && !terms.length) die(2, "decisions: usage: ab decisions [--pr N] [--ticket ROWS-N] [--terms \"word one,word two\"] [--days N] [--limit N] [--more K] (at least one of --pr, --ticket, --terms)");
  const b = load().b;
  const live = (b.decisions ?? []).map((card) => ({ card, details: b.details?.["decision:" + card.id] }));
  const liveIds = new Set(live.map((x) => x.card.id));
  const archived = sql().prepare("SELECT card_id, json, details_json FROM archive_cards").all().filter((row) => !liveIds.has(row.card_id)).map((row) => ({ card: JSON.parse(row.json), details: row.details_json ? JSON.parse(row.details_json) : undefined, archived: true }));
  const asks = [...(b.asks ?? []), ...sql().prepare("SELECT json FROM archive_asks").all().map((row) => JSON.parse(row.json))];
  const r = searchDecisions([...live, ...archived], asks, { prs, tickets, terms, days: intFlag("--days", 1), limit: intFlag("--limit", 1), offset: intFlag("--more", 0), now: new Date(), timeZone: process.env.AGENT_BOARD_TIMEZONE || "America/New_York" }, (d) => isOpen(d, b));
  console.log(r.text);
  cliObserve({ meta: { mode: "decisions", prs: prs.length, tickets: tickets.length, terms: terms.length }, metrics: { returned_bytes: Buffer.byteLength(r.text), hits_total: r.total, hits_shown: r.hits.length } });
} else if (cmd === "prune") {
  const dryRun = args.includes("--dry-run");
  const num = (name) => { const v = flag(args, name); if (v === undefined) return undefined; const n = Number(v); if (!Number.isFinite(n) || n < 0) die(2, "prune: " + name + " must be a number of days, 0 or more"); return n; };
  const o = { cardDays: num("--card-days"), askDays: num("--ask-days"), logDays: num("--log-days"), notificationDays: num("--notification-days") };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  lock(); const f = load();
  const now = new Date();
  const plan = planPrune(sql(), f.b, { now, ...o, isOpen: (d) => isOpen(d, f.b) });
  const moved = countsOf(plan);
  if (dryRun || Object.values(moved).every((n) => n === 0)) { console.log(JSON.stringify({ ok: true, dry_run: dryRun, moved })); process.exit(0); }
  const next = boardAfter(f.b, plan);
  let updated;
  applyPrune(sql(), plan, now, () => { updated = save(f, next); });
  const live = await waitServed((x) => x.updated_at === updated);
  log({ op: "prune", ...moved });
  console.log(JSON.stringify({ ok: true, dry_run: false, live, moved, updated_at: updated }));
} else if (cmd === "lint") {
  const lb = load().b;
  const failing = lb.decisions.filter((d) => isOpen(d, lb)).map((d) => ({ id: d.id, problems: storedProblems(d) })).filter((x) => x.problems.length);
  const answeredQ = new Set((lb.asks ?? []).flatMap((a) => (a.reply_to ? [a.reply_to] : [])));
  for (const [k, det] of Object.entries(lb.details ?? {})) {
    const missing = [
      ...(det?.thread ?? []).filter((t) => t.question && !t.question.superseded_by && !answeredQ.has(t.question.id) && contextParaError(t.question.context)).map((t) => `question "${t.question.text}" has no short context paragraph (ab reply --question ... --context "...")`),
      ...(det?.thread ?? []).filter((t) => t.question && !t.question.superseded_by && !answeredQ.has(t.question.id)).flatMap((t) => { const e = postApprovalError({ ...t.question, group: k }); return e ? [e] : []; }),
      ...(det?.questions ?? []).filter((q) => !q.answered && !q.superseded_by && contextParaError(q.context)).map((q) => `plan question ${q.id} has no short context paragraph (ab plan ... --context file.json)`),
    ];
    if (missing.length) failing.push({ id: k, problems: missing });
  }
  for (const [k, det] of Object.entries(lb.details ?? {})) {
    const problems = (det?.thread ?? []).flatMap((t) => (t.question && !t.question.superseded_by ? bulkProblems(t.question.options) : []));
    if (problems.length) failing.push({ id: k, problems });
  }
  // Standing rule: board text that mentions another ticket shows a short summary of it. The board adds the summary
  // from board.ticket_summaries next to the first mention; a key with no summary is a problem.
  const known = lb.ticket_summaries ?? {};
  const unsummarized = [...new Set(JSON.stringify({ ...lb, ticket_summaries: undefined }).match(/\b[A-Z][A-Z0-9]+-\d{2,6}\b/g) ?? [])].filter((k) => /^PROJ-/.test(k) && !known[k]).sort();
  if (unsummarized.length) failing.push({ id: "ticket_summaries", problems: unsummarized.map((k) => `${k} is mentioned but has no summary: node bin/ab.mjs ticket-summaries '{"${k}":"short summary"}'`) });
  for (const [k, det] of Object.entries(lb.details ?? {})) {
    const problems = [
      rawTicketError(det?.summary, "summary"),
      rawTicketError(det?.plain, "plain"),
      ...(det?.thread ?? []).flatMap((t, idx) => [
        rawTicketError(t?.text, `thread[${idx}].text`),
        rawTicketError(t?.question?.text, `thread[${idx}].question.text`),
        rawTicketError(t?.question?.context, `thread[${idx}].question.context`),
      ]),
    ].filter(Boolean);
    if (problems.length) failing.push({ id: k, problems });
  }
  for (const [k, br] of Object.entries(lb.briefs ?? {})) {
    const problems = [rawTicketError(br?.summary, "brief.summary"), rawTicketError(br?.ticket?.summary, "brief.ticket.summary")].filter(Boolean);
    if (problems.length) failing.push({ id: "brief:" + k, problems });
  }
  for (const [k, sum] of Object.entries(lb.ticket_summaries ?? {})) {
    const e = rawTicketError(sum, "ticket_summaries." + k);
    if (e) failing.push({ id: "ticket_summaries", problems: [e] });
  }
  console.log(JSON.stringify({ ok: failing.length === 0, failing }, null, 2));
  if (failing.length) process.exit(1);
} else if (cmd === "ticket-summaries") {
  // ab ticket-summaries '{"PROJ-4411":"Return accrual hours totals per bank"}' | - : merges short summaries (one line,
  // at most 120 chars) the board shows next to the first mention of each ticket key in any text.
  const raw = args[0] === undefined || args[0] === "-" ? fs.readFileSync(0, "utf8") : args[0];
  let m; try { m = JSON.parse(raw); } catch { die(2, "ticket-summaries: input must be a JSON object"); }
  if (!m || typeof m !== "object" || Array.isArray(m)) die(2, "ticket-summaries: input must be a JSON object");
  for (const [k, v] of Object.entries(m)) if (!/^[A-Z][A-Z0-9]+-\d+$/.test(k) || !nonBlank(v) || v.length > 120 || /\n/.test(v)) die(2, "ticket-summaries: bad entry " + k);
  lock(); const f = load();
  f.b.ticket_summaries = { ...(f.b.ticket_summaries ?? {}), ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.trim()])) };
  const u = save(f, f.b); const live = await waitServed((b) => b.updated_at === u);
  log({ op: "ticket-summaries", keys: Object.keys(m) });
  console.log(JSON.stringify({ ok: true, live, count: Object.keys(f.b.ticket_summaries).length }));
} else if (cmd === "backfill-stamps") {
  const dry = args[0] === "--dry-run";
  if (args.length > (dry ? 1 : 0)) die(2, "usage: ab backfill-stamps [--dry-run]");
  lock(); const f = load();
  // Log lines per id, in file order; unparseable lines and lines without an id or a valid time are skipped.
  const hist = new Map();
  for (const l of logLines()) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (!o || typeof o.id !== "string" || typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) continue;
    if (!hist.has(o.id)) hist.set(o.id, []);
    hist.get(o.id).push(o);
  }
  const stamped = [], blank = [], noHistory = [];
  for (const d of f.b.decisions) {
    const lines = hist.get(d.id) || [];
    if (!lines.length) noHistory.push(d.id);
    // A raise is logged ~300ms after its board write, so the first raise is the creation; later raises and answers are updates.
    const ops = lines.filter((o) => o.op === "raise" || o.op === "answer");
    const first = ops.findIndex((o) => o.op === "raise");
    const later = first >= 0 ? ops.slice(first + 1) : ops;
    let changed = false;
    if (!(typeof d.created_at === "string" && d.created_at.trim()) && first >= 0) { d.created_at = ops[first].at; changed = true; }
    if (!d.updated_at) {
      const u = later.length ? later[later.length - 1].at : first >= 0 && d.created_at ? d.created_at : undefined;
      if (u) { d.updated_at = u; changed = true; }
    }
    if (changed) stamped.push(d.id);
    if (!d.created_at && !d.updated_at) blank.push(d.id);
  }
  const wrote = !dry && stamped.length > 0;
  if (wrote) { save(f, f.b); log({ op: "backfill-stamps", count: stamped.length }); }
  const total = f.b.decisions.length, unchanged = total - stamped.length;
  console.log(JSON.stringify({ ok: true, dry_run: dry, wrote, stamped, blank, no_history: noHistory, unchanged,
    counts: { stamped: stamped.length, blank: blank.length, no_history: noHistory.length, unchanged, total } }, null, 2));
} else if (cmd === "backfill-titles") {
  const map = parseInput(fs.readFileSync(0, "utf8"));
  if (!map || typeof map !== "object" || Array.isArray(map)) die(2, "backfill-titles reads {\"<decision id>\":\"<title>\"} on stdin");
  const bad = Object.entries(map).map(([id, t]) => { const e = titleError(t); return e && id + ": " + e; }).filter(Boolean);
  if (bad.length) die(2, bad.join("\nab: "));
  lock(); const f = load();
  const set = [], unknown = [], skippedAnswered = [], skippedHasTitle = [];
  const hasTitle = (d) => typeof d.title === "string" && !!d.title.trim();
  for (const [id, t] of Object.entries(map)) {
    const k = f.b.decisions.findIndex((x) => x.id === id), d = f.b.decisions[k];
    if (!d) unknown.push(id);
    else if (d.answer) skippedAnswered.push(id);
    else if (hasTitle(d)) skippedHasTitle.push(id);
    else { const { id: _i, title: _t, ...rest } = d; f.b.decisions[k] = { id, title: t.trim(), ...rest }; set.push(id); }
  }
  // Card stamps stay as they were; save() moves only the board's own updated_at.
  const wrote = set.length > 0;
  if (wrote) { save(f, f.b); log({ op: "backfill-titles", count: set.length }); }
  const stillMissing = f.b.decisions.filter((d) => isOpen(d, f.b) && !hasTitle(d)).map((d) => d.id);
  console.log(JSON.stringify({ ok: true, wrote, set, unknown, skipped_answered: skippedAnswered, skipped_has_title: skippedHasTitle, still_missing: stillMissing }, null, 2));
} else if (cmd === "project-refresh") {
  if (args.length > 1) die(2, "project-refresh: usage: ab project-refresh '<json>' | ab project-refresh [-] < project.json");
  const raw = args[0] === undefined || args[0] === "-" ? fs.readFileSync(0, "utf8") : args[0];
  let input; try { input = JSON.parse(raw); } catch (e) { die(2, "project-refresh: input is not valid JSON (" + e.message + ")"); }
  let updated = new Date().toISOString();
  if (input && typeof input === "object" && "updated_at" in input) {
    const u = input.updated_at;
    if (typeof u !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(u) || Number.isNaN(Date.parse(u))) die(2, "project-refresh: updated_at must be an ISO 8601 time with a zone, like 2026-11-23T18:35:00Z");
    updated = new Date(u).toISOString();
  }
  lock(DB_PATH + ".project.lock");
  const f = loadProject();
  const r = projectData(input, f.p);
  if (r.error) die(2, "project-refresh: " + r.error);
  const p = { title: r.title, updated_at: updated, parent: r.parent, milestones: r.milestones };
  docPut("project", JSON.stringify(p));
  unlock();
  const totals = Object.fromEntries(COUNTS.map((k) => [k, r.milestones.reduce((n, m) => n + m[k], 0)]));
  log({ op: "project-refresh", milestones: r.milestones.length });
  console.log(JSON.stringify({ ok: true, milestones: r.milestones.length, totals, updated_at: updated }));
} else if (cmd === "schema") {
  // ab schema [undo-pass|decision|review|slack] [--json] [--full]: THE card schema, generated from the validator's constants and the builders (src/card-builders.ts).
  const kind = args.find((a) => !a.startsWith("--"));
  if (kind && !BUILD_KINDS.includes(kind)) die(2, "usage: ab schema [" + BUILD_KINDS.join("|") + "] [--json] [--full]", "usage_schema");
  const sc = cardSchema(kind);
  if (args.includes("--json")) console.log(JSON.stringify(sc, null, 2)); // machine output: always whole
  else {
    const out = [...cardContract(), "", "Card schema (generated from the raise validator). Build cards with: ab build <kind> --bot <name> [--pr N] [--ticket ROWS-N] [--topic words] [--worktree path | --sha S] [--raise] < prose.json", "", "Limits:"];
    for (const [k, v] of Object.entries(sc.limits)) out.push("- " + k + ": " + v);
    out.push("", "Required: " + sc.required.join(", "));
    out.push("", "Exit codes:"); for (const [k, v] of Object.entries(sc.exit_codes)) out.push("- " + k + ": " + v);
    // Short by default (src/short-output.ts): refusal codes without their fixes (a refusal prints its own fix), and examples only for one kind; --full prints all.
    const full = args.includes(FULL_FLAG);
    if (full) { out.push("", "Refusals (code [class, field, retry]: fix):"); for (const [k, v] of Object.entries(sc.refusals)) out.push("- " + k + " [" + v.class + ", " + v.field + ", " + v.retry + "]: " + v.hint); }
    else out.push("", "Refusal codes (each refusal prints its own fix; ab schema --full lists them all): " + Object.keys(sc.refusals).join(", "));
    for (const [k, v] of Object.entries(sc.kinds)) out.push("", "## " + k, "you write: " + v.prose.join(", "), "filled for you: " + v.filled.join(", "), ...(full || kind ? ["example prose: " + JSON.stringify(v.example.prose), "example records: " + JSON.stringify(v.example.records)] : []));
    if (!full && !kind) out.push("", "(Short form. ab schema <kind> adds that kind's working example; ab schema --full prints everything.)");
    printOnce("ab schema" + (kind ? " " + kind : "") + (full ? " --full" : ""), out.join("\n"));
  }
} else if (cmd === "build") {
  // ab build <kind> --bot <name> ... < prose.json: fills every mechanical field, preflights with the raise lint, prints the card (exit 0) or
  // structured errors (exit 2, nothing written, nobody woken). --raise posts the built card through ab raise.
  const kind = args[0];
  const take = (n) => flag(args, n);
  const bot = take("--bot") ?? callerBot(), prS = take("--pr"), repo = take("--repo"), ticket = take("--ticket"), topic = take("--topic"), shaFlag = take("--sha"), worktree = take("--worktree"), priority = take("--priority"), idFlag = take("--id"), flagged = take("--flagged");
  const doRaise = args.includes("--raise");
  // ab build --check: the same build and lint, nothing written, and a refusal records no strike or refused payload and wakes nobody (die's CHECK_ONLY path).
  // With --raise too it only checks: the nested raise runs with --check.
  if (CHECK_ONLY) args.splice(args.indexOf("--check"), 1);
  // A refused build goes through die like a raise: one quiet correction per card, then its own lint errors again; only an identical refused payload is terminal.
  strikeItem = idFlag ?? ["build", kind, prS ?? ticket ?? topic ?? ""].join("-");
  const bail = (errors) => { refusalErrors = errors; die(2, errors.map((e) => "[" + e.code + "] " + e.field + ": " + e.message).join("\nab: "), errors[0].code); };
  if (kind === "push") bail([raiseError("push_card_retired", "build push: " + PUSH_CARD_RETIRED)]);
  if (!BUILD_KINDS.includes(kind)) bail([raiseError("usage_build", "usage: ab build <" + BUILD_KINDS.join("|") + "> --bot <name> [--pr N] [--repo R] [--ticket ROWS-N] [--topic words] [--worktree path | --sha S] [--priority p] [--id id] [--raise] < prose.json")]);
  if (!BOARD_BOTS.has(bot)) bail([raiseError("no_bot", "build: --bot must be " + [...BOARD_BOTS].join(", "))]);
  if (prS !== undefined && !/^#?\d+$/.test(prS)) bail([raiseError("missing_group", "build: --pr must be a PR number")]);
  if (ticket !== undefined && !/^ROWS-\d+$/i.test(ticket)) bail([raiseError("missing_group", "build: --ticket must be a ticket key like ROWS-1234")]);
  let sha = shaFlag;
  if (worktree !== undefined) {
    try { sha = String(execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" })).trim(); }
    catch { bail([raiseError("bad_triage", "build: cannot read HEAD in --worktree " + worktree)]); }
  }
  // undo-pass: the flagged hunks come from revert-check itself (run in --worktree, or its --json output in --flagged), never typed by the bot.
  let hunks;
  if (kind === "undo-pass" && sha) {
    let report;
    try {
      if (flagged !== undefined) report = JSON.parse(fs.readFileSync(flagged, "utf8"));
      else if (worktree !== undefined) {
        const rc = spawnSync(process.env.REVERT_CHECK || "/workspace/eric-skills/hooks/bin/revert-check", ["--json", "--repo", worktree, sha], { cwd: worktree, encoding: "utf8", timeout: 300000 });
        report = JSON.parse(rc.stdout);
      }
    } catch (e) { bail([raiseError("bad_triage", "build: cannot read the revert-check report (" + String(e?.message ?? e).slice(0, 200) + "); pass --flagged <revert-check --json output>")]); }
    if (report) { const got = undoHunksOf(report, sha); if ("error" in got) bail([raiseError("bad_triage", "build: " + got.error)]); hunks = got.hunks; }
  }
  let prose;
  try { prose = JSON.parse(fs.readFileSync(0, "utf8")); } catch (e) { bail([raiseError("not_json", "build: prose on stdin is not valid JSON (" + e.message + ")")]); }
  if (!prose || typeof prose !== "object" || Array.isArray(prose)) bail([raiseError("not_object", "build: prose must be a JSON object")]);
  // The same prose a refused build already answered is refused before the builder runs (identical_resubmit), so a stuck bot cannot loop on it.
  refuseIdenticalResubmit("build", bot, { kind, prose, pr: prS ?? null, ticket: ticket ?? null, topic: topic ?? null, id: idFlag ?? null, raise: doRaise });
  const built = buildCard(kind, prose, { bot, pr: prS ? Number(prS.replace("#", "")) : undefined, repo, ticket, topic, sha, priority, id: idFlag, hunks });
  if (typeof built.card?.id === "string" && built.card.id) builtCardId = built.card.id;   // refusal wakes debounce per card id (src/refusal-debounce.ts)
  // --raise on a closed card: say so (and what to do instead) before the builder's formatting errors, like ab raise does (GB-330).
  if (doRaise && builtCardId) { const closed = closedCardRefusal(boardIO(), built.card); if (closed) { refusalErrors = [raiseError(closed.rule, closed.msg)]; die(closed.code, closed.msg, closed.rule); } }
  if (!built.ok) bail(built.errors);
  refuseRepeatOk("build", built.card);
  if (CHECK_ONLY && !doRaise) { console.log(JSON.stringify({ ok: true, check: true, id: built.card?.id ?? null, card: built.card, note: "passes the build and raise rules; nothing written. Run the same command without --check to build." }, null, 2)); process.exit(0); }
  if (!doRaise) { console.log(JSON.stringify({ ok: true, card: built.card }, null, 2)); process.exit(0); }
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "raise", "--bot", bot, ...(CHECK_ONLY ? ["--check"] : []), ...args.filter((a) => a === "--changed" || a === "--force-card")], { input: JSON.stringify(built.card), stdio: ["pipe", "inherit", "inherit"], env: process.env });
  process.exit(r.status ?? 1);
} else if (cmd === "push-card" || cmd === "ready-push") {
  // ab push-card|ready-push --bot <name> --pr N [--repo R] [--worktree <path>] [--base <ref>]: hooks/bin/ci (every skip variable removed) on HEAD of
  // the worktree, then ab stamp, then ab auth check. No card is raised (push cards are retired: src/push-card.ts). Stops at the first failure with
  // {"ok":false,"exit","step","error","errors"}; on success prints the authorization and the write-approval + push commands that finish it.
  const take = (n) => flag(args, n);
  const bot = take("--bot") ?? callerBot(), prS = take("--pr"), repo = take("--repo"), worktree = take("--worktree") ?? process.cwd(), base = take("--base");
  for (const legacy of ["--priority", "--id", "--topic"]) take(legacy);
  const stop = (step, exit, errors) => { console.error("ab: push-card stopped at " + step + ": " + errors[0].message); console.log(JSON.stringify({ ok: false, exit, step, error: errors[0], errors })); process.exit(exit); };
  if (args.length) stop("usage", 2, [raiseError("usage_build", PUSH_CARD_USAGE)]);
  if (!BOARD_BOTS.has(bot)) stop("usage", 2, [raiseError("no_bot", "push-card: --bot must be " + [...BOARD_BOTS].join(", "))]);
  if (!/^#?\d+$/.test(prS ?? "")) stop("usage", 2, [raiseError("missing_group", "push-card: --pr N is required (a push card is about one PR). " + PUSH_CARD_USAGE)]);
  const exec = (c, a, o = {}) => {
    const r = spawnSync(c, a, { cwd: o.cwd, input: o.input, env: o.env ?? process.env, encoding: "utf8", stdio: o.show ? ["ignore", 2, 2] : "pipe", maxBuffer: 64 << 20 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error.message) : "") };
  };
  const res = runPushCard({ bot, pr: Number(prS.replace("#", "")), repo, worktree, base }, exec,
    { ab: [process.execPath, fileURLToPath(import.meta.url)], ci: process.env.ERIC_CI || "/workspace/eric-skills/hooks/bin/ci" });
  if (!res.ok) stop(res.step, res.exit, res.errors);
  console.error("ab: " + res.group + " " + res.sha.slice(0, 9) + " is checked, stamped and authorized by " + res.authorization.id + " (" + res.authorization.source_kind + " " + res.authorization.source_id + "). Next: " + res.next.join(" && "));
  console.log(JSON.stringify({ ok: true, sha: res.sha, group: res.group, steps: res.steps, authorization: res.authorization, next: res.next }));
} else if (cmd === "undo-pass") {
  // ab undo-pass <sha>: read-only. Eric's "Pass once and push" on an undo-pass card IS the one-time pass: revert-check (eric-skills
  // hooks/bin/revert-check) runs this and skips exactly the listed hunks on exactly this commit. Only his answer counts (app or chat,
  // never a script), only on a card for this sha, and only that option: Hold, a note or an unanswered card pass nothing.
  const sha = args[0];
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha) || args.length > 1) die(2, "usage: ab undo-pass <sha>");
  const passes = (load().b.decisions ?? [])
    .filter((d) => isUndoPassCard(d) && sameSha(d.sha, sha) && d.answer?.answer === UNDO_PASS_YES && ["app", "chat"].includes(d.answer?.answered_by))
    .map((d) => ({ id: d.id, pr: d.undo_pass?.pr ?? null, group: d.group, sha: d.sha, answered_at: d.answer.answered_at, answered_by: d.answer.answered_by, answer_label: d.answer.answer_label, hunks: d.undo_pass?.hunks ?? [] }));
  console.log(JSON.stringify({ ok: true, sha, passes }));
} else if (cmd === "ci-diagnosis") {
  // CI failure diagnoses cached by normalized failure fingerprint (src/ci-diagnosis.ts). Deterministic: the bot says what it found once.
  const { diagnosisError, itemDiagnosisKey, listDiagnoses, recordDiagnosis, DEFAULT_TTL_DAYS } = await import("../src/ci-diagnosis.ts");
  const usage = "usage: ab ci-diagnosis <signature | ci:<repo>/<n>:<check>> --verdict code|not_ours|flaky --summary \"<one line>\" --bot <name> [--ttl-days N] | ab ci-diagnosis --list";
  if (args.includes("--list")) { for (const d of listDiagnoses(sql())) console.log(JSON.stringify(d)); process.exit(0); }
  const bot = flag(args, "--bot") ?? process.env.AGENT_BOT;
  if (!BOARD_BOTS.has(bot)) die(2, "ci-diagnosis: --bot <" + [...BOARD_BOTS].join("|") + "> is required. " + usage);
  const raw = args.find((a, i) => !a.startsWith("--") && !["--verdict", "--summary", "--bot", "--ttl-days"].includes(args[i - 1]));
  if (!raw) die(2, "ci-diagnosis: " + usage);
  let signature = raw, item = null, perItem = false;
  if (raw.startsWith("ci:")) {
    item = sql().prepare("SELECT id, pr, sha, detail FROM work_items WHERE id = ?").get(raw) ?? null;
    if (!item) die(5, "ci-diagnosis: no work item " + raw + " (ab work --all lists them)");
    signature = JSON.parse(item.detail ?? "{}").signature ?? null;
    // No failure line in its log (no signature): store it against this item at its head instead (DE-72); the ledger reads it back there only.
    if (!signature && !item.sha) die(5, "ci-diagnosis: " + raw + " has no failure signature and no head sha; nothing to key the diagnosis on");
    if (!signature) { signature = itemDiagnosisKey(item.id, item.sha); perItem = true; }
  }
  const d = { signature, verdict: flag(args, "--verdict"), summary: flag(args, "--summary") };
  const bad = diagnosisError(d);
  if (bad) die(2, "ci-diagnosis: " + bad + ". " + usage);
  const ttl = flag(args, "--ttl-days");
  if (ttl !== undefined && !(Number(ttl) > 0 && Number(ttl) <= 14)) die(2, "ci-diagnosis: --ttl-days must be a number above 0 and at most 14 (default " + DEFAULT_TTL_DAYS + ")");
  const row = item ?? sql().prepare("SELECT id, pr, sha, detail FROM work_items WHERE json_extract(detail, '$.signature') = ? ORDER BY updated_at DESC LIMIT 1").get(signature) ?? null;
  const saved = recordDiagnosis(sql(), { ...d, bot, check_name: row ? JSON.parse(row.detail ?? "{}").check ?? null : null, pr: row?.pr ?? null, sha: row?.sha ?? null, ttlDays: ttl === undefined ? undefined : Number(ttl) });
  log({ op: "ci-diagnosis", signature, verdict: saved.verdict, bot, ...(perItem ? { per_item: item.id } : {}) });
  console.log(JSON.stringify({ ok: true, signature: saved.signature, verdict: saved.verdict, expires_at: saved.expires_at, check: saved.check_name, pr: saved.pr, ...(perItem ? { per_item: true, sha: saved.sha } : {}) }));
} else if (cmd === "work") {
  // The work ledger (src/work-ledger.ts): who owns each PR blocker / review request and what it waits on. Read-only.
  const { workReport } = await import("../src/work-ledger.ts");
  const pr = flag(args, "--pr");
  const r = workReport(sql(), { unowned: args.includes("--unowned"), all: args.includes("--all"), pr: pr ?? null, now: new Date() });
  if (args.includes("--json")) console.log(JSON.stringify(r));
  else for (const w of r.items) console.log([w.id, w.state, w.owner ?? "-", w.waiting_on ?? "", "attempts " + w.attempts, w.card_id ?? "", w.evidence ?? ""].filter(Boolean).join("  "));
} else if (cmd === "continuation") {
  // Typed continuation registry (src/continuations.ts, PRD A3, docs/disposition.md "Continuations (A3)"). SHADOW: records what a registered
  // continuation WOULD run; executes nothing. Never meant to fail a launch: the launcher ignores a non-zero exit.
  const C = await import("../src/continuations.ts");
  const sub = args.shift();
  const usage = "usage: ab continuation register --job <launch id> < policy.json | complete --job <launch id> [--status <s>] [--generation N] | show --job <launch id> | workflows";
  const job = flag(args, "--job");
  const now = new Date().toISOString();
  if (sub === "workflows") { console.log(JSON.stringify({ ok: true, registry_version: C.REGISTRY_VERSION, workflows: C.describeWorkflows() })); process.exit(0); }
  if (!job || !["register", "complete", "show"].includes(sub)) die(2, usage);
  if (sub === "register") {
    const { loadContinuationMode } = await import("../src/config.ts");
    if (loadContinuationMode().mode === "off") { console.log(JSON.stringify({ ok: true, skipped: "off" })); process.exit(0); }
    let body;
    try { body = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); } catch { console.log(JSON.stringify({ ok: false, code: "invalid", errors: ["stdin must be one JSON object"] })); process.exit(2); }
    if (!body || typeof body !== "object" || Array.isArray(body)) { console.log(JSON.stringify({ ok: false, code: "invalid", errors: ["stdin must be one JSON object"] })); process.exit(2); }
    if (body.job_id !== undefined && body.job_id !== job) { console.log(JSON.stringify({ ok: false, code: "invalid", errors: ["job_id in the JSON differs from --job"] })); process.exit(2); }
    const r = C.registerContinuation(sql(), { ...body, job_id: job }, now);
    console.log(JSON.stringify(r.ok ? { ok: true, already: r.already, job_id: r.registration.job_id, generation: r.registration.generation, mode: "shadow" } : r));
    process.exit(r.ok ? 0 : r.code === "conflict" ? 4 : r.code === "invalid" ? 2 : 1);
  }
  if (sub === "complete") {
    const status = flag(args, "--status");
    const g = flag(args, "--generation");
    if (g !== undefined && !/^\d{1,9}$/.test(g)) die(2, "continuation complete: --generation must be a positive integer. " + usage);
    if (status !== undefined && !/^[a-z_]{1,30}$/.test(status)) die(2, "continuation complete: --status must be a run status (finished, claude_failed, launch_failed, ...). " + usage);
    const r = C.completeContinuation(sql(), { jobId: job, status: status ?? null, generation: g === undefined ? null : Number(g), at: now, source: "cli" });
    console.log(JSON.stringify({ ok: r.ack, ack: r.ack, state: r.state, evaluation: r.evaluation, error: r.error }));
    process.exit(r.ack ? 0 : 1);
  }
  console.log(JSON.stringify({ ok: true, ...C.continuationStatus(sql(), job) }));
} else if (cmd === "rules") {
  if (args.some((a) => a !== "--fresh" && a !== FULL_FLAG)) die(2, "usage: ab rules [--full] [--fresh]");
  if (args.includes(FULL_FLAG)) printOnce("ab rules --full", rulesMarkdown());
  else printOnce("ab rules", markdownSummary(rulesMarkdown(), "ab rules --full"));
} else {
  die(2, "usage: ab raise|build|schema|say|note|assistant|slack-draft|slack-posted|posted|send-error|slack-error|post-hold|fix-sha|answers-comment|answer|heal-answers|read|show|thread|context|decisions|prune|notify|clear|restore|priority|glance|mypr|pr-status|reviews|review-status|review-close|review-rows|split-context|gh-refresh|detail|ticket|ticket-summaries|plan|plans|carry-cards|stamp|heads|reply|supersede|already-answered|wipe|drop-bulk-options|ask|open|check|lint|rules|help|backfill-stamps|backfill-titles|project-refresh|undo-pass|push-card|ci-diagnosis|work|continuation|ready-push|done|activity|auth|writes|brief|handoff|idea|video-built|spike-verdict|qa-record|qa-escape|qa-finding (ab help lists them; see header of " + process.argv[1] + ")");
}
