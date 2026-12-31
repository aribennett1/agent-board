import type { DatabaseSync } from 'node:sqlite';
import { contextsOf, isCancelled, runIdOf } from './ci-checks.ts';
import { errText, ghRun, ghWrite, invalidateGhReads } from './gh.ts';
import { readGithubWrites, syncNotReadyAccess } from './github-writes.ts';
import { handsOffReason } from './not-ready.ts';
import { DEFAULT_BRANCHES } from './my-pr-status.ts';
import { prAuthors } from './pr-authors.ts';
import { isTestRun } from './test-run.ts';

// GB-353. Eric, Dec 31 2026 10:48 AM ET: "The rule is that the board should cancel any PR that is eligible for the label, not that it necessarily even needs
// to have the label. But if it doesn't have the label, it should have the label." rows-backend's workflows do not read the "Not Ready For Tests" label, so a
// PR not based on dev still starts its test runs (#2943, opened 15:42:55Z with the label at 15:42:56Z; Laravel Tests run 52992879135 started anyway).
// - reconcilePrWork (src/work-ledger.ts) calls cancelNotDevTests on each pr-watch read of one of Eric's PRs whose base is not dev (handsOffReason 'not_dev'),
//   right after the label step. Quiet: log lines only, no card, notice or wake.
// - GitHub API use stays bounded: `gh run list --commit` only while the PR's own data shows an unfinished check run, or for NEW_HEAD_PROBE_MS after its head
//   changed (a run waiting on a concurrency group has no check run yet); `gh pr list --head` (fresh, uncached) only when there is something to cancel.
// - Only pull_request and workflow_dispatch (started by hand) runs of test workflows (TEST_WORKFLOW) on the PR's own head branch and sha; Review Gate,
//   Assign requested reviewers, Bugbot and the rest run, and so does anything on dev or a push.
//   Before any cancel the PR is read again: still open, same head, still not based on dev, and no open PR on that branch is based on dev.
// - GitHub writes guard: `gh run cancel <id>` carries GH_GUARD_PR=<the PR>, so eric-skills gh-guard's sanctioned exception applies: while GITHUB_WRITES=on
//   it reads the run and lets the cancel through only for a test run (pull_request or workflow_dispatch) at the head of that open PR of Eric's not based on
//   dev (hooks/bin/_github_writes.py test_cancel_refusal); every other write to the hands-off PR stays held. While writes are off it would be held, so
//   nothing is tried, as with the label step (and a held cancel is never queued for later: src/github-held.ts).
// - eric-skills open-draft-pr cancels the test runs of a new stacked draft the moment it opens (_stack_cancel.cancel_new_pr_tests); this is the fallback.
// - The runs it cancelled are kept per PR and head (pr_watch_meta not_dev_ci:<repo>#<n>). withBoardCancels shows their cancelled attempts as QUEUED, so they are
//   never a failed check (no item, no Engineer wake, no infra rerun) and never green. Once the PR is based on dev, rerunBoardCancels reruns them once.

type Json = Record<string, any>;

/** The rows-backend workflows that are test runs (Laravel Tests incl. NCS Tests, Playwright Tests, Flaky Test Check, Profile Tests, Demo Seeder Test, Payroll Acceptance, Breaking API Check (Tests), Review Gate Tests, Release Train Tests). Never Review Gate, Release Gate, Assign requested reviewers. */
export const TEST_WORKFLOW = /\btests?\b|\bacceptance\b|^breaking api check\b/i;
/** gh run list statuses that have not finished (eric-skills hooks/bin/_stack_cancel.py ACTIVE). */
export const ACTIVE_RUN = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
/** How long after a new head `gh run list` is asked even when no check run shows yet. */
export const NEW_HEAD_PROBE_MS = 10 * 60_000;
/** A run cancelled this recently is not cancelled again (GitHub can list it in_progress for a moment while it stops). */
const RECANCEL_MS = 2 * 60_000;
/** A rerun GitHub refused is tried again after this long. */
const RERUN_RETRY_MS = 30 * 60_000;

export type ActionsRun = { databaseId: number | string; status: string; workflowName: string; event: string; headBranch: string; headSha?: string };
type Rec = { sha: string; seen: string; runs: Record<string, string>; reran?: Record<string, { at: string; ok: boolean }> };

