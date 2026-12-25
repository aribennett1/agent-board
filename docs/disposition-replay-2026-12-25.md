# Disposition shadow replay, 2026-12-25

Policy `a2-2026-12-25.2`. Replay of 130 delivered wakes (178 item events) from Dec 23 7:00 PM ET to Dec 25 7:00 PM ET, PRD section 6 step 1. Shadow only: nothing here changes what wakes. Regenerate with `npm run replay:disposition -- --db <board.db snapshot> --hourly <hourly export dir> --write docs/disposition-replay-2026-12-25.md` (read-only; see `scripts/disposition-replay.mjs`).

**How to read this.** Each wake item is replayed through the same `decideDisposition` the live shadow runs, with its state rebuilt *as of the moment it was decided* (work-ledger transitions, PR commits and closes, CI check edges, QA records, Claude run completions and wake targets, each cut at the event time). Facts only current state could give (drafted findings, review requests, comment threads, approvals, ledger leases) are left unknown in the prediction and tried both ways in a sensitivity pass: a suppression that holds only for some of those values is *unverifiable*, never proof. "The turn did something" = a board write, push, commit, Claude dispatch, php-check request or QA record by the woken turn (or its subagents) after delivery, or a change of board / head / CI state during a turn that began at the wake. No turn seen = unverifiable, not idle.

## Summary and review (hand-written; the sections after this one are generated)

**Result.** Under policy `a2-2026-12-25.2` and the corrected replay, no family would have suppressed or deferred any of the 178 replayed item events. There are 0 false-suppression candidates, 0 likely-correct suppressions and 79 variant-only rows. The disposition rules were not changed and the policy version was not bumped. One replay bug (below) was fixed, with a test.

**Before and after the replay fix** (same snapshot, same export, same policy):

| | ci DEFER | Predicted avoid, all families | False-suppression candidates | Likely correct | Variant-only | Turns / provider cost attached to avoidable wakes |
|---|---|---|---|---|---|---|
| First run | 10 | 10 | 10 | 0 | 69 | 6 / $4.91 (upper bound 16 / $13.57) |
| After fix | 0 | 0 | 0 | 0 | 79 | 0 / $0.00 |

**The ten first-run candidates, one line each.** All were ci DEFER `ci_required_checks_pending` on an Engineer ci-wait "checks green" wake. In every case the waiter's SHA was the head the replay used. Every check the replay counted as still running completed **successfully** at that head. Its only completion record was stamped by pr-watch between 1 s and 4 min 14 s after the wake (`value_kind: measured`, no GitHub time).

- wake #3110 · ci:rows-backend#2027 · Dec 24 2:01 PM ET · `test` seen complete 1 min 51 s after the wake · turn 7645: a say only.
- wake #3124 · ci:rows-backend#2446 · Dec 24 5:10 PM ET · `test` and Flaky Test Check runs 5, 6, 10 seen complete 1 min 46 s after · turn 7679: a say and a handoff.
- wake #3142 · ci:rows-backend#2027 · Dec 24 6:25 PM ET · `test` seen complete 1 min 28 s after · turns 7724/7728: a say and a handoff.
- wake #3144 · ci:rows-backend#2446 · Dec 24 6:32 PM ET · `test` seen complete 4 min 14 s after · turn 7729: a say and a handoff.
- wake #3148 · ci:rows-backend#2024 · Dec 25 8:03 AM ET · `test` and Flaky Test Check runs 2, 4, 5, 8, 10 seen complete 2 min 4 s after · turn 7737: a say and a handoff.
- wake #3170 · ci:rows-backend#2682 · Dec 25 10:35 AM ET · `test` seen complete 2 min 44 s after · turn 7785: a say and a handoff.
- wake #3204 · ci:rows-backend#2737 · Dec 25 11:40 AM ET · `test` seen complete 1 s after · turn 7840: a say and a handoff.
- wake #3214 · ci:rows-backend#2024 · Dec 25 12:32 PM ET · `test` seen complete 17 s after · turn 7871: a say and a handoff.
- wake #3220 · ci:rows-backend#2027 · Dec 25 12:41 PM ET (batch) · `test` seen complete 1 min 17 s after · turn 7877: three says and a handoff, shared with a PR-comment item in the same wake.
- wake #3220 · ci:rows-backend#2361 · Dec 25 12:41 PM ET (batch) · Flaky Test Check runs 1 and 7 seen complete 1 min 3 s after · turn 7877 (same turn as the line above).

