# Wake disposition (shadow mode)

PRD "Deterministic Agent Efficiency", Workstream A (A1 pure disposition function, A2 rules). **Shadow only**: this changes nothing about what
wakes, when, or what it says. It records, next to every wake, what deterministic rules *would* have done, so the rules can be measured
before anything enforces them.

## Pieces

| File | Role |
|---|---|
| `src/disposition.ts` | `decideDisposition(event, state, policy)`: pure, no I/O, no clock (time is `event.at`), no LLM. Returns `{disposition, reason, eventId, workItemId, stateVersion, policyVersion, family, deferUntil, action, avoidsWake}`. Also `decideBatch`, `familyOf`, the closed `REASONS` list, `POLICY_VERSION`. |
| `src/disposition-state.ts` | The state adapter: reads current state from the board DB (work ledger, wake targets, dedup keys, cached PR/CI feed, drafted reviews, decision cards, authorizations, ci_diagnoses), the telemetry DB (`qa_reviews`), `CLAUDE_RUNS_DIR/<id>/result.json` + `meta.json`, and tooling-sync's state file. The payload only names the item; no fact is taken from it. Anything it cannot read becomes null / `unknown`. |
| `src/disposition-log.ts` | Shadow logging at the choke points, the `wake_dispositions` table, `ENFORCEMENT_HOOKS` (empty). |
| `src/config.ts` `loadDispositionModes` | The one config surface for the flags. |

## Dispositions

`SUPPRESS` no wake needed · `EXECUTE` wake the bot (the legacy behaviour) · `DEFER` not now, look again at `deferUntil` (a durable deadline
computed from stored times) · `ESCALATE` a person / Grok Bot must look. **Unknown or ambiguous input is always `EXECUTE` with an `unknown_*`
reason**, so a gap in the rules can never lose a wake.

## Rules and reason codes

| Family | Rule (first match wins) | Reason |
|---|---|---|
| any | family not recognised | `unknown_family` |
| any | no state could be read / family block missing | `unknown_state` |
| any but decisions | the same item, unchanged, was already delivered (coalesced batch re-send) | SUPPRESS `batch_unchanged` |
| claude_lifecycle | `stuck`, but result.json exists (the run ended) / still running | SUPPRESS `claude_stuck_superseded` / `claude_stuck` |
| | failed / launch_failed / dead / timed_out | `claude_failed` |
| | `finished` with result.json missing / malformed | ESCALATE `completion_result_missing` / `completion_result_malformed` |
| | finished, uncommitted work left (`blocked`) | `completion_blocked` |
| | finished but not status `ok` + no error + a reported result (**exit code 0 alone is never success**) | ESCALATE `completion_result_ambiguous` |
| | clean success whose work already reached the PR (push / handoff) | SUPPRESS `completion_work_landed` |
| | clean success | `completion_needs_review` |
| | boxq job: exit 0 / non-zero | `job_exit_code_not_success` / `job_failed` |
| ci | failed check whose ledger item is resolved | SUPPRESS `ci_already_resolved` |
| | event head ≠ current head | ESCALATE `ci_head_changed` |
| | green while required checks still pending | DEFER `ci_required_checks_pending` |
| | green, approvals missing (green never bypasses a gate) / green | `ci_green_approval_required` / `ci_green` |
| | failure after `maxCiAttempts` dispatches | ESCALATE `ci_retries_exhausted` |
| | failure with no recorded diagnosis, or a timeout | ESCALATE `ci_failure_unknown` |
| | failure with a diagnosis (code / flaky / not_ours) | `ci_failure_known` |
| | pending | DEFER `ci_pending` |
| pr_update | head work on a closed PR (comments still count) | SUPPRESS `pr_closed` |
| | drafted findings still pending | `pr_pending_findings` (never suppressed) |
| | comment answered (resolved thread / our reply) / open | SUPPRESS `pr_comment_answered` / `pr_comment_open` |
| | approval / merge gate items | `pr_gate_open` (never suppressed) |
| | older head: newest covered by QA / not | SUPPRESS `pr_already_covered` / `pr_newest_head` |
| | QA has a record at this head | SUPPRESS `pr_already_covered` |
| | review owed (opened / ready-check) | `pr_review_obligation` |
| | proven no-op (`same_tree`, `rebase_only`, `qa_passed_tree`, `non_code`, `qa_recorded`) | SUPPRESS `pr_noop_proven` |
| | compared and changed / could not compare | `pr_actionable_change` / `pr_comparison_unknown` |
| reminder | target acted / closed / gave up | SUPPRESS `reminder_resolved` |
| | ledger lease held now | SUPPRESS `reminder_in_progress` |
| | dependency changed since the last decision | `reminder_actionable_change` |
| | deadline (`firstWokenAt + reminderDeadlineMs`) reached | `reminder_deadline_reached` (ESCALATE `reminder_escalation_due` after the last try) |
| | last try used | ESCALATE `reminder_escalation_due` |
| | no outside wait (the bot can act) | `reminder_bot_can_act` |
| | outside wait, dependency unchanged | DEFER `reminder_dependency_unchanged` until the deadline |
| decision_answer | a registered mapping matches this exact decision kind + version + answer, and an active authorization covers it | `decision_mapped_action` (+ `action`) |
| | mapping matched but not authorized | `decision_mapping_unauthorized` |
| | everything else (the default: no mapping is registered) | `decision_agent_session` |
| tooling_sync | success | SUPPRESS `tooling_sync_recorded` |
| | conflict / failed deploy | ESCALATE `tooling_sync_conflict` / `tooling_sync_deploy_failed` |
| | push failures ≥ `toolingRepeatThreshold` / fewer | ESCALATE `tooling_sync_repeated_failure` / DEFER `tooling_sync_failure_watch` |

