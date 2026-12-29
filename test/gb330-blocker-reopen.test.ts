// GB-330: a PR blocker that comes back after pr-watch auto-closed its placeholder card. pr-watch handed Engineer the closed id
// (engineer-prc-2446-blk-conflict-ff1ff19), and `ab raise` refused it as answered (Dec 29 2026 9:28 AM ET). Synthetic card text only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { runPrWatch, type PrWatchPayload } from '../src/pr-watch.ts';
import { blockerCardFor, closeBlockerPlaceholder, ensureBlockerPlaceholder, type BlockerRef } from '../src/pr-comment-card.ts';

type Json = Record<string, any>;
const T0 = Date.parse('2026-12-28T20:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const N = 2446;
const SHA = 'ff1ff19794be13b097e2383e56251ab3dafc5d69';
const PR = `https://github.com/ROWSHR/rows-backend/pull/${N}`;
const BASE = `engineer-prc-${N}-blk-conflict-ff1ff19`;

const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-gb330-')), 'board.db'); open(p).close(); return p; };
const ab = (db: string, args: string[], input?: string) => {
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '', AGENT_BOT: 'Engineer' } as NodeJS.ProcessEnv;
  delete env.CURSOR_CONVERSATION_ID; delete env.AB_LEGACY_STRIKES;
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input });
  const last = r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  let json: any = null; try { json = JSON.parse(r.stdout); } catch { try { json = last ? JSON.parse(last) : null; } catch { json = null; } }
  return { code: r.status ?? 1, stderr: r.stderr, json };
};
const decisions = (db: ReturnType<typeof open>): Json[] => { const r = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json | undefined; return r ? JSON.parse(r.json).decisions ?? [] : []; };
const putBoard = (db: ReturnType<typeof open>, list: Json[]) => db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'now') ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at").run(JSON.stringify({ decisions: list }));

function prData(o: Json = {}): Json {
  return {
    url: PR, number: N, headRefOid: SHA, isDraft: false, title: `PR ${N}`, mergeable: o.mergeable ?? 'MERGEABLE', baseRefName: 'dev', headRefName: 'ericb/pr-2446',
    updatedAt: new Date(T0).toISOString(), baseRef: { compare: o.mergeable === 'CONFLICTING' ? null : { behindBy: 0 } },
    comments: { nodes: [] }, reviews: { nodes: [] }, author: { login: 'aribennett1' }, reviewThreads: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: o.checks ?? [] } } } }] },
  };
}
function watch(dbPath: string) {
  const db = open(dbPath);
  const sent: PrWatchPayload[] = [];
  let data = prData();
  const deps = { listPrs: async () => [{ repo: 'rows-backend', number: N }], prData: () => data };
  return { db, sent, set: (o: Json) => { data = prData(o); }, run: (ms: number, dryRun = false) => runPrWatch(db, at(ms), async (p) => (sent.push(p), true), { ...deps, ...(dryRun ? { dryRun: true } : {}) }) };
}
const refs = (p: PrWatchPayload | undefined): string[] => (((p as Json)?.items ?? []) as Json[]).map((i) => String(i.ref));
// The latest conflict item Engineer was sent, from pr-watch's act wake or the work ledger's dispatch (a returning conflict goes out as a dispatch).
const conflictRef = (sent: PrWatchPayload[]) => sent.flatMap((p) => refs(p)).filter((r) => r.includes('merge conflicts') && r.includes(' -> ')).pop() ?? '';

const blocker: BlockerRef = { repo: 'rows-backend', number: N, prLink: PR, kind: 'conflict', ext_id: `${SHA}:conflict`, sha: SHA, text: 'merge conflicts with dev', url: PR };
const realCard = (id: string, extra: Json = {}) => ({
  id, title: 'Dev conflict on the payer rule', group: `rows-backend#${N}`, link: PR, priority: 'medium',
  context: 'Bringing dev into the payer rule branch hit one conflict in the payer check file. The branch adds a stricter rule that dev lacks.',
  question: 'Keep the stricter payer rule when Engineer resolves the dev conflict?', what_happens_after: 'Engineer resolves the conflict the way you pick and pushes it.',
  options: [{ id: 'keep', label: 'Keep the stricter rule' }, { id: 'dev', label: 'Take the dev version' }], tier: 'quick', estimate: '1 min',
  glance: { asking: 'Pick which payer rule the merge keeps', outcomes: [{ id: 'keep', happens: 'The stricter rule stays' }, { id: 'dev', happens: 'The dev version wins' }] },
  ...extra,
});