**Verdict on the ten.** These were replay artifacts, not rule bugs. The DEFER rested on reading an observation-stamped completion as "the check was still running at the wake". The CI was in fact green when the waiter fired, so a DEFER would only have delayed green news by the recheck interval. The replay now treats such a check as unknown (`requiredPendingAsOf`, tested). The ten rows are now EXECUTE `ci_green` and listed as variant-only below, because they would DEFER only if a check had truly been running.

**What the woken turns did.**
- `completion.recorded` and `notice.suppressed` are bookkeeping of the bot's own statement, not separate work. One `ab say` that is not an answer to an open question writes an activity row (`notice.suppressed`, reason `no_question`) and a completion record with source `say`. All of these rows share the say's timestamp. They are now marked statements only, like `say`, and still count as "acted".
- `handoff` is the end-of-session note for the next session on the item. It was not reclassified: the evidence does not clearly make it bookkeeping, and the claude_lifecycle rule itself reads a handoff as work landed.
- None of the ten turns pushed, committed, dispatched Claude, requested php-check or recorded QA.

**Baseline.** The generated report's numbers (37 idle, $61.86, 2,744 steps, $232.35) come from all export files through the 17Z hour. Read through the 16Z file only, the same code reproduces the PRD: 38/109 idle, $45.15 and 81.35M cache-read tokens for idle priced turns, 2,424 steps and $199.67. The difference is 320 provider steps ($32.68) inside the window. They were first seen in the 17Z hour, after the window closed, plus the hourly turn-cost recompute (docs/telemetry.md: turn costs are recomputed hourly over the last 3 days, usage rows arrive late, and a changed row is re-exported). One gap remains unexplained: 32 priced idle turns against the PRD's 33, with identical cents. The PRD probably counted a turn priced at zero; this was not verified.

**Recommendation.** No family is ready to enforce. The replay found no wake any family would avoid, so there is no confirmed suppression to enable. In the PRD's order:
- **claude_lifecycle** and **tooling_sync** stay first in line. First, have the live adapter read Claude result text and work landed (no-PR runs) at decision time; these are the facts behind the 17 claude_lifecycle variant-only rows.
- **ci** must not be enabled yet. The live adapter takes required-pending from the cached PR feed's pending-check count. The late completion stamps that caused the replay artifact come from the work ledger's periodic PR poll. Any polled view can lag the ci-wait waiter in the same way; this replay did not check whether the cached feed does. The live shadow logged one ci DEFER `ci_required_checks_pending` (`ci:rows-backend#2742`, Dec 25 1:34 PM ET, policy `.1`) in an hour with no export file, so it cannot be checked here. Confirm the feed is not older than the waiter's green before ci DEFER is enforced.
- **pr_update** and **reminder** depend on facts the snapshot cannot give (pending findings, review obligation, comment answered, ledger lease). They need a replay over live shadow rows, which record those facts at decision time.
- **decision_answer** and **unknown** are outside the enable order.

## Baseline check (same export, same definitions as docs/telemetry.md)

Window Dec 25 8:00 AM ET – Dec 25 12:00 PM ET.

| Export read | Bot turns | with a previous turn | Idle (no change before or during) | Idle and priced | Idle priced cost | Idle priced cache-read tokens | Provider steps | Provider charged | Provider token value |
|---|---|---|---|---|---|---|---|---|---|
| all files (through 2026-12-25T17) | 109 | 109 | 37 (34%) | 37 | $61.86 | 112.98M | 2744 | $232.35 | $232.35 |
| files through 2026-12-25T16 only | 109 | 109 | 38 (35%) | 32 | $45.15 | 81.35M | 2424 | $199.67 | $199.67 |