/** Run events cancelled: the PR's own runs, and test runs started by hand (workflow_dispatch) on its head branch (eric-skills _github_writes.CANCEL_EVENTS). */
export const CANCEL_EVENTS = new Set(['pull_request', 'workflow_dispatch']);

/**
 * The runs to cancel: unfinished pull_request or workflow_dispatch runs of a test workflow on this head branch and sha (never dev, main and the like).
 *
 * @example
 * ```ts
 * import { testRunsToCancel } from './not-dev-ci.ts'
 * const r = (databaseId: number, workflowName: string, o: Record<string, string> = {}) => ({ databaseId, workflowName, status: 'in_progress', event: 'pull_request', headBranch: 'ericb/x', headSha: 'abc', ...o })
 * const runs = [r(1, 'Laravel Tests'), r(2, 'Review Gate', { event: 'pull_request_target' }), r(3, 'Playwright Tests', { status: 'completed' }), r(4, 'Assign requested reviewers'),
 *   r(5, 'Flaky Test Check', { status: 'queued' }), r(6, 'Laravel Tests', { headBranch: 'other' }), r(7, 'Payroll Acceptance', { status: 'waiting' }),
 *   r(8, 'Playwright Tests', { event: 'workflow_dispatch' }), r(9, 'Laravel Tests', { event: 'push' }), r(10, 'Laravel Tests', { headSha: 'old', event: 'workflow_dispatch' })]
 * assert.deepEqual(testRunsToCancel(runs, 'ericb/x', 'abc').map((x) => x.databaseId), [1, 5, 7, 8])
 * assert.deepEqual(testRunsToCancel([r(1, 'Laravel Tests', { headBranch: 'dev', event: 'workflow_dispatch' })], 'dev', 'abc'), [])
 * ```
 */
export function testRunsToCancel(runs: ActionsRun[], branch: string, sha: string): ActionsRun[] {
  if (DEFAULT_BRANCHES.has(branch)) return [];
  return runs.filter((r) => ACTIVE_RUN.has(String(r.status)) && CANCEL_EVENTS.has(String(r.event)) && TEST_WORKFLOW.test(String(r.workflowName)) && r.headBranch === branch && r.headSha === sha);
}

const keyOf = (pr: string) => 'not_dev_ci:' + pr;
function readRec(db: DatabaseSync, pr: string): Rec | null {
  try { return JSON.parse((db.prepare('SELECT value FROM pr_watch_meta WHERE key = ?').get(keyOf(pr)) as { value: string } | undefined)?.value ?? 'null'); } catch { return null; }
}
const writeRec = (db: DatabaseSync, pr: string, rec: Rec) =>
  db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(keyOf(pr), JSON.stringify(rec));

/**
 * The PR data with the attempts this module cancelled at its head shown as QUEUED (boardCancelled: true): not a failure, not green, not running.
 * A newer attempt of the same run (a rerun) replaces them as usual (src/ci-checks.ts rerunReplaced). Idempotent; the data is not changed in place.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { withBoardCancels } from './not-dev-ci.ts'
 * const db = open(':memory:')
 * db.prepare('INSERT INTO pr_watch_meta (key, value) VALUES (?, ?)').run('not_dev_ci:rows-backend#7', JSON.stringify({ sha: 'abc', seen: '2026-12-31T15:00:00Z', runs: { '42': '2026-12-31T15:01:00Z' } }))
 * const c = (run: number) => ({ __typename: 'CheckRun', name: 'test ' + run, status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: '2026-12-31T15:00:30Z', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${run}/job/1` })
 * const data = { headRefOid: 'abc', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [c(42), c(43)] } } } }] } }
 * const out = withBoardCancels(db, 'rows-backend#7', data).commits.nodes[0].commit.statusCheckRollup.contexts.nodes
 * assert.deepEqual(out.map((x: any) => x.status), ['QUEUED', 'COMPLETED'])
 * assert.equal(data.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].status, 'COMPLETED')
 * ```
 */
