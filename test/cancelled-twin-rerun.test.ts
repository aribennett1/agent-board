import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { ensureWorkLedger, reconcilePrWork, type PrWorkDeps } from '../src/work-ledger.ts';
import { taskTableOf } from '../src/task-table.ts';
import { _resetCiPatterns } from '../src/ci-checks.ts';

// GB-273 follow-up: rows-backend#2122 run 49568885293 at e295ef7 stayed a red X after its twin passed; Engineer reran it by hand.
type Json = Record<string, any>;
const T0 = Date.parse('2026-12-15T14:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const dir = mkdtempSync(join(tmpdir(), 'twin-'));
const patterns = join(dir, 'ci-patterns.json');
writeFileSync(patterns, JSON.stringify({ platform: ['lost communication'], real: ['Failed asserting'], categories: {} }));
process.env.AB_CI_PATTERNS = patterns;
_resetCiPatterns();

const check = (name: string, conclusion: string | null, o: Json = {}) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion,
  startedAt: o.startedAt ?? '2026-12-15T14:10:00Z', detailsUrl: `https://github.com/ROWSHR/rows-backend/actions/runs/${o.run ?? 111}/job/${o.job ?? 9}` });
function prData(n: number, checks: Json[], author = 'aribennett1'): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, number: n, headRefOid: 'e295ef7d96c096d818b395fe03956279c0ee5f5e', isDraft: false, title: `PR ${n}`, author: { login: author },
    mergeable: 'MERGEABLE', baseRefName: 'dev', headRefName: `ericb/pr-${n}`, updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
  };
}
const cancelled = check('test', 'CANCELLED', { startedAt: '2026-12-15T14:54:55Z', run: 49568885293, job: 152628643794 });
const passed = check('test', 'SUCCESS', { startedAt: '2026-12-15T16:36:17Z', run: 49568880330, job: 152631616151 });

function setup(ref: Json, data: Record<number, Json>, extra: PrWorkDeps = {}) {
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const reruns: string[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  const work: PrWorkDeps = { lastCall: () => null, failureLog: async () => null, cancelAnnotations: async () => 'Canceling since a higher priority waiting request exists',
    rerun: async () => true, rerunRun: async (_r, id) => (reruns.push(id), true), ...extra };
  const deps = { listPrs: async () => [ref], prData: (_r: string, k: number) => data[k] ?? null, work };
  return { db, sent, reruns, run: (ms: number) => runPrWatch(db, at(ms), send, deps as any) };
}

test('#2122: the script reruns a cancelled run whose passing twin left it in the rollup, once per run id, no wake', async () => {
  const data: Record<number, Json> = { 2122: prData(2122, [cancelled, passed]) };
  const e = setup({ repo: 'rows-backend', number: 2122 }, data);
  await e.run(0);
  await e.run(MIN);
  assert.deepEqual(e.reruns, ['49568885293']);
  const n = e.sent.length;
  await e.run(5 * MIN);
  await e.run(10 * MIN);
  assert.deepEqual(e.reruns, ['49568885293'], 'once per run id');
  assert.equal(e.sent.length, n, 'no AI wake');
  assert.ok(e.db.prepare("SELECT 1 FROM pr_watch_meta WHERE key = 'cancelled_rerun:49568885293'").get());
});

test('a PR Eric took over is rerun too', async () => {
  const data: Record<number, Json> = { 2122: prData(2122, [cancelled, passed], 'zachflower') };
  const e = setup({ repo: 'rows-backend', number: 2122, takeover: true }, data);
  await e.run(0);
  await e.run(MIN);
  assert.deepEqual(e.reruns, ['49568885293']);
});

test("never on a teammate's PR, and not while the twin is only running", async () => {
  const db = open(':memory:');
  const reruns: string[] = [];
  const deps: PrWorkDeps = { lastCall: () => null, failureLog: async () => null, rerun: async () => true, rerunRun: async (_r, id) => (reruns.push(id), true) };
  await reconcilePrWork(db, { repo: 'rows-backend', number: 70 }, prData(70, [cancelled, passed], 'someone'), at(0), deps);
  assert.deepEqual(reruns, [], 'no ericPr flag: not rerun');
  const running = check('test', null, { startedAt: '2026-12-15T16:36:17Z', run: 49568880330 });
  await reconcilePrWork(db, { repo: 'rows-backend', number: 71 }, prData(71, [cancelled, running]), at(0), { ...deps, ericPr: true });
  assert.deepEqual(reruns, [], 'twin still running: wait for its pass');
  await reconcilePrWork(db, { repo: 'rows-backend', number: 72 }, prData(72, [passed]), at(0), { ...deps, ericPr: true });
  assert.deepEqual(reruns, [], 'cancelled run no longer in the rollup');
});

test('a script-owned item keeps its PR in In flight with a plain reason', () => {
  const db = open(':memory:');
  ensureWorkLedger(db);
  db.prepare(`INSERT INTO work_items (id, kind, pr, sha, owner, state, waiting_on, detail, first_seen_at, updated_at)
    VALUES ('ci:rows-backend/2122:test', 'infra_check', 'rows-backend#2122', 'e295ef7', 'script', 'waiting', 'infra_escalation', ?, '2026-12-15T14:00:00.000Z', '2026-12-15T14:00:00.000Z')`)
    .run(JSON.stringify({ check: 'test' }));
  const rows = taskTableOf(db, { decisions: [] }, { mine: [{ number: 2122, repo: 'rows-backend', title: 'ROWS-5426', link: 'https://github.com/ROWSHR/rows-backend/pull/2122', my_status: { stage: 'ready', blockers: [] } }] }, at(0));
  const row = rows.find((r) => r.ref === '#2122');
  assert.ok(row, 'PR stays in In flight');
  assert.match(String(row!.progress), /still red on GitHub/);
  const again = taskTableOf(db, { decisions: [] }, { mine: [{ number: 2122, repo: 'rows-backend', title: 'ROWS-5426', link: 'https://github.com/ROWSHR/rows-backend/pull/2122',
    my_status: { stage: 'ready', blockers: [{ who: 'ci', label: '2 checks still running' }] } }] }, at(0));
  assert.equal(again.filter((r) => r.ref === '#2122').length, 1, 'no duplicate when My PRs already shows it');
});