PRD section 2 states 38/109 idle turns, 33 priced idle turns at $45.15 and 81.35M cached-read tokens, and $199.67 across 2,424 steps for this window. Turn costs and attribution are recomputed hourly over the last 3 days and late usage rows are re-exported in a later hour (docs/telemetry.md), so the same window reads differently depending on which hourly files were present.

## Per family, whole replay range

| Family | Events | Wakes | EXECUTE | ESCALATE | SUPPRESS | DEFER | Predicted avoid (robust) | Likely correct | **False-suppression candidates** | Unverifiable: state | Unverifiable: no turn | Variant-only |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| ci | 27 | 21 | 22 | 5 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 11 |
| claude_lifecycle | 56 | 47 | 53 | 3 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 17 |
| pr_update | 86 | 59 | 86 | 0 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 49 |
| reminder | 3 | 3 | 3 | 0 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 2 |
| tooling_sync | 1 | 1 | 0 | 1 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 0 |
| unknown | 5 | 5 | 5 | 0 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 0 |
| decision_answer (forward / notify) | 39 | – | 39 | 0 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 0 |
| **total** | 178 | 130 | 169 | 9 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 79 |

## Per family, PRD baseline window (Dec 25 8:00 AM ET – Dec 25 12:00 PM ET)

| Family | Events | Wakes | EXECUTE | ESCALATE | SUPPRESS | DEFER | Predicted avoid (robust) | Likely correct | **False-suppression candidates** | Unverifiable: state | Unverifiable: no turn | Variant-only |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| ci | 10 | 8 | 6 | 4 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 3 |
| claude_lifecycle | 30 | 21 | 30 | 0 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 11 |
| pr_update | 26 | 18 | 26 | 0 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 16 |
| tooling_sync | 1 | 1 | 0 | 1 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 0 |
| **total** | 67 | 44 | 62 | 5 | 0 | 0 | 0 (0) | 0 | 0 | 0 | 0 | 30 |

Columns: *Predicted avoid* = SUPPRESS + DEFER (+ mapped decisions); *(robust)* = the prediction holds for every value of the unproven facts. *Likely correct* = robust prediction and the turn did nothing after the wake. *Unverifiable: state* = predicted, the turn did nothing, but the prediction depends on a fact only current state could give. *Unverifiable: no turn* = predicted, but no turn was linked to the wake. *Variant-only* = not predicted under strict state, would be under some unproven value, and the turn did act (listed below; they need that value to be true first).

## Reasons

- ci: EXECUTE ci_green × 15
- ci: EXECUTE unknown_state × 5
- ci: ESCALATE ci_failure_unknown × 3
- ci: ESCALATE ci_retries_exhausted × 2
- ci: EXECUTE ci_failure_known × 1
- ci: EXECUTE unknown_status × 1
- claude_lifecycle: EXECUTE completion_needs_review × 23
- claude_lifecycle: EXECUTE completion_blocked × 16
- claude_lifecycle: EXECUTE unknown_status × 12
- claude_lifecycle: ESCALATE completion_result_missing × 3
- claude_lifecycle: EXECUTE claude_failed × 2
- pr_update: EXECUTE pr_comparison_unknown × 42
- pr_update: EXECUTE pr_comment_open × 38
- pr_update: EXECUTE pr_gate_open × 6
- reminder: EXECUTE unknown_state × 3
- tooling_sync: ESCALATE tooling_sync_deploy_failed × 1
- unknown: EXECUTE unknown_family × 5

## Turns and provider-reported cost attached to suppressible wakes (ESTIMATE, not a saving)

