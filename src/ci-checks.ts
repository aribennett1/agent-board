import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// The one reading of a PR head's checks for every script that watches CI (src/pr-watch.ts, src/work-ledger.ts reconcile; ops/ci-wait keeps the same
// human-gate list through AB_HUMAN_GATES). Pure except loadCiPatterns, which reads the shared pattern file once.
// - A human gate is a commit status that stays PENDING until people act (rows-backend's `review-gate` waits on approvals). It is not CI: counting it
//   as "still running" held every new failure on rows-backend#1820 forever (test failed at 2966aca, 5:15 PM ET Dec 10 2026; nobody was woken and
//   Eric found it himself at 10:16 PM ET).
// - classifyFailure: infra (the runner, the network, a cancel or timeout: retry, never a code change) vs code, with a deterministic category
//   (pint, phpstan, test, coverage, import) when the log shows one. Patterns live in eric-skills hooks/bin/ci-patterns.json, shared with
//   hooks/bin/_lib.py classify_ci_log, so the board and rerun-ci never disagree. No pattern file: everything is code (Engineer looks).

type Json = Record<string, any>;

export const HUMAN_GATES = (env: string | undefined = process.env.AB_HUMAN_GATES): Set<string> =>
  new Set((env ?? 'review-gate').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

export const contextsOf = (data: Json): Json[] => data?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
const nameOf = (c: Json): string => String(c?.__typename === 'StatusContext' ? c.context : c?.name ?? '');
export const isHumanGate = (c: Json, gates = HUMAN_GATES()): boolean => gates.has(nameOf(c).toLowerCase());

/** A check (not a human gate) at the head that has not finished. */
export const isRunning = (c: Json): boolean =>
  (c?.__typename === 'CheckRun' && !!c.status && c.status !== 'COMPLETED') || (c?.__typename === 'StatusContext' && (c.state === 'PENDING' || c.state === 'EXPECTED'));
/** Only queued: no runner has taken it yet. */
export const isQueued = (c: Json): boolean => c?.__typename === 'CheckRun' && ['QUEUED', 'WAITING', 'PENDING', 'REQUESTED'].includes(String(c.status ?? ''));

/** Running for real: started and not finished. A check still QUEUED (or waiting, pending or requested) has no runner yet and never holds a known failure (rows-backend#2025: Run 5 failed 9:47 PM, `test` sat QUEUED since 9:44 PM). */
export const isActivelyRunning = (c: Json): boolean => isRunning(c) && !isQueued(c);

/** How long CI that is still running may hold a failure we already know about, counted from when it was first seen; a hung IN_PROGRESS check cannot hold it longer. */
export const CI_HOLD_CAP_MS = 20 * 60_000;

/** Whether checks are still running at the head that should hold a new failure: started ones only (queued checks and any CANCELLED check, which is COMPLETED, never do). */
export function checksRunning(data: Json, gates = HUMAN_GATES()): boolean {
  return contextsOf(data).some((c) => !isHumanGate(c, gates) && isActivelyRunning(c));
}

const PASSED_RUN = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** Real failures. CANCELLED is not one of them on its own: see failedAtHead. */
export const FAILED_RUN = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
export const FAILED_STATUS = new Set(['FAILURE', 'ERROR']);
export const isPassed = (c: Json): boolean => (c?.__typename === 'StatusContext' ? c.state === 'SUCCESS' : c?.status === 'COMPLETED' && PASSED_RUN.has(String(c.conclusion ?? '')));
export const isFailed = (c: Json): boolean => (c?.__typename === 'StatusContext' ? FAILED_STATUS.has(String(c.state)) : FAILED_RUN.has(String(c?.conclusion ?? '')));
export const isCancelled = (c: Json): boolean => c?.__typename === 'CheckRun' && c.status === 'COMPLETED' && c.conclusion === 'CANCELLED';

/**
 * A CANCELLED check replaced by a newer run of the same check on the same head, where that newer run passed or is still running, is not a
 * failure (rows-backend#2122, Dec 15 2026: job 152628643794 `test` was cancelled about 4 minutes in, a newer run passed `test` at e295ef7,
 * and the board still filed it as infra_check waiting on infra_escalation).
 */
export function supersededCancel(c: Json, cs: Json[]): boolean {
  if (!isCancelled(c)) return false;
  const started = (x: Json) => Date.parse(x?.startedAt ?? '') || 0;
  return cs.some((o) => o !== c && o?.__typename === 'CheckRun' && nameOf(o) === nameOf(c) && started(o) > started(c)
    && (isPassed(o) || (o.status !== 'COMPLETED')));
}

/**
 * A check run that a rerun replaced: another attempt of the same check in the same Actions run (same run id in detailsUrl; a rerun keeps the run
 * id and gives the job a new id) started later. GitHub's rollup can list both attempts, and only the newest one counts, never the first. Two
 * same-named checks from different runs (two workflows, or a newer push) are left alone; supersededCancel covers a newer run.
 * Eric's draft rows-backend#2897 (Dec 30 2026, board idea 113): `test` timed out, the board reran run 52795815844, and the rerun passed.
 *
 * @example
 * ```ts
 * import { failedAtHead, latestAttempts, rerunReplaced } from './ci-checks.ts'
 * const job = (conclusion: string | null, job: number, startedAt: string) => ({ __typename: 'CheckRun', name: 'test', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/52795815844/job/${job}` })
 * const first = job('FAILURE', 1, '2026-12-30T17:00:00Z'), rerun = job('SUCCESS', 2, '2026-12-30T17:29:40Z')
 * assert.equal(rerunReplaced(first, [first, rerun]), true)
 * assert.deepEqual(latestAttempts([first, rerun]), [rerun])
 * assert.equal(failedAtHead([first, rerun]).length, 0)
 * const other = { ...first, detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/1/job/3' }
 * assert.equal(rerunReplaced(other, [other, rerun]), false)
 * ```
 */
export function rerunReplaced(c: Json, cs: Json[]): boolean {
  if (c?.__typename !== 'CheckRun') return false;
  const run = runIdOf(String(c.detailsUrl ?? ''));
  if (!run) return false;
  const started = (x: Json) => Date.parse(x?.startedAt ?? '') || 0;
  return cs.some((o) => o !== c && o?.__typename === 'CheckRun' && nameOf(o) === nameOf(c) && runIdOf(String(o.detailsUrl ?? '')) === run && started(o) > started(c));
}
/**
 * The checks at the head without the attempts a rerun replaced (rerunReplaced): each check's newest attempt.
 *
 * @example
 * ```ts
 * import { latestAttempts } from './ci-checks.ts'
 * const job = (name: string, conclusion: string, run: number, job: number) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, startedAt: `2026-12-30T17:0${job}:00Z`, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${run}/job/${job}` })
 * const cs = [job('test', 'CANCELLED', 7, 1), job('lint', 'SUCCESS', 8, 2), job('test', 'SUCCESS', 7, 3)]
 * assert.deepEqual(latestAttempts(cs).map((c) => c.name + ':' + c.conclusion), ['lint:SUCCESS', 'test:SUCCESS'])
 * ```
 */
export const latestAttempts = (cs: Json[]): Json[] => cs.filter((c) => !rerunReplaced(c, cs));
/**
 * The newest attempt of one check at the head (a CheckRun name or a StatusContext context), or undefined when it is not reported.
 *
 * @example
 * ```ts
 * import { checkNamed } from './ci-checks.ts'
 * const url = (job: number) => `https://github.com/ROWSHR/rows-backend/actions/runs/52795815844/job/${job}`
 * const cs = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-30T17:00:00Z', detailsUrl: url(1) },
 *   { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-30T17:29:40Z', detailsUrl: url(2) }]
 * assert.equal(checkNamed(cs, 'test')?.conclusion, 'SUCCESS')
 * assert.equal(checkNamed(cs, 'lint'), undefined)
 * ```
 */
export const checkNamed = (cs: Json[], name: string): Json | undefined => latestAttempts(cs).find((c) => nameOf(c) === name);

/**
 * The checks at the head that count as failed. contextsOf reads only the head commit, so a run a newer push cancelled is never here.
 * A CANCELLED check is a fail-fast sibling while a real failure exists at the head (left out: the real one is the item); with none it is
 * a failure of its own (a job that hit its timeout-minutes, a runner cancel), which classifyFailure calls infra and the ledger reruns.
 * rows-backend#2361 (Eric, Engineer chat t768u, Dec 13 2026 11:23 AM ET: "We should be dealing with canceled tests"): Flaky Test Check
 * (Run 8) hit the 30-minute timeout and ended CANCELLED next to 14 green checks; leaving CANCELLED out stuck the PR in checks_missing.
 * Only each check's newest attempt is read (latestAttempts): a first attempt that failed before its rerun passed is no failure.
 *
 * @example
 * ```ts
 * import { failedAtHead } from './ci-checks.ts'
 * const run = (name: string, conclusion: string, job: number) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, startedAt: `2026-12-30T17:0${job}:00Z`, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/7/job/${job}` })
 * assert.deepEqual(failedAtHead([run('test', 'FAILURE', 1), run('lint', 'CANCELLED', 2)]).map((c) => c.name), ['test'])
 * assert.deepEqual(failedAtHead([run('lint', 'CANCELLED', 2)]).map((c) => c.name), ['lint'])
 * assert.deepEqual(failedAtHead([run('test', 'FAILURE', 1), run('test', 'SUCCESS', 3)]), [])
 * ```
 */
export function failedAtHead(all: Json[]): Json[] {
  const cs = latestAttempts(all);
  const real = cs.filter(isFailed);
  return real.length ? real : cs.filter((c) => isCancelled(c) && !supersededCancel(c, cs));
}

/**
 * The CI picture at the head: every check that is not a human gate, each at its newest attempt (latestAttempts).
 *
 * @example
 * ```ts
 * import { ciState } from './ci-checks.ts'
 * const run = (conclusion: string | null, job: number) => ({ __typename: 'CheckRun', name: 'test', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt: `2026-12-30T17:0${job}:00Z`, detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/7/job/${job}` })
 * const data = (...nodes: object[]) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] } })
 * assert.deepEqual(ciState(data(run('FAILURE', 1), run(null, 2))).running, ['test'])
 * assert.equal(ciState(data(run('FAILURE', 1), run(null, 2))).failed.length, 0)
 * assert.equal(ciState(data(run('FAILURE', 1), run('SUCCESS', 2))).green, true)
 * ```
 */
export function ciState(data: Json, gates = HUMAN_GATES()): { failed: { name: string; conclusion: string; url: string }[]; running: string[]; /** running without the queued ones: the checks that can hold a failure (isActivelyRunning) */ active: string[]; queuedOnly: boolean; green: boolean; total: number } {
  const cs = latestAttempts(contextsOf(data).filter((c) => !isHumanGate(c, gates)));
  const failed = failedAtHead(cs).map((c) => ({ name: nameOf(c), conclusion: String(c.conclusion ?? c.state ?? ''), url: String(c.detailsUrl ?? c.targetUrl ?? '') }));
  const running = cs.filter(isRunning).map(nameOf);
  const queuedOnly = running.length > 0 && cs.filter(isRunning).every(isQueued);
  const active = cs.filter(isActivelyRunning).map(nameOf);
  return { failed, running, active, queuedOnly, green: cs.length > 0 && cs.every(isPassed), total: cs.length };
}

export type FailureClass = 'infra' | 'code';
export type FailureCategory = 'pint' | 'phpstan' | 'test' | 'coverage' | 'import' | 'infra' | 'unknown';
/** A hang we have seen before and know a rerun clears (eric-skills hooks/bin/ci-patterns.json known_hangs). */
export type KnownHang = { name: string; check: string; test: string; runner?: string };
type Patterns = { platform: string[]; real: string[]; categories: Record<string, string[]>; known_hangs?: KnownHang[] };
export const DEFAULT_PATTERNS_FILE = '/workspace/eric-skills/hooks/bin/ci-patterns.json';
let cached: { file: string; p: Patterns | null } | null = null;
export function loadCiPatterns(file = process.env.AB_CI_PATTERNS || DEFAULT_PATTERNS_FILE): Patterns | null {
  if (cached?.file === file) return cached.p;
  let p: Patterns | null = null;
  try { p = JSON.parse(readFileSync(file, 'utf8')); } catch { p = null; }
  cached = { file, p };
  return p;
}
export const _resetCiPatterns = () => { cached = null; };

/**
 * The known signature a timed-out job matches, or null: the check's name, the test named as the likely hung one (never a test merely listed in
 * the log tail), and the runner when the log names one (Eric, Dec 23 2026).
 */
export function knownHang(check: string, hang: string, log: string | null, patterns = loadCiPatterns()): KnownHang | null {
  if (!hang.startsWith('likely hung test: ')) return null;
  const runner = /Runner name: '?([^'\n\r]+)/.exec(log ?? '')?.[1]?.trim();
  return (patterns?.known_hangs ?? []).find((k) => new RegExp(k.check, 'i').test(check) && new RegExp(k.test, 'i').test(hang) && (!k.runner || !runner || runner === k.runner)) ?? null;
}