export function withBoardCancels(db: DatabaseSync, pr: string, data: Json): Json {
  const rec = readRec(db, pr);
  if (!rec || !data || rec.sha !== String(data.headRefOid ?? '')) return data;
  const mine = (c: Json) => {
    const id = runIdOf(String(c?.detailsUrl ?? ''));
    return !!id && !!rec.runs[id] && isCancelled(c) && (Date.parse(c.startedAt ?? '') || 0) <= Date.parse(rec.runs[id]);
  };
  const nodes = contextsOf(data);
  if (!nodes.some(mine)) return data;
  const rollup = data.commits.nodes[0].commit.statusCheckRollup;
  const contexts = nodes.map((c) => (mine(c) ? { ...c, status: 'QUEUED', conclusion: null, boardCancelled: true } : c));
  return { ...data, commits: { ...data.commits, nodes: [{ ...data.commits.nodes[0], commit: { ...data.commits.nodes[0].commit, statusCheckRollup: { ...rollup, contexts: { ...rollup.contexts, nodes: contexts } } } }, ...data.commits.nodes.slice(1)] } };
}

export type NotDevCiDeps = {
  /** A gh read returning stdout (default ghRun; the PR re-read before a cancel skips the shared cache). */
  gh?: (args: string[]) => Promise<string>;
  /** Cancel one run of PR #pr (default `gh run cancel <id> --repo ROWSHR/<repo>` with GH_GUARD_PR=<pr>). Resolves to whether GitHub accepted it. */
  cancel?: (repo: string, runId: string, pr: number) => Promise<boolean>;
  /** Default: the GitHub writes switch is on (src/github-writes.ts readGithubWrites). */
  writesOn?: () => boolean;
  /** Report what would be cancelled; write nothing (no meta, no cancel). */
  dryRun?: boolean;
  log?: (line: string) => void;
};

const defaultCancel = (repo: string, runId: string, pr: number): Promise<boolean> =>
  // GH_GUARD_PR names the hands-off PR: gh-guard lets it through only after it reads the run and finds a test run at that open PR of Eric's head (eric-skills
  // hooks/bin/_github_writes.py test_cancel_refusal).
  ghWrite(['run', 'cancel', runId, '--repo', 'ROWSHR/' + repo], 'not-dev-ci', 'run cancel', undefined, pr).then(() => true, (e) => { console.error(`not-dev-ci: gh run cancel ${runId} refused: ${errText(e)}`); return false; });

/**
 * Cancel the unfinished test runs (testRunsToCancel) of one of Eric's PRs that is not based on dev, at its head; returns the run ids cancelled (or, with
 * dryRun, the ones it would cancel). Nothing for a PR based on dev, someone else's PR, or while GitHub writes are off. Never throws.
 * @no-example calls gh (run list, pr list, run cancel); test/not-dev-ci.test.ts stubs it
 */