| Scope | Turns (every linked wake avoidable) | Provider-reported cost | Steps | Cache-read tokens | Claude Code own estimate (not added) | Upper bound: turns / cost (any linked wake avoidable) |
|---|---|---|---|---|---|---|
| Whole range, strict prediction | 0 | $0.00 | 0 | 0.00M | $0.00 | 0 / $0.00 |
| Whole range, robust predictions only | 0 | $0.00 | 0 | 0.00M | $0.00 | 0 / $0.00 |
| PRD window, strict prediction | 0 | $0.00 | 0 | 0.00M | $0.00 | 0 / $0.00 |

Each turn (with its subagent tree) is counted once, however many wakes link to it; cents are turn_attribution `cost_cents` (provider-reported value, a shared run id carried by one row), never summed with Claude Code's own estimate or with provider counters. A turn that also served a wake that would still go out is not in the first column. The cost of a suppressed turn that did work (the candidates below) is included in these numbers, which is one more reason they are not savings.

## False-suppression candidates (0)

Predicted SUPPRESS / DEFER, and the woken turn did something after the wake. One line each: wake id · item · time ET · bot ← trigger/event · prediction · what the turn did.

- none

## Variant-only candidates (79)

Not predicted under strict state; some unproven value (named) would make it SUPPRESS / DEFER, and the turn acted. Before any family is enforced, these facts must be read at decision time.

