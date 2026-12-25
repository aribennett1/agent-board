// decideDisposition (src/disposition.ts), PRD Workstream A2: one table row per rule, plus the unknown / ambiguous cases. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideBatch, decideDisposition, DEFAULT_POLICY, familyOf, REASONS, type DispositionEvent, type DispositionPolicy, type DispositionState } from '../src/disposition.ts';

const AT = '2026-12-25T12:00:00.000Z';
const SHA = 'a'.repeat(40), NEW = 'b'.repeat(40);
const ev = (x: Partial<DispositionEvent>): DispositionEvent => ({ id: 'e', event: null, task: 't', bot: 'engineer', at: AT, workItemId: null, itemKind: null, pr: null, sha: null, status: null, ...x });

const claudeEv = (status: string) => ev({ event: 'claude_code.result', task: 'claude-launch', workItemId: 'claude:r1', itemKind: 'claude_code', pr: 'rows-backend#7', status });
const okResult = { status: 'ok', exitCode: 0, isError: false, blocked: false, hasResultText: true, commits: 1 };
const claude = (x: Partial<NonNullable<DispositionState['claude']>> = {}): DispositionState => ({ claude: { resultFile: 'present', result: okResult, running: false, workLanded: null, ...x } });

const ciEv = (status: string | null, x: Partial<DispositionEvent> = {}) => ev({ event: 'ci.result', task: 'ci-wait', workItemId: 'ci:rows-backend#7', itemKind: 'ci_result', pr: 'rows-backend#7', sha: SHA, status, ...x });
const ci = (x: Partial<NonNullable<DispositionState['ci']>> = {}): DispositionState => ({ ci: { headSha: SHA, resolved: false, requiredPending: false, approvalsMissing: false, attempts: 0, failureClass: 'code', ...x } });

const pushEv = (x: Partial<DispositionEvent> = {}) => ev({ event: 'pr.review_push', task: 'review-push-watch', bot: 'qa', workItemId: 'pr:rows-backend/7', itemKind: 'review_push', pr: 'rows-backend#7', sha: SHA, ...x });
const commentEv = () => ev({ event: 'pr.watch', task: 'pr-watch', workItemId: 'prc:rows-backend/7:123', itemKind: 'comment', pr: 'rows-backend#7' });
const pr = (x: Partial<NonNullable<DispositionState['pr']>> = {}): DispositionState => ({ pr: { headSha: SHA, open: true, noop: null, coveredAtEventHead: false, coveredAtNewestHead: false, pendingFindings: 0, reviewObligation: null, commentAnswered: null, ...x } });

const remEv = (at = AT) => ev({ event: 'bot.rewake', task: 'rewake', workItemId: 'chk:rows-backend/7:test', itemKind: 'failed_check', pr: 'rows-backend#7', at });
const rem = (x: Partial<NonNullable<DispositionState['reminder']>> = {}): DispositionState => ({ reminder: { targetState: 'waiting', inProgress: null, externalWait: 'work_waiting:ci_running', dependency: 'd1', dependencyBefore: 'd1', firstWokenAt: '2026-12-25T11:30:00.000Z', retries: 0, ...x } });

const decEv = (answer: string | null = 'approve') => ev({ event: 'decision.answered', task: 'forward', workItemId: 'decision:card-1', itemKind: 'decision', status: answer });
const stored = { kind: 'merge_ok', version: '2', answerPersisted: true, freeText: false };
const mapped: DispositionPolicy = { ...DEFAULT_POLICY, decisionMappings: [{ decisionKind: 'merge_ok', version: '2', answer: 'approve', action: 'merge_pr' }] };

const toolEv = (problem: string) => ev({ event: 'tooling_sync.alert', task: 'tooling-sync', bot: 'grok bot', workItemId: 'failure:tooling-sync/agent-board/' + problem, itemKind: 'tooling_sync', status: problem });

