import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.ts';
import { NOTICE_TAIL } from '../src/bot-wake.ts';
import { runMyPrDigest } from '../src/my-pr-digest.ts';

// 9:05 AM ET on Monday 2026-11-30 is 14:05Z (EST).
const MON_9 = new Date('2026-11-30T14:05:00Z');
const row = (n: number, over: Record<string, unknown> = {}) => ({
  repo: 'widgets', repo_full: 'acme/widgets', number: n, title: `Change ${n}`, link: `https://github.com/acme/widgets/pull/${n}`, author: 'eric', who: 'Involves you',
  state: 'ready', ci: 'passing', checks: { passed: 1, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', branch: `b${n}`, base: 'dev', head_sha: 'abc', updated_at: MON_9.toISOString(), ...over,
});
function seed() {
  const db = open(':memory:');
  // PR 1 has an open card for Eric, PR 2 only waits on reviewers, PR 3 fails CI.
  const mine = [row(1, { ci: 'failing', checks: { passed: 0, failed: 1, pending: 0, failing: ['lint'] } }), row(2), row(3, { ci: 'failing', checks: { passed: 0, failed: 1, pending: 0, failing: ['lint'] } })];
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine, others: [], github: { ok: true } }), MON_9.toISOString());
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ updated_at: MON_9.toISOString(), decisions: [{ id: 'q1', title: 'Push it?', card_ref: 'https://github.com/acme/widgets/pull/1' }], glance: {} }), MON_9.toISOString());
  return db;
}
const notices = (db: ReturnType<typeof open>) => db.prepare('SELECT bot, text FROM ui_notifications').all() as { bot: string; text: string }[];

test('off by default: nothing is written without AB_MY_PR_DIGEST', () => {
  const db = seed();
  assert.equal(runMyPrDigest(db, MON_9, { enabled: false }), null);
  assert.equal(notices(db).length, 0);
});

test('at 9 AM ET on a weekday it lists only the PRs waiting on Eric, ends with the script tail, and fires once a day', () => {
  const db = seed();
  assert.notEqual(runMyPrDigest(db, MON_9, { enabled: true }), null);
  const [n] = notices(db);
  assert.match(n.text, /^1 PR is waiting on you:/);
  assert.match(n.text, /\[widgets #1 Change 1\]\(https:\/\/github.com\/acme\/widgets\/pull\/1\): Answer: Push it\?\n/);
  assert.doesNotMatch(n.text, /Change 2|Change 3/);
  assert.doesNotMatch(n.text, /lint/, 'PR 1 also fails CI, but the notice lists only what waits on Eric');
  assert.ok(n.text.endsWith(NOTICE_TAIL));
  assert.equal(runMyPrDigest(db, new Date(MON_9.getTime() + 30 * 60_000), { enabled: true }), null);
  assert.equal(notices(db).length, 1);
  // the next weekday fires again
  assert.notEqual(runMyPrDigest(db, new Date(MON_9.getTime() + 86_400_000), { enabled: true }), null);
  assert.equal(notices(db).length, 2);
});

test('not before 9 or after 9:59 ET, and not on Saturday or Sunday', () => {
  const db = seed();
  assert.equal(runMyPrDigest(db, new Date('2026-11-30T13:55:00Z'), { enabled: true }), null);
  assert.equal(runMyPrDigest(db, new Date('2026-11-30T15:00:00Z'), { enabled: true }), null);
  assert.equal(runMyPrDigest(db, new Date('2026-11-28T14:05:00Z'), { enabled: true }), null, 'Saturday');
  assert.equal(runMyPrDigest(db, new Date('2026-11-29T14:05:00Z'), { enabled: true }), null, 'Sunday');
  assert.equal(notices(db).length, 0);
});

test('nothing waiting on Eric: no notice', () => {
  const db = open(':memory:');
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ tickets: [], mine: [row(2)], others: [], github: { ok: true } }), MON_9.toISOString());
  assert.equal(runMyPrDigest(db, MON_9, { enabled: true }), null);
  assert.equal(notices(db).length, 0);
});