- wake #3085 · ci:rows-backend#2682 · Dec 23 9:43 PM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7593 did: completion.recorded, notice.suppressed, say (on rows-backend#2682) [statements only]
- wake #3087 · pr:rows-backend/2600 · Dec 23 9:44 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7594 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3087 · pr:rows-backend/2704 · Dec 23 9:44 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7594 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3087 · pr:rows-backend/2450 · Dec 23 9:44 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7594 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3087 · pr:rows-backend/1963 · Dec 23 9:44 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7594 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3089 · prc:rows-backend/2024:5040659252 · Dec 23 9:46 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7599/7600 did: completion.recorded x2, notice.suppressed x2, say x2 (on rows-backend#2721)
- wake #3089 · prc:rows-backend/2024:r6489367015 · Dec 23 9:46 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7599/7600 did: completion.recorded x2, notice.suppressed x2, say x2 (on rows-backend#2721)
- wake #3092 · pr:rows-backend/2694 · Dec 24 7:57 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7603 did: completion.recorded, handoff, notice.suppressed, php_check, qa-record, say (on rows-backend#2600)
- wake #3092 · pr:rows-backend/2600 · Dec 24 7:57 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7603 did: completion.recorded, handoff, notice.suppressed, php_check, qa-record, say (on rows-backend#2600)
- wake #3092 · pr:rows-backend/2511 · Dec 24 7:57 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7603 did: completion.recorded, handoff, notice.suppressed, php_check, qa-record, say (on rows-backend#2600)
- wake #3092 · pr:rows-backend/1942 · Dec 24 7:57 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7603 did: completion.recorded, handoff, notice.suppressed, php_check, qa-record, say (on rows-backend#2600)
- wake #3092 · pr:rows-backend/1963 · Dec 24 7:57 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7603 did: completion.recorded, handoff, notice.suppressed, php_check, qa-record, say (on rows-backend#2600)
- wake #3095 · prc:rows-backend/2721:5047670673 · Dec 24 10:24 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7617 did: completion.recorded, handoff, notice.suppressed, php_check, raise, say (on rows-backend#2721)
- wake #3095 · prc:rows-backend/2721:r6498017379 · Dec 24 10:24 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7617 did: completion.recorded, handoff, notice.suppressed, php_check, raise, say (on rows-backend#2721)
- wake #3097 · pr:rows-backend/2723 · Dec 24 10:30 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7619/7622/7624/7626/7628/7629 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3101 · pr:rows-backend/2718 · Dec 24 11:51 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7628/7630/7631/7632/7635/7636/7638/7639/7640/7646/7647 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3102 · prc:rows-backend/2027:5048552710 · Dec 24 12:00 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7633/7634 did: completion.recorded x2, notice.suppressed, php_check, raise, say x2 (on rows-backend#2027)
- wake #3102 · prc:rows-backend/2027:r6499084798 · Dec 24 12:00 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7633/7634 did: completion.recorded x2, notice.suppressed, php_check, raise, say x2 (on rows-backend#2027)
- wake #3110 · ci:rows-backend#2027 · Dec 24 2:01 PM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7645 did: completion.recorded, notice.suppressed, say (on rows-backend#2027) [statements only]
- wake #3111 · pr:rows-backend/2562 · Dec 24 2:03 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7646/7648 did: completion.recorded, handoff, notice.suppressed, qa-record, reviews, say (on rows-backend#2562)
- wake #3111 · pr:rows-backend/1963 · Dec 24 2:03 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7646/7648 did: completion.recorded, handoff, notice.suppressed, qa-record, reviews, say (on rows-backend#2562)
- wake #3115 · prc:rows-backend/2027:5049675313 · Dec 24 2:41 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7654 did: completion.recorded, notice.suppressed, say (on rows-backend#2027) [statements only]
- wake #3116 · prc:rows-backend/2027:r6500477546 · Dec 24 2:46 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7660 did: handoff, php_check x2, raise
- wake #3120 · prc:rows-backend/2721:5050172740 · Dec 24 4:09 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7669/7672/7677 did: completion.recorded, notice.suppressed, say (on rows-backend#2721)
- wake #3122 · pr:rows-backend/2730 · Dec 24 4:20 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7674/7675/7676/7678 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3123 · prc:rows-backend/2446:5050320855 · Dec 24 4:30 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7677 did: handoff, raise
- wake #3124 · ci:rows-backend#2446 · Dec 24 5:10 PM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7679 did: completion.recorded, handoff, notice.suppressed, say
- wake #3127 · claude:d2ca2e53-1fab-44d1-93b1-40593c18d73d · Dec 24 5:30 PM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7690 did: claude_dispatch, completion.recorded, notice.suppressed, say
- wake #3128 · claude:9faaba92-1e26-445b-aca0-443ee1a2fed8 · Dec 24 5:35 PM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7691 did: claude_dispatch x4, completion.recorded x2, done, notice.suppressed, say
- wake #3130 · pr:rows-backend/1963 · Dec 24 5:43 PM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7703/7704/7706 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3133 · claude:9acc57e5-7c86-4b21-b746-642d5ee68d37 · Dec 24 5:50 PM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7710 did: completion.recorded, notice.suppressed, push, say
- wake #3135 · claude:6e11181a-3633-41cd-a3b6-39248701ad31 · Dec 24 5:58 PM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7713 did: completion.recorded, notice.suppressed, push, say (on rows-backend#2718)
- wake #3138 · claude:a751fdb0-915c-4dd1-abce-a3ffac097fef · Dec 24 6:09 PM ET · dr eggbot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7721 did: handoff, push, reply
- wake #3139 · decision:engineer-prc-2024-5040659252 · Dec 24 6:11 PM ET · engineer ← rewake/ask.rewake · predicted EXECUTE unknown_state (unproven: dependency_before) · turn 7716 did: reply
- wake #3141 · claude:184ff5ad-bcc2-4af6-bea7-bddf13fbc9ec · Dec 24 6:19 PM ET · dr eggbot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7721 did: handoff, push, reply
- wake #3142 · ci:rows-backend#2027 · Dec 24 6:25 PM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7724/7728 did: completion.recorded, handoff, notice.suppressed, say
- wake #3144 · ci:rows-backend#2446 · Dec 24 6:32 PM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7729 did: completion.recorded, handoff, notice.suppressed, say
- wake #3145 · prc:rows-backend/2027:5051065892 · Dec 24 6:49 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7732 did: completion.recorded x2, handoff, notice.suppressed x2, say x2
- wake #3145 · prc:rows-backend/2027:r6502130601 · Dec 24 6:49 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7732 did: completion.recorded x2, handoff, notice.suppressed x2, say x2
- wake #3146 · decision:engineer-prc-2027-5050755812-reply · Dec 24 7:27 PM ET · engineer ← rewake/ask.rewake · predicted EXECUTE unknown_state (unproven: dependency_before) · turn 7733 did: completion.recorded, notice.suppressed, raise, say, supersede
- wake #3149 · pr:rows-backend/1942 · Dec 25 8:03 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7736/7738/7739/7740/7741/7742/7743/7744/7745/7746/7747 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3149 · pr:rows-backend/1963 · Dec 25 8:03 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7736/7738/7739/7740/7741/7742/7743/7744/7745/7746/7747 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3148 · ci:rows-backend#2024 · Dec 25 8:03 AM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7737 did: completion.recorded, handoff, notice.suppressed, say
- wake #3163 · pr:rows-backend/1963 · Dec 25 9:24 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7747/7748/7749 did: board/head/CI state changed during the turn (no write event attributed)
- wake #3166 · claude:716c4a6e-09dd-47da-a0fe-88346ff0ba5d · Dec 25 10:01 AM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7771 did: push, say
- wake #3167 · claude:964e4f0d-38ec-49bd-ad54-ad343602ff5c · Dec 25 10:12 AM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7774 did: completion.recorded, notice.suppressed, say (on rows-backend#2718) [statements only]
- wake #3168 · prc:rows-backend/2682:5055714172 · Dec 25 10:12 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7775 did: handoff, raise
- wake #3170 · ci:rows-backend#2682 · Dec 25 10:35 AM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7785 did: completion.recorded, handoff, notice.suppressed, say
- wake #3174 · claude:79ab7c86-b1b9-4361-86fc-8d103c7b8b10 · Dec 25 10:43 AM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7791 did: completion.recorded, notice.suppressed, say [statements only]
- wake #3176 · claude:59a380b2-76cd-4796-9c0b-3a2b67e38586 · Dec 25 10:52 AM ET · dr eggbot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7794 did: completion.recorded, notice.suppressed, say [statements only]
- wake #3179 · claude:e4df3a5a-3678-4153-950c-0a609244d4fd · Dec 25 10:56 AM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7800 did: completion.recorded x2, done, notice.suppressed, say [statements only]
- wake #3180 · claude:5b821f7c-ccac-472e-b4c2-81ff35b87d4d · Dec 25 11:02 AM ET · engineer ← claude-launch/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7804 did: php_check
- wake #3181 · claude:2622aa25-de39-4ea2-a124-c816b60d8bc9 · Dec 25 11:03 AM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7803 did: completion.recorded x4, done x2, notice.suppressed x2, say x2
- wake #3182 · claude:5bcfd785-cafe-468a-9f1c-1e771c70d3d2 · Dec 25 11:03 AM ET · grok bot ← claude-tool/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7810 did: completion.recorded, notice.suppressed, say [statements only]
- wake #3186 · prc:rows-backend/2682:5055913734 · Dec 25 11:05 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7804 did: php_check
- wake #3186 · prc:rows-backend/2682:r6508936282 · Dec 25 11:05 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7804 did: php_check
- wake #3186 · claude:f3ca3e17-a66d-4ddf-92a1-a18452e81350 · Dec 25 11:05 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7804 did: php_check
- wake #3189 · claude:66c45e04-5a0d-47c3-9b7b-7eb6c30237e2 · Dec 25 11:14 AM ET · engineer ← claude-launch/claude_code.result · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7815 did: claude_dispatch, commit, completion.recorded x2, handoff x2, notice.suppressed x2, php_check x9, push x2, say x2 (on rows-backend#2737, rows-backend#2739)
- wake #3195 · prc:rows-backend/2682:5055977280 · Dec 25 11:17 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7823 did: completion.recorded x3, handoff, notice.suppressed x3, say x3 (on rows-backend#2667, rows-backend#2682)
- wake #3195 · prc:rows-backend/2682:5055976299 · Dec 25 11:17 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7823 did: completion.recorded x3, handoff, notice.suppressed x3, say x3 (on rows-backend#2667, rows-backend#2682)
- wake #3195 · claude:0ccdb72b-efe7-4c0d-afc8-b4e53cb1bf53 · Dec 25 11:17 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE completion_needs_review (unproven: work_landed(no_pr)) · turn 7823 did: completion.recorded x3, handoff, notice.suppressed x3, say x3 (on rows-backend#2667, rows-backend#2682)
- wake #3197 · prc:rows-backend/2737:5056004531 · Dec 25 11:19 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7830 did: handoff, raise
- wake #3201 · prc:rows-backend/2024:5056036254 · Dec 25 11:26 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7835 did: handoff, raise, reply x2
- wake #3201 · prc:rows-backend/2024:r6509085683 · Dec 25 11:26 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7835 did: handoff, raise, reply x2
- wake #3203 · pr:rows-backend/2730 · Dec 25 11:39 AM ET · qa ← review-push-watch/pr.review_push · predicted EXECUTE pr_comparison_unknown (unproven: pending_findings, pr_open, review_obligation) · turn 7837 did: reviews
- wake #3204 · ci:rows-backend#2737 · Dec 25 11:40 AM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7840 did: completion.recorded, handoff, notice.suppressed, say (on rows-backend#2737)
- wake #3206 · prc:rows-backend/2024:5056147640 · Dec 25 11:53 AM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7842 did: completion.recorded, handoff, notice.suppressed, reply, say (on rows-backend#2024)
- wake #3210 · prc:rows-backend/2682:5056160409 · Dec 25 11:59 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7845 did: completion.recorded, notice.suppressed, say (on rows-backend#2721) [statements only]
- wake #3210 · prc:rows-backend/2682:5056157724 · Dec 25 11:59 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7845 did: completion.recorded, notice.suppressed, say (on rows-backend#2721) [statements only]
- wake #3210 · prc:rows-backend/2682:r6509225829 · Dec 25 11:59 AM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7845 did: completion.recorded, notice.suppressed, say (on rows-backend#2721) [statements only]
- wake #3212 · prc:rows-backend/2682:5056236083 · Dec 25 12:15 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7864 did: handoff, raise
- wake #3214 · ci:rows-backend#2024 · Dec 25 12:32 PM ET · engineer ← ci-wait/ci.result · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7871 did: completion.recorded, handoff, notice.suppressed, say
- wake #3216 · prc:rows-backend/2027:5056328002 · Dec 25 12:36 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7876 did: completion.recorded, handoff, notice.suppressed, raise, say (on rows-backend#2027)
- wake #3216 · prc:rows-backend/2027:r6509422139 · Dec 25 12:36 PM ET · engineer ← pr-watch/pr.watch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7876 did: completion.recorded, handoff, notice.suppressed, raise, say (on rows-backend#2027)
- wake #3220 · prc:rows-backend/2027:5056339085 · Dec 25 12:41 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7877 did: completion.recorded x3, handoff, notice.suppressed x3, say x3 (on rows-backend#2027, rows-backend#2361)
- wake #3220 · ci:rows-backend#2027 · Dec 25 12:41 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7877 did: completion.recorded x3, handoff, notice.suppressed x3, say x3 (on rows-backend#2027, rows-backend#2361)
- wake #3220 · ci:rows-backend#2361 · Dec 25 12:41 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE ci_green (unproven: ci_approvals, ci_required_pending) · turn 7877 did: completion.recorded x3, handoff, notice.suppressed x3, say x3 (on rows-backend#2027, rows-backend#2361)
- wake #3224 · prc:rows-backend/2682:5056346765 · Dec 25 12:44 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7881 did: completion.recorded x3, notice.suppressed x3, say x3 (on rows-backend#2024, rows-backend#2682) [statements only]
- wake #3224 · prc:rows-backend/2024:5056345806 · Dec 25 12:44 PM ET · engineer ← wake-coalesce/wake.batch · predicted EXECUTE pr_comment_open (unproven: comment_answered, pending_findings, review_obligation) · turn 7881 did: completion.recorded x3, notice.suppressed x3, say x3 (on rows-backend#2024, rows-backend#2682) [statements only]