type Row = [name: string, e: DispositionEvent, s: DispositionState | null, expect: [string, string], policy?: DispositionPolicy];
const TABLE: Row[] = [
  // unknown / ambiguous input -> the legacy wake (EXECUTE, unknown_*)
  ['unknown family wakes as today', ev({ event: 'resource.alert', task: 'resource-watch', workItemId: 'resource:cpu' }), {}, ['EXECUTE', 'unknown_family']],
  ['no state at all', ciEv('failed'), null, ['EXECUTE', 'unknown_state']],
  ['state that could not be read', ciEv('failed'), { unknown: ['state'] }, ['EXECUTE', 'unknown_state']],
  ['family block missing', ciEv('failed'), {}, ['EXECUTE', 'unknown_state']],
  ['unknown claude status', claudeEv('weird'), claude(), ['EXECUTE', 'unknown_status']],
  ['unknown ci result', ciEv('neutral-ish'), ci(), ['EXECUTE', 'unknown_status']],
  ['unknown tooling problem', toolEv('mystery'), { tooling: { consecutiveFailures: 0 } }, ['EXECUTE', 'unknown_status']],
  // coalesced batches: an unchanged, already-delivered item makes no follow-up wake
  ['unchanged batch item already delivered', pushEv(), { ...pr(), deliveredUnchanged: true }, ['SUPPRESS', 'batch_unchanged']],
  // claude_lifecycle
  ['completion: missing result.json escalates', claudeEv('finished'), claude({ resultFile: 'missing', result: undefined }), ['ESCALATE', 'completion_result_missing']],
  ['completion: malformed result.json escalates', claudeEv('finished'), claude({ resultFile: 'malformed', result: undefined }), ['ESCALATE', 'completion_result_malformed']],
  ['completion: exit code 0 without a structured outcome is ambiguous', claudeEv('finished'), claude({ result: { ...okResult, status: null } }), ['ESCALATE', 'completion_result_ambiguous']],
  ['completion: exit 0 + status ok but no reported result is ambiguous', claudeEv('finished'), claude({ result: { ...okResult, hasResultText: false } }), ['ESCALATE', 'completion_result_ambiguous']],
  ['completion: reported error is ambiguous, never success', claudeEv('finished'), claude({ result: { ...okResult, isError: null } }), ['ESCALATE', 'completion_result_ambiguous']],
  ['completion: uncommitted work left is the bot\'s to finish', claudeEv('finished'), claude({ result: { ...okResult, blocked: true } }), ['EXECUTE', 'completion_blocked']],
  ['completion: clean success whose work already landed', claudeEv('finished'), claude({ workLanded: 'pushed' }), ['SUPPRESS', 'completion_work_landed']],
  ['completion: clean success still needs the bot\'s judgment', claudeEv('finished'), claude(), ['EXECUTE', 'completion_needs_review']],
  ['claude failed', claudeEv('claude_failed'), claude({ resultFile: 'missing', result: undefined }), ['EXECUTE', 'claude_failed']],
  ['claude stuck while still running: an exceeded deadline escalates', claudeEv('stuck'), claude({ resultFile: 'missing', result: undefined, running: true }), ['ESCALATE', 'claude_stuck']],
  ['claude launch failure escalates', claudeEv('launch_failed'), claude({ resultFile: 'present', result: { ...okResult, status: 'launch_failed' } }), ['ESCALATE', 'claude_launch_failed']],
  ['claude queue / progress is recorded without a wake', claudeEv('queued'), claude({ resultFile: 'missing', result: undefined, running: null }), ['SUPPRESS', 'claude_progress_recorded']],
  ['claude stuck but the run has since ended', claudeEv('stuck'), claude(), ['SUPPRESS', 'claude_stuck_superseded']],
  ['boxq exit 0 is not business success', ev({ event: 'boxq.done', task: 'boxq', workItemId: 'boxq:j1', status: '0' }), {}, ['EXECUTE', 'job_exit_code_not_success']],
  ['boxq non-zero exit', ev({ event: 'boxq.done', task: 'boxq', workItemId: 'boxq:j1', status: '2' }), {}, ['EXECUTE', 'job_failed']],
  // ci
  ['ci: changed head escalates', ciEv('failed'), ci({ headSha: NEW }), ['ESCALATE', 'ci_head_changed']],
  ['ci: unknown failure escalates', ciEv('failed'), ci({ failureClass: 'unknown' }), ['ESCALATE', 'ci_failure_unknown']],
  ['ci: timeout is an unknown failure', ciEv('timed_out'), ci(), ['ESCALATE', 'ci_failure_unknown']],
  ['ci: exhausted retries escalate', ciEv('failed'), ci({ attempts: 3 }), ['ESCALATE', 'ci_retries_exhausted']],
  ['ci: known failure goes to the bot', ciEv('failed'), ci(), ['EXECUTE', 'ci_failure_known']],
  ['ci: failure already resolved', ev({ task: 'pr-watch', event: 'pr.watch', workItemId: 'chk:rows-backend/7:test', itemKind: 'failed_check', pr: 'rows-backend#7', sha: SHA }), ci({ resolved: true }), ['SUPPRESS', 'ci_already_resolved']],
  ['ci: chk item is a failure whatever its state string', ev({ task: 'pr-watch', workItemId: 'chk:rows-backend/7:test', itemKind: 'failed_check', pr: 'rows-backend#7', sha: SHA, status: 'fp:abc' }), ci(), ['EXECUTE', 'ci_failure_known']],
  ['ci: unknown head', ciEv('failed'), ci({ headSha: null }), ['EXECUTE', 'unknown_state']],
  ['ci: green never bypasses a pending required check', ciEv('green'), ci({ requiredPending: true }), ['DEFER', 'ci_required_checks_pending']],
  ['ci: green never bypasses a missing approval', ciEv('green'), ci({ approvalsMissing: true }), ['EXECUTE', 'ci_green_approval_required']],
  ['ci: green with gates clear is still delivered', ciEv('green'), ci(), ['EXECUTE', 'ci_green']],
  ['ci: green on a changed head escalates', ciEv('green'), ci({ headSha: NEW }), ['ESCALATE', 'ci_head_changed']],
  ['ci: pending defers', ciEv('pending'), ci(), ['DEFER', 'ci_pending']],
  // pr_update
  ['pr: proven no-op suppresses', pushEv(), pr({ noop: 'same_tree' }), ['SUPPRESS', 'pr_noop_proven']],
  ['pr: unknown comparison wakes QA', pushEv(), pr({ noop: null }), ['EXECUTE', 'pr_comparison_unknown']],
  ['pr: compared and changed', pushEv(), pr({ noop: 'none' }), ['EXECUTE', 'pr_actionable_change']],
  ['pr: QA already covered this head', pushEv(), pr({ coveredAtEventHead: true }), ['SUPPRESS', 'pr_already_covered']],
  ['pr: pending findings are never dropped, even on a no-op', pushEv(), pr({ noop: 'same_tree', pendingFindings: 2 }), ['EXECUTE', 'pr_pending_findings']],
  ['pr: an older head never drops the newest one', pushEv({ sha: SHA }), pr({ headSha: NEW, coveredAtNewestHead: false, noop: 'same_tree' }), ['EXECUTE', 'pr_newest_head']],
  ['pr: older head moot when the newest is covered', pushEv({ sha: SHA }), pr({ headSha: NEW, coveredAtNewestHead: true }), ['SUPPRESS', 'pr_already_covered']],
  ['pr: review obligation on a newly opened PR', pushEv({ event: 'pr.opened', task: 'pr-opened-watch' }), pr({ reviewObligation: true, noop: 'same_tree' }), ['EXECUTE', 'pr_review_obligation']],
  ['pr: review obligation when nothing is proven', pushEv(), pr({ reviewObligation: true }), ['EXECUTE', 'pr_review_obligation']],
  ['pr: closed PR, head work is moot', pushEv(), pr({ open: false }), ['SUPPRESS', 'pr_closed']],
  ['pr: pending findings are preserved even on a closed PR', pushEv(), pr({ open: false, pendingFindings: 1 }), ['EXECUTE', 'pr_pending_findings']],
  ['pr: comment answered', commentEv(), pr({ commentAnswered: true }), ['SUPPRESS', 'pr_comment_answered']],
  ['pr: comment open', commentEv(), pr({ commentAnswered: null }), ['EXECUTE', 'pr_comment_open']],
  ['pr: comment on a closed PR still wants an answer', commentEv(), pr({ open: false }), ['EXECUTE', 'pr_comment_open']],
  ['pr: approval gate never suppressed by state', ev({ task: 'pr-watch', workItemId: 'blk:rows-backend/7:missing_approvals:x', itemKind: 'missing_approvals', pr: 'rows-backend#7' }), pr({ noop: 'same_tree' }), ['EXECUTE', 'pr_gate_open']],
  ['pr: unknown head', pushEv(), pr({ headSha: null }), ['EXECUTE', 'pr_comparison_unknown']],
  // reminder
  ['reminder: resolved item', remEv(), rem({ targetState: 'acted' }), ['SUPPRESS', 'reminder_resolved']],
  ['reminder: already being handled', remEv(), rem({ inProgress: true }), ['SUPPRESS', 'reminder_in_progress']],
  ['reminder: dependency unchanged, no escalation due: defer to the deadline', remEv(), rem(), ['DEFER', 'reminder_dependency_unchanged']],
  ['reminder: actionable change wakes', remEv(), rem({ dependency: 'd2' }), ['EXECUTE', 'reminder_actionable_change']],
  ['reminder: deadline reached wakes', remEv('2026-12-25T12:31:00.000Z'), rem(), ['EXECUTE', 'reminder_deadline_reached']],
  ['reminder: deadline reached after the last try escalates', remEv('2026-12-25T12:31:00.000Z'), rem({ retries: 1 }), ['ESCALATE', 'reminder_escalation_due']],
  ['reminder: escalation due before the deadline', remEv(), rem({ retries: 1 }), ['ESCALATE', 'reminder_escalation_due']],
  ['reminder: dependency unchanged defers whoever must act (PRD A2 has no outside-wait condition)', remEv(), rem({ externalWait: null }), ['DEFER', 'reminder_dependency_unchanged']],
  ['reminder: no previous dependency to compare', remEv(), rem({ dependencyBefore: null }), ['EXECUTE', 'unknown_state']],
  ['reminder: no wake target (no durable deadline)', remEv(), rem({ firstWokenAt: null }), ['EXECUTE', 'unknown_state']],
  // decision_answer
  ['decision: no mapping registered: scoped agent session', decEv(), { decision: { kind: null, version: null, authorized: false } }, ['EXECUTE', 'decision_agent_session']],
  ['decision: exact registered + authorized mapping on a persisted answer', decEv(), { decision: { ...stored, authorized: true } }, ['EXECUTE', 'decision_mapped_action'], mapped],
  ['decision: mapping matched but not authorized', decEv(), { decision: { ...stored, authorized: false } }, ['EXECUTE', 'decision_mapping_unauthorized'], mapped],
  ['decision: answer not persisted yet never runs the mapping', decEv(), { decision: { ...stored, authorized: true, answerPersisted: false } }, ['EXECUTE', 'decision_answer_not_persisted'], mapped],
  ['decision: free text never runs the mapping', decEv(), { decision: { ...stored, authorized: true, freeText: true } }, ['EXECUTE', 'decision_answer_not_persisted'], mapped],
  ['decision: other version never maps', decEv(), { decision: { kind: 'merge_ok', version: '3', authorized: true } }, ['EXECUTE', 'decision_agent_session'], mapped],
  ['decision: other answer never maps', decEv('reject'), { decision: { kind: 'merge_ok', version: '2', authorized: true } }, ['EXECUTE', 'decision_agent_session'], mapped],
  ['decision: Eric\'s answer is never suppressed as a duplicate', decEv(), { deliveredUnchanged: true, decision: { kind: null, version: null, authorized: false } }, ['EXECUTE', 'decision_agent_session']],
  // tooling_sync
  ['tooling: success recorded without a wake', toolEv('success'), { tooling: { consecutiveFailures: 0 } }, ['SUPPRESS', 'tooling_sync_recorded']],
  ['tooling: conflict escalates', toolEv('conflict'), { tooling: { consecutiveFailures: 0 } }, ['ESCALATE', 'tooling_sync_conflict']],
  ['tooling: repeated push failures escalate', toolEv('push'), { tooling: { consecutiveFailures: 3 } }, ['ESCALATE', 'tooling_sync_repeated_failure']],
  // tooling-sync alerts on push only after its own 3-in-a-row threshold: the alert is the existing escalation, preserved whatever the count reads now
  ['tooling: a push alert escalates even if the count reads lower now', toolEv('push'), { tooling: { consecutiveFailures: 1 } }, ['ESCALATE', 'tooling_sync_repeated_failure']],
  ['tooling: a push alert escalates with the count unknown', toolEv('push'), { tooling: { consecutiveFailures: null } }, ['ESCALATE', 'tooling_sync_repeated_failure']],
  ['tooling: failed deploy escalates', toolEv('deploy'), { tooling: { consecutiveFailures: null } }, ['ESCALATE', 'tooling_sync_deploy_failed']],
];