test('reproduces #2446: blocker appears, pr-watch auto-closes the placeholder, the same conflict returns on the same head, pr-watch names a usable card and Engineer raises it with ab raise', async () => {
  const path = fresh();
  const w = watch(path);
  await w.run(0); // seed
  w.set({ mergeable: 'CONFLICTING' });
  await w.run(5 * MIN);
  assert.ok(conflictRef(w.sent).includes(`card ${BASE} (re-raise this id)`), conflictRef(w.sent));
  w.set({});
  await w.run(30 * MIN); // the conflict is gone: the untouched placeholder is closed by the script
  const closed = decisions(w.db).find((d) => d.id === BASE);
  assert.equal(closed?.answer?.answered_by, 'script');
  w.set({ mergeable: 'CONFLICTING' }); // back, same head
  const dry = await w.run(13 * 60 * MIN, true);
  assert.ok(refs((dry as Json).payload).some((r) => r.includes(`card ${BASE}-2 (re-raise this id)`)), 'the dry run names the card the real run writes');
  assert.equal(decisions(w.db).some((d) => d.id === `${BASE}-2`), false, 'a dry run writes nothing');
  await w.run(13 * 60 * MIN);
  const ref = conflictRef(w.sent);
  assert.ok(ref.includes(`card ${BASE}-2 (re-raise this id)`), ref);
  assert.ok(!ref.includes(`card ${BASE} `), 'never the closed id');
  assert.equal(decisions(w.db).find((d) => d.id === BASE)?.answer?.answer_label, 'Cleared: this blocker is gone.', 'the closed card keeps its record');
  // Engineer raises it through the real raise path, and ab build --raise too (with --check: the same path, nothing written).
  const r = ab(path, ['raise', '--bot', 'Engineer', JSON.stringify(realCard(`${BASE}-2`))]);
  assert.ok(r.code === 0 || r.code === 3, r.stderr);
  const raised = decisions(open(path)).find((d) => d.id === `${BASE}-2`);
  assert.equal(raised?.kind, undefined, 'the placeholder became Engineer\'s card');
  assert.equal(raised?.answer, undefined);
  // The same closed id raised again gets "closed: raise <open id>" guidance, not the bare terminal refusal.
  const again = ab(path, ['raise', '--bot', 'Engineer', JSON.stringify(realCard(BASE))]);
  assert.equal(again.code, 4, again.stderr);
  assert.match(again.stderr, /the script closed it/);
  // Repeated passes are idempotent: no -3, same card named.
  await w.run(14 * 60 * MIN);
  assert.equal(decisions(w.db).filter((d) => String(d.id).startsWith(BASE)).length, 2);
});

test('a placeholder Eric answered stays closed: no new generation, and pr-watch says he answered instead of asking Engineer to re-raise it', () => {
  for (const by of ['app', 'chat']) {
    const db = open(':memory:');
    putBoard(db, [{ id: BASE, kind: 'statement', group: `rows-backend#${N}`, card_ref: PR, title: 'Merge conflicts', answer: { answer: 'dismiss', answer_label: 'Dismissed', answered_by: by, answered_at: '2026-12-29T14:00:00Z' } }]);
    assert.equal(ensureBlockerPlaceholder(db, blocker, at(0)), BASE);
    const c = blockerCardFor(db, blocker);
    assert.equal(c.state, 'answered');
    assert.equal(decisions(db).length, 1, 'nothing written');
    assert.equal(decisions(db)[0].answer.answered_by, by, 'his answer is kept');
    assert.equal(closeBlockerPlaceholder(db, BASE, at(1)), false);
  }
});

test('the #2446 state: Eric answered Engineer\'s workaround card after the placeholder was auto-closed, so the returned conflict is not asked again', async () => {
  const path = fresh();
  const w = watch(path);
  await w.run(0);
  w.set({ mergeable: 'CONFLICTING' });
  await w.run(5 * MIN);
  w.set({});
  await w.run(30 * MIN);
  const live = decisions(w.db);
  putBoard(w.db, [...live, { ...realCard('engineer-pr-2446-merge-future-terminations', { group: `#${N}`, sha: SHA }), card_ref: PR, raised_by: 'Engineer',
    answer: { answer: 'custom', answer_label: 'Eric (voice): it should fail.', answered_by: 'chat', answered_at: '2026-12-29T14:47:04Z', custom_text: 'it should fail' } }]);
  w.set({ mergeable: 'CONFLICTING' });
  await w.run(13 * 60 * MIN);
  const ref = conflictRef(w.sent);
  assert.match(ref, /Eric already answered card engineer-pr-2446-merge-future-terminations/);
  assert.ok(!/re-raise this id/.test(ref), ref);
  assert.equal(decisions(w.db).some((d) => d.id === `${BASE}-2`), false, 'no new card');
  assert.equal(decisions(w.db).find((d) => d.id === BASE)?.answer?.answered_by, 'script', 'the original stays closed');
});