## Coverage gaps

- Wakes with a linked turn: 114 of 130. 0 wake(s) landed in a turn that began before the wake (a long-running session); only their post-wake write events count.
- Wakes whose payload event came from the task name, not a telemetry delivery record: 15.
- Hours with wakes but no telemetry export file: 2026-12-25T18. Wakes in them have no observed turn unless a later export re-carried the turn rows. Export files present: 2026-12-24T02, 2026-12-24T12, 2026-12-24T13, 2026-12-24T14, 2026-12-24T15, 2026-12-24T16, 2026-12-24T17, 2026-12-24T18, 2026-12-24T19, 2026-12-24T20, 2026-12-24T21, 2026-12-24T22, 2026-12-24T23, 2026-12-25T00, 2026-12-25T13, 2026-12-25T14, 2026-12-25T15, 2026-12-25T16, 2026-12-25T17.
- Live shadow rows (wake_dispositions) in the range: 10 (claude_lifecycle EXECUTE × 3, unknown EXECUTE × 3, pr_update EXECUTE × 3, ci DEFER × 1).
  - live ci DEFER ci_required_checks_pending · ci:rows-backend#2742 · Dec 25 1:34 PM ET · engineer ← ci-wait · policy a2-2026-12-25.1 · replayed as wake #3234: EXECUTE unknown_state