for (const [name, e, s, [disp, reason], policy] of TABLE) {
  test(`decideDisposition: ${name}`, () => {
    const d = decideDisposition(e, s, policy ?? DEFAULT_POLICY);
    assert.deepEqual([d.disposition, d.reason], [disp, reason]);
    assert.ok((REASONS as readonly string[]).includes(d.reason), 'reason is from the closed list');
    assert.equal(d.eventId, e.id);
    assert.equal(d.workItemId, e.workItemId);
    assert.equal(d.policyVersion, (policy ?? DEFAULT_POLICY).version);
    assert.equal(d.avoidsWake, disp === 'SUPPRESS' || disp === 'DEFER' || reason === 'decision_mapped_action');
    if (disp === 'DEFER') assert.ok(d.deferUntil && Date.parse(d.deferUntil) > Date.parse(e.at), 'a DEFER carries a future deadline');
    else assert.equal(d.deferUntil, null);
  });
}

test('every reason code is reachable from the table (no dead codes in the closed list)', () => {
  const hit = new Set(TABLE.map(([, e, s, , p]) => decideDisposition(e, s, p ?? DEFAULT_POLICY).reason));
  assert.deepEqual(REASONS.filter((r) => !hit.has(r)), []);
});

test('a reminder DEFER carries the durable deadline: first wake + policy deadline, the same on every evaluation', () => {
  const a = decideDisposition(remEv('2026-12-25T11:40:00.000Z'), rem(), DEFAULT_POLICY);
  const b = decideDisposition(remEv('2026-12-25T12:10:00.000Z'), rem(), DEFAULT_POLICY);
  assert.equal(a.deferUntil, '2026-12-25T12:30:00.000Z');
  assert.equal(b.deferUntil, a.deferUntil, 'evaluating later never pushes the deadline out');
});

