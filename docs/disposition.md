# Wake disposition (shadow mode)

PRD "Deterministic Agent Efficiency", Workstream A (A1 pure disposition function, A2 rules, A4 durable processing). **Shadow only**: this
changes nothing about what wakes, when, or what it says. It records, next to every wake, what deterministic rules *would* have done, so the
rules can be measured before anything enforces them, and keeps every event that enforcement would hold back as a durable pending row.

## Policy a2-2026-12-25.2: rules brought in line with the PRD

Policy `.1` (commit 7100cdc) was written without the PRD. Compared against PRD sections 3 (A2), 5 and 6, these were changed (rows carry
`policy_version`, so `.1` and `.2` numbers are never mixed):

| Rule | `.1` | `.2` (PRD) |
|---|---|---|
| Claude `launch_failed` | EXECUTE `claude_failed` | ESCALATE `claude_launch_failed` ("escalate unexpected launch failures") |
| Claude `stuck` (no progress past the launcher's deadline, still running) | EXECUTE | ESCALATE `claude_stuck` ("escalate ... exceeded deadlines") |
| Claude launch / queue / progress statuses (`started`, `queued`, `running`, `progress`, `launched`) | EXECUTE `unknown_status` | SUPPRESS `claude_progress_recorded` ("update ledger and status without waking") |
| PR pending findings on a closed PR | SUPPRESS `pr_closed` (checked first) | EXECUTE `pr_pending_findings` ("preserve ... pending findings") |
| Reminder, dependency unchanged, no escalation due, nothing outside to wait on | EXECUTE `reminder_bot_can_act` | DEFER `reminder_dependency_unchanged` to the deadline (the PRD has no outside-wait condition) |
| Decision mapping | ran on a registered + authorized match | also needs the answer already stored on the card, exactly, with no custom text; else EXECUTE `decision_answer_not_persisted` ("persist answer first"; "free text ... route to a scoped agent session") |
| tooling-sync push alert | DEFER `tooling_sync_failure_watch` when the state file showed < 3 failures | always ESCALATE `tooling_sync_repeated_failure`: tooling-sync only alerts after its own 3-in-a-row threshold, so the alert *is* the existing escalation ("preserve existing ... repeated-failure escalation") |
| Telemetry (PRD 5) | board.db only | also one `source = 'disposition'` event per row in the telemetry `events` table, which the hourly export carries (below) |

Retired codes (`RETIRED_REASONS`): `reminder_bot_can_act`, `tooling_sync_failure_watch`; old rows keep them. The unused policy knobs
`toolingRepeatThreshold` / `toolingRecheckMs` were removed.

## Pieces

| File | Role |
|---|---|
| `src/disposition.ts` | `decideDisposition(event, state, policy)`: pure, no I/O, no clock (time is `event.at`), no LLM. Returns `{disposition, reason, eventId, workItemId, stateVersion, policyVersion, family, deferUntil, action, avoidsWake}`. Also `decideBatch`, `familyOf`, the closed `REASONS` list, `POLICY_VERSION`. |
| `src/disposition-state.ts` | The state adapter: reads current state from the board DB (work ledger, wake targets, dedup keys, cached PR/CI feed, drafted reviews, decision cards, authorizations, ci_diagnoses), the telemetry DB (`qa_reviews`), `CLAUDE_RUNS_DIR/<id>/result.json` + `meta.json`, and tooling-sync's state file. The payload only names the item; no fact is taken from it. Anything it cannot read becomes null / `unknown`. |
| `src/disposition-log.ts` | Shadow logging at the choke points, the `wake_dispositions` table and its durable columns, admission lifecycle (`admitLifecycle`), `ENFORCEMENT_HOOKS` (empty). |
| `src/disposition-queue.ts` | Durable processing (A4): claim, compare-and-set completion, retry with backoff, restart reconciliation, per-family rollback, watchdog, status. |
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
| claude_lifecycle | launch / queue / progress status | SUPPRESS `claude_progress_recorded` |
| | `stuck`, but result.json exists (the run ended) / still running | SUPPRESS `claude_stuck_superseded` / ESCALATE `claude_stuck` |
| | launch_failed | ESCALATE `claude_launch_failed` |
| | claude_failed / failed / dead / timed_out / cancelled | `claude_failed` |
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
| pr_update | drafted findings still pending (even on a closed PR) | `pr_pending_findings` (never suppressed) |
| | head work on a closed PR (comments still count) | SUPPRESS `pr_closed` |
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
| | dependency unchanged (whoever must act) | DEFER `reminder_dependency_unchanged` until the deadline |
| decision_answer | mapping matched but the card does not already store exactly this answer, or it carries custom text | `decision_answer_not_persisted` |
| | a registered mapping matches this exact decision kind + version + answer, the answer is stored, and an active authorization covers it | `decision_mapped_action` (+ `action`) |
| | mapping matched but not authorized | `decision_mapping_unauthorized` |
| | everything else (the default: no mapping is registered) | `decision_agent_session` |
| tooling_sync | success | SUPPRESS `tooling_sync_recorded` |
| | conflict / failed deploy | ESCALATE `tooling_sync_conflict` / `tooling_sync_deploy_failed` |
| | push failure alert (sent only after tooling-sync's own 3 in a row) | ESCALATE `tooling_sync_repeated_failure` |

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

Durable columns (A4, below): `idem_key, generation, item_kind, sha, ev_status, proc_state, claim_token, claim_until, attempts, next_try_at,
deadline, last_error, resolution, resolved_at, state_seq`.

**Migration**: `ensureDispositionLog` runs `CREATE TABLE / INDEX IF NOT EXISTS` on first use, then `ALTER TABLE ADD COLUMN` for each
missing durable column (A1-era tables get them in place). Additive and idempotent; safe from the server and ops/wake-bot.mjs at once (a
"duplicate column" race is ignored). Rows written before A4 have `proc_state NULL`: log only, never processed. The watchdog's table
`disposition_watchdog` is created the same way. Both live in board.db, so the existing board backups carry them.

## Flags

| Variable | Values | Default |
|---|---|---|
| `AB_DISPOSITION` | `off` = global kill switch: nothing computed or logged, legacy routing only | on |
| kill file `disposition.off` next to the board DB (`AB_DISPOSITION_KILL_FILE` overrides the path) | present = the same kill switch, for every process at once (the board server and the ops scripts that wake through `ops/wake-bot.mjs` in their own processes) | absent |
| `AB_DISPOSITION_<FAMILY>` (`CLAUDE_LIFECYCLE`, `CI`, `PR_UPDATE`, `REMINDER`, `DECISION_ANSWER`, `TOOLING_SYNC`, `UNKNOWN`) | `off` / `shadow` / `enforce` | `shadow` |
| kill file `disposition.<family>.off` next to the board DB (e.g. `disposition.ci.off`, lower-case family) | present = that family is `off` (legacy routing) in every process on its next wake, whatever its env value; its open rows are rolled back to legacy (below) | absent |

`enforce` is **inert** in this build: `ENFORCEMENT_HOOKS` is empty, so an enforce family still logs `mode = 'shadow'` (with
`requested_mode = 'enforce'`) and wakes exactly as before. An unknown value is `shadow`, never `enforce`.

## Rollback

**One family** (a confirmed safety regression in one rule family, PRD section 6; no code change, no restart):
`touch /workspace/agent-board-data/disposition.<family>.off` (e.g. `disposition.ci.off`). On its next wake every process (the server and
ops/wake-bot.mjs) treats that family as `off`: nothing is computed or logged for it, and its wakes are exactly the legacy path. Within a
minute the `disposition-queue` poller reconciles the family's open rows (`rollbackFamily`):

- `pending` / `claimed` row whose event the legacy path owns (it delivered it, holds it in wake_outbox as a burst, or skipped it on its own:
  deduped, handled, not ready, a review-push no-op) -> `legacy` (`rolled_back:legacy_delivered` / `rolled_back:legacy_owned:<legacy outcome>`).
  Nothing is lost and nothing is sent twice: in shadow the legacy path decided every event already.
- an `enforced` row the legacy path never delivered -> `legacy_redeliver`, kept open and listed by the watchdog until legacy delivery settles
  it. This cannot occur in this build (no family is enforced); it is there so the first enforcement hook has a tested landing spot.
- a worker mid-claim loses its compare-and-set and changes nothing.

Remove the file to restore shadow for that family; rolled-back rows stay settled, new events start fresh. `AB_DISPOSITION_<FAMILY>=off` does
the same for one process (needs that process's env and a restart for the server).

**Everything**: `touch /workspace/agent-board-data/disposition.off` (or `AB_DISPOSITION=off` for one process): every wake path is exactly
the legacy code with one early return, and the poller rolls back every family's open rows as above. Remove the file to turn shadow logging
back on. The tables can stay (nothing reads them for routing) or be dropped (`DROP TABLE wake_dispositions; DROP TABLE disposition_watchdog`);
they are recreated empty on next use. Reverting the commits is also safe: no other table or column was changed, and the server poller is
the only new runtime caller.

## Durable processing (PRD A4, `src/disposition-queue.ts`)

The pending record is the `wake_dispositions` row itself; no second queue. It reuses the wake outbox's backoff (`OUTBOX_BACKOFF_MS`), the
wake claims' staleness bound (`CLAIM_STALE_MS`), `tx` (BEGIN IMMEDIATE) and the board's poller.

| Piece | How |
|---|---|
| Idempotency key | `idem_key = hash(event id, work item, generation)`. Generation (`generationOf`): PR / CI head SHA, reminder episode (`firstWokenAt`), decision card version; Claude / boxq runs carry the launch id in the item key. |
| Admission (`admitLifecycle`) | `stale` when the event's generation differs from the current one (an older head / episode: out-of-order or late); `duplicate` when its idem_key already has a row (the same event re-sent at a different state; same event at the same state only bumps `seen`); `pending` for DEFER (deadline = `defer_until`), an open SUPPRESS (`reminder_in_progress`) and an ESCALATE the legacy path did not deliver; `escalated` for an ESCALATE it delivered; `done` otherwise. A row of a newer generation marks the item's older open rows `superseded` in the same transaction. |
| Claim (`claimRow`) | one `UPDATE ... WHERE proc_state = 'pending' OR (claimed AND claim_until < now) RETURNING`: atomic across DB handles and processes. Claim lasts `CLAIM_STALE_MS` (5 min). |
| Complete (`completeClaim`) | compare-and-set on claim token + `state_seq` + `proc_state = 'claimed'`. A lost claim (expired and retaken, superseded, rolled back) changes nothing. The settled state commits first; the side effect runs only if that write won. |
| Settle (`settleOf`) | re-reads CURRENT state: newer generation -> `superseded` (no effect); resolved -> `done resolved:<reason>` (no effect); undelivered ESCALATE -> `escalated` once delivered, or at its deadline (effect); DEFER / open SUPPRESS -> stays `pending` until the first deadline (a later defer never moves it out), then `done would_wake:deadline` (effect). In shadow the "effect" is one telemetry event (`disposition.settled`); nothing is sent. |
| Retry | a failure re-pends with 1 / 5 / 15 / 60 min backoff; the 5th failure (`MAX_PROCESS_ATTEMPTS`) is `failed retries_exhausted`. |
| Restart | `reconcileInterrupted`: a claim past `claim_until` (process died between claim and completion) goes back to `pending`, counted as an attempt. Runs at the start of every pass, from any process. |
| Runner | server poller `disposition-queue` every 60 s (its own poller, so it never delays a wake): `processDispositions` (up to 50 due rows) then `runWatchdog`. Every entry point catches everything. |

Open states: `pending`, `claimed`, `legacy_redeliver`. Settled: `done`, `escalated`, `duplicate`, `stale`, `superseded`, `legacy`, `failed`.

## Watchdog

`runWatchdog` finds overdue work whether or not any wake was suppressed: disposition rows past their deadline (`deferred_overdue`,
`pending_overdue`, 5 min grace), claims never completed (`claim_stale`; wake dedup keys left `claimed` past 5 min: `wake_claim_stale`;
wake_outbox rows left `sending` / `acked`: `outbox_unfinished`), `retries_exhausted` (last 24 h), `legacy_redeliver`, Claude runs still
`running` with no result past `JOB_MAX_MS` (3 h) and work jobs with no exit code past it (`run_past_deadline`), claude-launch queue
entries older than 2 h (`queue_past_deadline`).

Recorded in `disposition_watchdog` (one row per finding, first / last seen) plus one telemetry event per new finding
(`disposition.overdue`); exposed as `disposition.overdue` in `GET /api/telemetry/health`, with the flags, `enforcement_active` and open /
24 h row counts per family and `proc_state`. **It sends no wake and no notice in shadow**: it alerts (one notice per finding) only for a
family in `enforcementActive()` = requested `enforce` AND present in `ENFORCEMENT_HOOKS`, which is empty.

## Telemetry (PRD section 5)

Each new `wake_dispositions` row is also one event in the telemetry `events` table (the table the hourly export and snapshots carry):
`source 'disposition'`, `kind 'wake.disposition'`, `outcome` = disposition, `trigger` = task, `bot`, `pr`, `sha`, `correlation_id` = event id,
`value_kind 'estimated'`, metrics `avoids_wake`, `woke`, `would_avoid` (an estimate, never measured cost), meta `family, reason,
policy_version, event_id, work_item_id, state_version, mode, requested_mode, legacy, proc_state, generation, row_id`. Also
`disposition.settled`, `disposition.rollback`, `disposition.overdue`. Ids, codes and versions only. `event_uid` is deterministic, so a
re-sent event is not counted twice.

## Safety

Every shadow entry point catches everything: a crash, a locked DB or an unwritable table is one console line and the wake goes on
unchanged (`test/disposition-shadow.test.ts` "SHADOW CHANGES NOTHING" injects a failure at each seam and compares the webhook payloads
byte for byte). Cost per wake: two indexed reads per item before the send; the rest (cached feed / board doc parse, memoized per wake call,
small file reads) after it. No git, network or subprocess.

## Replay (PRD section 6 step 1)

`npm run replay:disposition -- --db <board.db snapshot> --hourly <hourly export dir> [--since ISO] [--until ISO] [--export-through YYYY-MM-DDTHH]
[--baseline-export-through YYYY-MM-DDTHH] [--write <report.md> | --json | --explain <wake ids>]`
(`scripts/disposition-replay.mjs`, `src/disposition-replay.ts`). Read-only and offline: it opens the snapshot read-only (and refuses the live
`agent-board-data/board.db`), reads the NDJSON export, and writes only the report. No new flag, table or runtime caller; the live shadow is unchanged.

- **Events**: every delivered `wake_outbox` row in the range, one event per item, built with the live `eventOf`. The cleared payload's status is
  recovered the way `shadowStatus` reads it: tooling-sync problem from the item key, CI result and Claude status from the target label.
- **State as of the event**, never the snapshot's current state where history exists: work-ledger transitions, PR commits / closes
  (`ticket_events`), CI check edges and Claude completions (telemetry), QA records, ci_diagnoses, wake targets, all cut at the event time. The
  live adapter's `claudeItemDone` looks at pushes after the wake; the replay never does, or a turn's own push would predict its own suppression.
- **CI edges**: `ci_begins` mostly carry GitHub's `startedAt`, but `ci_completes` is stamped when pr-watch first SAW the completion
  (`value_kind: measured`, no GitHub time). A begun check whose only completion is a measured one after the event may already have finished:
  required-pending is unknown (tried both ways), not true (`requiredPendingAsOf`). Reading it as true produced the first run's ten ci DEFERs.
- **Unproven facts** (only current state or nothing could give them: drafted findings, review requests, threads, approvals, ledger leases, Claude
  result text) stay null in the strict prediction and are tried with their plausible values; a suppression that some value flips is
  `unverifiable`, never proof.
- **Outcome**: write events (board mutations, pushes, commits, Claude dispatches, php-check requests, QA records) of the woken turn and its
  subagents after delivery (`lifecycle.wake_begins` and `turn_attribution.wake_id`), plus the turn's own changed flags when it began at the wake.
  Predicted SUPPRESS / DEFER + the turn acted = **false-suppression candidate**. No turn linked = unverifiable. `say`, `notify`, `done` and the
  `completion.recorded` / `notice.suppressed` rows the same `ab say` / `ab done` call writes are marked statements only (still acted);
  `handoff` counts as a write.
- **Cost**: turn_attribution provider-reported cents per turn tree, counted once, only for turns whose every linked wake is avoidable (upper
  bound: any); Claude Code's own estimate apart. An estimate, never a saving. Dedup follows docs/telemetry.md.
- Report: `docs/disposition-replay-2026-12-25.md`. Tests: `test/disposition-replay.test.ts`.

## Limits

- The legacy review-push watcher cannot tell "compared, changed" from "could not compare" (`noopReviewPush` returns null for both), so
  woken pushes log `pr_comparison_unknown`; only its skips carry a proof.
- `ci.failureClass` comes only from recorded `ci_diagnoses`; most failures have none and log `ci_failure_unknown` (ESCALATE). That is the
  rule as written and is what the shadow numbers should show before enforcing.
- PR / CI facts come from the board's cached feed (`ui_feed`), as fresh as its last refresh; a PR absent from it is `unknown_state`.
- A reminder's first evaluation has no earlier dependency hash to compare, so it logs `unknown_state`; later ones compare against the
  previous row's `dep_version`.
- Items cut from a held wake before it leaves (some, not all, handled) keep `woke = NULL`.
- A4 in shadow: the processor settles rows and records would-be wakes; it never wakes, because the legacy path already decided each event.
  The `legacy_redeliver` path has no redelivery driver yet (it needs the stored payload an enforced suppression would keep); it is reported,
  not lost.
- Generation is a head SHA / episode / version compare, not a total order: an event about a *different* head than the board's current one
  is stale, which is right for heads (only the newest matters) but cannot tell "older" from "newer than the cached feed". The feed refreshes
  every few minutes; until it does, a callback for a head newer than the feed is logged `stale` (shadow only; the legacy wake is unaffected).
- Rollback is per family, not per reason code; one rule's regression turns off its whole family.
- `disposition.settled` / `wake.disposition` telemetry is written only where `TELEMETRY_DB` is set (the board server); the ops scripts'
  wake-bot.mjs rows are in board.db either way.