/** Conclusions that are the platform's, never the code's. */
const INFRA_CONCLUSIONS = new Set(['CANCELLED', 'TIMED_OUT', 'STARTUP_FAILURE', 'STALE', 'ERROR']);

export function classifyFailure(f: { conclusion?: string; log?: string | null }, patterns = loadCiPatterns()): { cls: FailureClass; category: FailureCategory; rule: string } {
  const conclusion = String(f.conclusion ?? '').toUpperCase();
  if (INFRA_CONCLUSIONS.has(conclusion)) return { cls: 'infra', category: 'infra', rule: `conclusion:${conclusion.toLowerCase()}` };
  const log = String(f.log ?? '');
  if (!patterns || !log) return { cls: 'code', category: 'unknown', rule: patterns ? 'no_log' : 'no_patterns' };
  const hit = (ps: string[]) => ps.find((p) => new RegExp(p, 'i').test(log));
  for (const [cat, ps] of Object.entries(patterns.categories ?? {})) { const h = hit(ps); if (h) return { cls: 'code', category: cat as FailureCategory, rule: `${cat}:${h}` }; }
  const real = hit(patterns.real ?? []);
  if (real) return { cls: 'code', category: 'test', rule: `real:${real}` };
  const plat = hit(patterns.platform ?? []);
  if (plat) return { cls: 'infra', category: 'infra', rule: `platform:${plat}` };
  return { cls: 'code', category: 'unknown', rule: 'unmatched' };
}

/**
 * Same failure, same fingerprint: the class and rule that matched (never the run id or sha), so one cause on many PRs is one escalation. A code
 * failure also keys on its check; an infra failure keys on its cause alone, so one platform outage across matrix jobs ("Flaky Test Check (Run 1)"
 * ... "(Run 10)") and PRs is one cause (Docker Hub pull failures on #1838, #2095, #2446 and #2103, Dec 16 2026 3:27-3:53 PM ET).
 */
export const failureFingerprint = (check: string, c: { cls: string; rule: string }): string =>
  createHash('sha256').update(`${c.cls === 'infra' ? '' : check}\u0000${c.cls}\u0000${c.rule}`).digest('hex').slice(0, 12);

/** The Actions run id in a check's details URL (…/actions/runs/<id>/job/<job>). */
export const runIdOf = (url: string): string | null => /\/actions\/runs\/(\d+)/.exec(url)?.[1] ?? null;
