import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { getWork, unownedWork } from '../src/work-ledger.ts';
import { handedItems } from '../src/live-work.ts';

// Dec 15 2026: #2095's dev merge conflict sat "unassigned (owner_cooldown)" and never showed in In Flight "Handed off".
type Json = Record<string, any>;
const T0 = Date.parse('2026-12-07T15:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const run = (name: string, conclusion: string | null) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, detailsUrl: 'https://github.com/ROWSHR/rows-backend/actions/runs/111' });
function prData(n: number, o: Json = {}): Json {
  return {
    url: `https://github.com/ROWSHR/rows-backend/pull/${n}`, number: n, headRefOid: o.sha ?? `aaaaaa${n}`, isDraft: false, title: `PR ${n}`, author: { login: 'aribennett1' },
    mergeable: o.mergeable ?? 'MERGEABLE', baseRefName: 'dev', headRefName: `ericb/pr-${n}`, updatedAt: new Date(T0).toISOString(),
    baseRef: { compare: o.mergeable === 'CONFLICTING' ? null : { behindBy: 0 } }, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}
const board = (db: ReturnType<typeof open>): Json[] => { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json | undefined; return r ? JSON.parse(r.json).decisions ?? [] : []; };
const keysOf = (p: Json | undefined) => ((p?.items ?? p?.wake?.items ?? []) as Json[]).map((i) => i.key);
const env = (ms: number) => ({ now: at(ms), worktrees: () => new Map(), unpushed: () => 0 }) as any;

test('held conflicts show in Handed off as not sent, and the next cooldown window sends every due item across PRs, oldest first', async () => {
  const data: Record<number, Json> = { 80: prData(80), 81: prData(81), 90: prData(90, { checks: [run('test', 'FAILURE')] }) };
  const db = open(':memory:');
  const sent: PrWatchPayload[] = [];
  const send = async (p: PrWatchPayload) => (sent.push(p), true);
  let prs = [{ repo: 'rows-backend', number: 90 }];
  const jobs = new Map<string, { rc: number; out: string } | 'running'>();
  let jobSeq = 0;
  const deps = { listPrs: async () => prs, prData: (_r: string, n: number) => data[n] ?? null, work: { lastCall: () => null, jobs: { start: (_o: string, _i: string, _c: string, _a: string[], at: string, sha: string | null) => { const dir = `job${++jobSeq}`; jobs.set(dir, 'running'); return { dir, started_at: at, op: 'merge', sha }; }, result: (j: any) => jobs.get(j.dir) ?? 'lost' } } as any };
  const pass = (ms: number) => runPrWatch(db, at(ms), send, deps as any);
  await pass(0);
  await pass(5 * MIN);
  const ledger = () => sent.filter((p) => (p as Json).event === 'work.dispatch') as Json[];
  assert.equal(ledger().length, 1, 'the failed check on #90 is dispatched');

  // Two older PRs conflict while Engineer is cooling down from the #90 dispatch. pr-watch lists newest first.
  prs = [{ repo: 'rows-backend', number: 90 }, { repo: 'rows-backend', number: 81 }, { repo: 'rows-backend', number: 80 }];
  data[81] = prData(81, { mergeable: 'CONFLICTING' });
  data[80] = prData(80, { mergeable: 'CONFLICTING' });
  await pass(7 * MIN); // the board's ordinary merge starts
  for (const id of jobs.keys()) jobs.set(id, { rc: 10, out: 'real merge conflict' });
  await pass(8 * MIN); // it concludes a real conflict: Engineer's, but Engineer is cooling down
  for (const id of jobs.keys()) jobs.set(id, { rc: 10, out: 'real merge conflict' });
  await pass(9 * MIN); // #80's queued merge ran and concluded too
  for (const n of [80, 81]) {
    const w = getWork(db, `conflict:rows-backend/${n}`)!;
    assert.equal(w.state, 'unassigned', `#${n} waits`);
    assert.equal(w.waiting_on, 'owner_cooldown');
    assert.equal(w.dispatched_at, null);
  }
  assert.equal(ledger().length, 1, 'nothing new sent during the cooldown');

  const handed = handedItems(db, 'Engineer', [], null, env(9 * MIN));
  for (const n of [80, 81]) {
    const h = handed.find((x) => x.pr === n);
    assert.ok(h, `#${n} is listed in Handed off: ${JSON.stringify(handed.map((x) => x.pr))}`);
    assert.equal(h!.waiting_on.text, 'conflict, not sent to Engineer yet');
    assert.equal(h!.stalled, false);
  }
  const ph = board(db).find((d) => String(d.id).startsWith('engineer-prc-80-blk-conflict'));
  assert.ok(ph, 'placeholder exists');
  assert.match(String(ph!.question), /queued for Engineer, not sent yet/);
  assert.doesNotMatch(String(ph!.context), /Engineer is on it/);

  // Cooldown over: one wake carries both conflicts.
  await pass(16 * MIN);
  assert.equal(ledger().length, 2, 'one wake for the window');
  const keys = keysOf(ledger()[1]);
  assert.ok(keys.some((k) => k.includes('/80')) && keys.some((k) => k.includes('/81')), JSON.stringify(keys));
  for (const n of [80, 81]) assert.ok(getWork(db, `conflict:rows-backend/${n}`)!.dispatched_at, `#${n} dispatched`);
  const ph2 = board(db).find((d) => String(d.id).startsWith('engineer-prc-80-blk-conflict'));
  assert.match(String(ph2!.question), /Engineer is handling/);
  assert.deepEqual(unownedWork(db, at(16 * MIN)), []);
});

test('a stale owner_cooldown is no wait for the unowned-work check', async () => {
  const db = open(':memory:');
  const { ensureWorkLedger } = await import('../src/work-ledger.ts') as any;
  ensureWorkLedger?.(db);
  db.prepare(`INSERT INTO work_items (id, kind, pr, sha, owner, state, waiting_on, attempts, first_seen_at, updated_at, dispatched_at) VALUES ('ci:rows-backend/96:test', 'failed_check', 'rows-backend#96', 'def', 'Engineer', 'assigned', NULL, 1, ?, ?, ?)`).run(at(0).toISOString(), at(0).toISOString(), at(0).toISOString());
  db.prepare(`INSERT INTO work_items (id, kind, pr, sha, owner, state, waiting_on, attempts, first_seen_at, updated_at, dispatched_at) VALUES ('conflict:rows-backend/95', 'conflict', 'rows-backend#95', 'abc', 'Engineer', 'unassigned', 'owner_cooldown', 0, ?, ?, NULL)`).run(at(0).toISOString(), at(0).toISOString());
  assert.deepEqual(unownedWork(db, at(2 * MIN)).map((w) => w.id), [], 'inside the window it is a real wait');
  assert.deepEqual(unownedWork(db, at(30 * MIN)).map((w) => w.id), ['conflict:rows-backend/95'], 'after the window it is unowned');
});