test('mapped decision carries the registered action and counts as an avoided wake', () => {
  const d = decideDisposition(decEv(), { decision: { ...stored, authorized: true } }, mapped);
  assert.equal(d.action, 'merge_pr');
  assert.equal(d.avoidsWake, true);
});

test('pure and deterministic: same inputs, same output; state version tracks the facts', () => {
  const s = ci();
  assert.deepEqual(decideDisposition(ciEv('failed'), s), decideDisposition(ciEv('failed'), structuredClone(s)));
  assert.notEqual(decideDisposition(ciEv('failed'), ci()).stateVersion, decideDisposition(ciEv('failed'), ci({ attempts: 1 })).stateVersion);
});

test('never throws on garbage: falls back to the legacy wake', () => {
  const bad = { ...ciEv('failed'), workItemId: 42 as unknown as string };
  assert.equal(decideDisposition(bad, { ci: 'nope' } as unknown as DispositionState).disposition, 'EXECUTE');
  assert.equal(decideDisposition(ciEv('failed'), { ci: { get headSha(): string { throw new Error('boom'); } } } as unknown as DispositionState).reason, 'unknown_state');
});

test('familyOf: a re-wake is a reminder whatever its item; keys and events map to their families', () => {
  assert.equal(familyOf(ev({ task: 'rewake', workItemId: 'claude:r1' })), 'reminder');
  assert.equal(familyOf(ev({ task: 'stuck', event: 'bot.stuck' })), 'reminder');
  assert.equal(familyOf(ev({ task: 'work-ledger', workItemId: 'chk:rows-backend/7:lint' })), 'ci');
  assert.equal(familyOf(ev({ task: 'pr-watch', workItemId: 'prc:rows-backend/7:1' })), 'pr_update');
  assert.equal(familyOf(ev({ task: 'notify', event: 'task.answered', workItemId: 'task:t1' })), 'decision_answer');
  assert.equal(familyOf(ev({ task: 'failure-hook', event: 'board.failure', workItemId: 'failure:x' })), 'unknown');
  assert.equal(familyOf(ev({ task: 'board-nudge', event: 'board.nudge', workItemId: 'ticket:t1' })), 'unknown');
});

test('decideBatch: only actionable items are delivered; a batch with none makes no wake', () => {
  const b = decideBatch([
    { ev: pushEv({ id: '1', workItemId: 'pr:rows-backend/7' }), state: pr({ noop: 'same_tree' }) },
    { ev: pushEv({ id: '2', workItemId: 'pr:rows-backend/8', pr: 'rows-backend#8' }), state: pr({ noop: null }) },
    { ev: remEv(), state: rem() },
  ]);
  assert.deepEqual(b.items.map((d) => d.disposition), ['SUPPRESS', 'EXECUTE', 'DEFER']);
  assert.deepEqual(b.deliver, ['pr:rows-backend/8']);
  assert.equal(b.wake, true);
  assert.equal(decideBatch([{ ev: pushEv(), state: { ...pr(), deliveredUnchanged: true } }, { ev: remEv(), state: rem() }]).wake, false);
});