export async function cancelNotDevTests(db: DatabaseSync, ref: { repo: string; number: number }, data: Json, now: Date, deps: NotDevCiDeps = {}): Promise<string[]> {
  const pr = `${ref.repo}#${ref.number}`, log = deps.log ?? console.log;
  try {
    const sha = String(data?.headRefOid ?? ''), branch = String(data?.headRefName ?? '');
    if (!sha || !branch || handsOffReason(data) !== 'not_dev' || !prAuthors(ref.repo).includes(String(data?.author?.login ?? ''))) return [];
    if (!deps.dryRun && !(deps.writesOn ?? (() => readGithubWrites().on))()) return [];
    if (!deps.gh && isTestRun()) return []; // a test that did not stub gh never reads (or cancels on) the real GitHub

    const prev = readRec(db, pr);
    const rec: Rec = prev?.sha === sha ? prev : { sha, seen: now.toISOString(), runs: {} };
    if (!deps.dryRun && rec !== prev) writeRec(db, pr, rec);
    const unfinished = contextsOf(data).some((c) => c?.__typename === 'CheckRun' && c.status !== 'COMPLETED' && !c.boardCancelled);
    if (!unfinished && now.getTime() - Date.parse(rec.seen) >= NEW_HEAD_PROBE_MS) return [];
    const gh = deps.gh ?? ((args: string[]) => ghRun(args, 'not-dev-ci', args.slice(0, 2).join(' ')));
    const repo = 'ROWSHR/' + ref.repo;
    const runs = JSON.parse(await gh(['run', 'list', '--repo', repo, '--commit', sha, '--limit', '50', '--json', 'databaseId,status,workflowName,event,headBranch,headSha'])) as ActionsRun[];
    const recent = (id: string) => !!rec.runs[id] && now.getTime() - Date.parse(rec.runs[id]) < RECANCEL_MS;
    const targets = testRunsToCancel(runs, branch, sha).filter((r) => !recent(String(r.databaseId)));
    if (!targets.length) return [];
    // Fresh state before cancelling: the list above may be cached, and the PR may have been retargeted or pushed since pr-watch read it.
    if (!deps.gh) invalidateGhReads(JSON.stringify(branch));
    const open = JSON.parse(await gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,baseRefName,headRefOid,author'])) as Json[];
    const self = open.find((p) => Number(p.number) === ref.number);
    const devPr = open.find((p) => handsOffReason(p) !== 'not_dev');
    if (!self || self.headRefOid !== sha || handsOffReason(self) !== 'not_dev' || devPr) {
      log(`not-dev-ci: ${pr} not cancelling ${targets.length} test run(s) at ${sha.slice(0, 9)}: ${!self ? 'the PR is no longer open' : self.headRefOid !== sha ? 'its head moved' : handsOffReason(self) !== 'not_dev' ? `it is based on ${self.baseRefName} now` : `#${devPr!.number} on ${branch} is based on ${devPr!.baseRefName}`}`);
      return [];
    }
    const ids = targets.map((r) => String(r.databaseId));
    if (deps.dryRun) {
      for (const r of targets) log(`not-dev-ci: ${pr} (base ${self.baseRefName}) would cancel run ${r.databaseId} (${r.workflowName}, ${r.status}) at ${sha.slice(0, 9)}`);
      return ids;
    }
    const done: string[] = [];
    for (const r of targets) {
      const id = String(r.databaseId);
      if (!(await (deps.cancel ?? defaultCancel)(ref.repo, id, ref.number).catch(() => false))) continue;
      rec.runs[id] = now.toISOString();
      done.push(id);
      log(`not-dev-ci: cancelled run ${id} (${r.workflowName}) on ${pr}: base ${self.baseRefName}, not dev, at ${sha.slice(0, 9)}`);
    }
    if (done.length) writeRec(db, pr, rec);
    return done;
  } catch (e) {
    log(`not-dev-ci: ${pr} test-run cancel skipped: ${errText(e)}`);
    return [];
  }
}

/**
 * Once a PR this module cancelled runs on is based on dev (and its head is the same), rerun each run whose cancelled attempt is still its latest
 * (withBoardCancels marked it), once; a refused rerun is tried again after 30 minutes. Nothing while GitHub writes are off. Returns the run ids rerun.
 * @no-example calls gh run rerun through rerunRun; test/not-dev-ci.test.ts stubs it
 */
export async function rerunBoardCancels(db: DatabaseSync, ref: { repo: string; number: number }, data: Json, now: Date, rerunRun: (repo: string, runId: string) => Promise<boolean>, writesOn: () => boolean = () => readGithubWrites().on): Promise<string[]> {
  const pr = `${ref.repo}#${ref.number}`;
  const rec = readRec(db, pr);
  if (!rec || handsOffReason(data) || rec.sha !== String(data?.headRefOid ?? '') || !writesOn()) return [];
  const ids = [...new Set(contextsOf(data).filter((c) => c?.boardCancelled).map((c) => runIdOf(String(c.detailsUrl ?? ''))).filter((id): id is string => !!id))];
  const due = ids.filter((id) => { const r = rec.reran?.[id]; return !r || (!r.ok && now.getTime() - Date.parse(r.at) >= RERUN_RETRY_MS); });
  if (!due.length) return [];
  syncNotReadyAccess(db); // the PR may still be on the hooks' deny list from when it was hands-off
  const done: string[] = [];
  for (const id of due) {
    const ok = await rerunRun(ref.repo, id).catch(() => false);
    rec.reran = { ...rec.reran, [id]: { at: now.toISOString(), ok } };
    if (ok) { done.push(id); console.log(`not-dev-ci: ${pr} is based on ${data.baseRefName} now: reran run ${id}, which the board cancelled while it was not`); }
  }
  writeRec(db, pr, rec);
  return done;
}