Families: `claude_lifecycle` (claude-launch results, boxq), `ci` (ci-wait, failed-check `chk:` items), `pr_update` (review-push, pr-watch
comments/reviews/blockers, pr-opened, pr-ready), `reminder` (rewake, stuck: a re-wake is a reminder whatever its item), `decision_answer`
(Eric's answers and notes through the forward, task answers/messages), `tooling_sync`, `unknown` (everything else: failure hook, resource
alerts, nudges, Slack replies, plan autoroute, video, pickup).

## Where it is recorded (choke points)

- `wakeBot` (`src/bot-wake.ts`): every watcher, re-wake, the failure hook, and every eric-skills ops script through `ops/wake-bot.mjs`
  (claude-launch, ci-wait, tooling-sync, boxq, planner-video, resource-watch). One row per item, with the legacy outcome: `sent`,
  `not_sent`, `held` (burst; settled to `held:sent` / `held:dropped` by `flushHeldWakes`), `deduped`, `in_flight`, `handled:<why>`,
  `not_ready`, `unprovable_key`, `error`.
- The answer forward (`src/ui-routes.ts` `forward`): Eric's answers and notes, the GitHub post / auto-post wakes.
- `notify` (`src/server.ts`): task answers and messages.
- Legacy skips that are cheap to record: review-push no-op / base-merge-only / already-reviewed / held (`src/review-push-watch.ts`), `woke = 0`.

Not hooked: `src/board.ts` `runWake` and dev-merge's report use `printSender`, which never calls a bot. Retries of an already-recorded wake
(`retryFailedWakes`, `completeAckedWakes`) are the same logical event and add no row.

## Table `wake_dispositions` (board DB)

`event_id, work_item_id, family, disposition, reason, policy_version, state_version, dep_version, mode ('shadow'|'enforced'),
requested_mode, woke (1 / 0 / NULL while held), legacy, avoids_wake, would_avoid (avoids_wake AND woke = 1: a real wake enforcement would
have saved), defer_until, action, unknown (fact names it could not read), bot, task, event, pr, at, seen`. Unique on
`(event_id, state_version, task)`: the same event at the same state is one row (`seen` counts repeats). Ids, codes, versions and times only:
never a prompt, message body, code or secret.

**Migration**: `ensureDispositionLog` runs `CREATE TABLE / INDEX IF NOT EXISTS` on first use. Additive and idempotent; old DBs need nothing.
It lives in board.db, so the existing board backups and exports carry it.

## Flags

| Variable | Values | Default |
|---|---|---|
| `AB_DISPOSITION` | `off` = global kill switch: nothing computed or logged, legacy routing only | on |
| kill file `disposition.off` next to the board DB (`AB_DISPOSITION_KILL_FILE` overrides the path) | present = the same kill switch, for every process at once (the board server and the ops scripts that wake through `ops/wake-bot.mjs` in their own processes) | absent |
| `AB_DISPOSITION_<FAMILY>` (`CLAUDE_LIFECYCLE`, `CI`, `PR_UPDATE`, `REMINDER`, `DECISION_ANSWER`, `TOOLING_SYNC`, `UNKNOWN`) | `off` / `shadow` / `enforce` | `shadow` |

`enforce` is **inert** in this build: `ENFORCEMENT_HOOKS` is empty, so an enforce family still logs `mode = 'shadow'` (with
`requested_mode = 'enforce'`) and wakes exactly as before. An unknown value is `shadow`, never `enforce`.

## Rollback

`touch /workspace/agent-board-data/disposition.off`: takes effect on the next wake in every process, no restart (the board server and
the ops scripts' `ops/wake-bot.mjs` both check it on each wake). `AB_DISPOSITION=off` in a process's env does the same for that process only.
Every wake path is then exactly the legacy code with one early return. Remove the file to turn shadow logging back on. The table can stay (nothing reads it for routing) or be dropped
(`DROP TABLE wake_dispositions`); it is recreated empty on next use if the switch is turned back on. Reverting the commit is also safe:
no other table or column was changed.

## Safety

Every shadow entry point catches everything: a crash, a locked DB or an unwritable table is one console line and the wake goes on
unchanged (`test/disposition-shadow.test.ts` "SHADOW CHANGES NOTHING" injects a failure at each seam and compares the webhook payloads
byte for byte). Cost per wake: two indexed reads per item before the send; the rest (cached feed / board doc parse, memoized per wake call,
small file reads) after it. No git, network or subprocess.

## Limits

- The legacy review-push watcher cannot tell "compared, changed" from "could not compare" (`noopReviewPush` returns null for both), so
  woken pushes log `pr_comparison_unknown`; only its skips carry a proof.
- `ci.failureClass` comes only from recorded `ci_diagnoses`; most failures have none and log `ci_failure_unknown` (ESCALATE). That is the
  rule as written and is what the shadow numbers should show before enforcing.
- PR / CI facts come from the board's cached feed (`ui_feed`), as fresh as its last refresh; a PR absent from it is `unknown_state`.
- A reminder's first evaluation has no earlier dependency hash to compare, so it logs `unknown_state`; later ones compare against the
  previous row's `dep_version`.
- Items cut from a held wake before it leaves (some, not all, handled) keep `woke = NULL`.