- Facts only current state (or nothing) could give, by family and fact (events affected):
  - ci: approvalsMissing (current_only): 27
  - ci: headSha (unknown): 5
  - ci: requiredPending (unknown): 21
  - claude_lifecycle: hasResultText (unknown): 39
  - claude_lifecycle: resultFile (unknown): 5
  - claude_lifecycle: status (unknown): 12
  - claude_lifecycle: workLanded (unknown): 38
  - pr_update: commentAnswered (current_only): 86
  - pr_update: headSha (unknown): 36
  - pr_update: open (unknown): 36
  - pr_update: pendingFindings (current_only): 86
  - pr_update: reviewObligation (current_only): 86
  - reminder: dependency (unknown): 1
  - reminder: inProgress (current_only): 3
  - reminder: target (unknown): 1
  - unknown: deliveredUnchanged (unknown): 2
- Not reconstructable at all: result.json text of Claude runs (assumed present for a clean success, opposite tried), boxq exit codes (both values are EXECUTE), the cached PR feed as it was (approvals, review requests, threads), drafted findings, ledger leases. QA records older than the export window are not in it, so `pr_already_covered` can only be under-predicted. Wakes the legacy path dropped or deduped are not in the outbox as delivered and are not replayed (they woke nobody). Turns that never ran `ab` are invisible, and a turn's writes outside `ab` / the wrappers (file edits, shell) are not seen.

## Recommendation

- **claude_lifecycle**: not yet: 17 variant-only candidate(s): read the unproven facts at decision time first; no prediction confirmed by an idle turn yet.
- **tooling_sync**: nothing to enable: no event in the replay would have been suppressed or deferred (1 events, all EXECUTE / ESCALATE).
- **reminder**: not yet: 2 variant-only candidate(s): read the unproven facts at decision time first; no prediction confirmed by an idle turn yet.
- **ci**: not yet: 11 variant-only candidate(s): read the unproven facts at decision time first; no prediction confirmed by an idle turn yet.
- **pr_update**: not yet: 49 variant-only candidate(s): read the unproven facts at decision time first; no prediction confirmed by an idle turn yet.
- **unknown**: nothing to enable: no event in the replay would have been suppressed or deferred (5 events, all EXECUTE / ESCALATE).