test('an open workaround card for the same PR and conflict absorbs the blocker: no duplicate, its content untouched; other cards on the PR do not', () => {
  const db = open(':memory:');
  const workaround = { ...realCard('engineer-pr-2446-merge-future-terminations', { group: `#${N}`, sha: SHA }), card_ref: PR, raised_by: 'Engineer' };
  const unrelated = [
    { id: `engineer-prc-${N}-4907238272`, question: 'Fix the payer lookup?', card_ref: PR, group: `rows-backend#${N}`, raised_by: 'Engineer' },
    { id: `qa-pr-${N}-ready-ff1ff19`, title: 'Ready', question: 'Merge it?', card_ref: PR, raised_by: 'QA' },
    { ...realCard('engineer-pr-2446-flaky-test', { group: `#${N}`, sha: SHA, title: 'Flaky test retry', context: 'The test check failed twice on this head.', question: 'Retry the flaky test check once more?' }), card_ref: PR },
  ];
  putBoard(db, [{ id: BASE, kind: 'statement', card_ref: PR, group: `rows-backend#${N}`, answer: { answer: 'script', answer_label: 'Cleared: this blocker is gone.', answered_by: 'script' } }, ...unrelated, workaround]);
  const before = JSON.stringify(decisions(db).find((d) => d.id === workaround.id));
  for (let i = 0; i < 2; i++) assert.equal(ensureBlockerPlaceholder(db, blocker, at(i)), workaround.id);
  assert.deepEqual(blockerCardFor(db, blocker), { id: workaround.id, state: 'open', placeholder: false });
  assert.equal(decisions(db).length, 5, 'no duplicate card');
  assert.equal(JSON.stringify(decisions(db).find((d) => d.id === workaround.id)), before, 'Engineer\'s card untouched');
  // A failed check is a different blocker: the conflict workaround does not absorb it.
  const check: BlockerRef = { ...blocker, kind: 'failed_check', ext_id: `${SHA}:failed_check:lint`, text: 'lint: failure' };
  assert.equal(blockerCardFor(db, check).state, 'new');
  // Without the workaround, unrelated cards on the PR absorb nothing: the next generation is named.
  putBoard(db, decisions(db).filter((d) => d.id !== workaround.id));
  assert.deepEqual(blockerCardFor(db, blocker), { id: `${BASE}-2`, state: 'new', placeholder: true });
});

test('closed-card refusal comes before formatting errors in ab raise and ab build --raise, with and without --check', () => {
  const path = fresh();
  const db = open(path);
  putBoard(db, [
    { id: BASE, kind: 'statement', raised_by: 'Engineer', card_ref: PR, group: `rows-backend#${N}`, title: 'Merge conflicts', question: 'q', context: 'c', what_happens_after: 'w', answer: { answer: 'script', answer_label: 'Cleared: this blocker is gone.', answered_by: 'script' } },
    { id: `${BASE}-2`, kind: 'statement', raised_by: 'Engineer', card_ref: PR, group: `rows-backend#${N}`, title: 'Merge conflicts', question: 'q', context: 'c', what_happens_after: 'w' },
    // A final answer given in chat (a written "custom" answer is the lifecycle's reopen-on-a-new-ask case, left to writeRaise).
    { id: 'engineer-pr-2446-merge-future-terminations', raised_by: 'Engineer', card_ref: PR, group: `#${N}`, title: 'Dev merge', question: 'q?', context: 'c', what_happens_after: 'w', answer: { answer: 'keep', answer_label: 'it should fail', answered_by: 'chat' } },
  ]);
  db.close();
  const bad = (id: string) => JSON.stringify({ ...realCard(id), title: '', glance: undefined, bogus: 1 });
  for (const check of [[], ['--check']]) {
    const r = ab(path, ['raise', ...check, '--bot', 'Engineer', bad(BASE)]);
    assert.equal(r.code, check.length ? 1 : 4, r.stderr);
    assert.match(r.stderr, new RegExp(`raise ${BASE}-2 instead`));
    assert.doesNotMatch(r.stderr, /unknown field|title/i);
    const e = ab(path, ['raise', ...check, '--bot', 'Engineer', bad('engineer-pr-2446-merge-future-terminations')]);
    assert.match(e.stderr, /Eric answered it \(chat\): "it should fail"/);
    assert.doesNotMatch(e.stderr, /unknown field/);
    const b = ab(path, ['build', 'decision', '--bot', 'Engineer', '--pr', String(N), '--id', BASE, '--raise', ...check], JSON.stringify({ title: '', bogus: 1 }));
    assert.equal(b.code, check.length ? 1 : 4, b.stderr);
    assert.match(b.stderr, new RegExp(`raise ${BASE}-2 instead`));
    assert.doesNotMatch(b.stderr, /unknown prose field|missing_feature_summary/);
    const be = ab(path, ['build', 'decision', '--bot', 'Engineer', '--pr', String(N), '--id', 'engineer-pr-2446-merge-future-terminations', '--raise', ...check], JSON.stringify({ title: '', bogus: 2 }));
    assert.match(be.stderr, /Eric answered it/);
  }
});
