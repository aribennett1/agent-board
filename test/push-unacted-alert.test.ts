import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { awakeMs, githubHeldTick, openRows, resetGithubHeldState, PUSH_UNACTED_KIND, type BranchInfo, type HeldDeps, type HeldRow } from '../src/github-held.ts';
import { noteNotReady } from '../src/not-ready.ts';
import { recordActivity } from '../src/activity.ts';

// Eric, Dec 17 2026 4:40 PM ET ("Yes, alert after 30 minutes"): a released push left unacted over 30 minutes raises one alert.
const file = join(mkdtempSync(join(tmpdir(), 'ghh-unacted-')), 'github-writes.env');
process.env.AB_GITHUB_WRITES_FILE = file;
const setSwitch = (on: boolean) => writeFileSync(file, 'GITHUB_WRITES=' + (on ? 'on' : 'off') + '\nGITHUB_WRITES_ALLOW=\n');
const MIN = 60_000;
const T0 = Date.parse('2026-12-17T20:00:00.000Z');
const at = (m: number) => new Date(T0 + m * MIN);
beforeEach(() => resetGithubHeldState());

function setup() {
  const db = open(':memory:');
  const counts: Record<string, number> = { 'ericb/a': 3 };
  const alerts: { key: string; minutes: number }[] = [];
  const branches: BranchInfo[] = [{ branch: 'ericb/a', pr: 'rows-backend#1', base: 'dev', notReady: false }];
  const d: HeldDeps = {
    listBranches: async () => branches,
    unpushed: (b) => counts[b] ?? null,
    wakePush: async () => true,
    alertPush: (r: HeldRow, minutes: number) => { alerts.push({ key: r.key, minutes }); },
  };
  return { db, d, counts, alerts };
}
const lines = (db: ReturnType<typeof open>) => (db.prepare('SELECT text FROM activity_log WHERE kind = ?').all(PUSH_UNACTED_KIND) as { text: string }[]).map((r) => r.text);

async function release() {
  // A push is held only while writes are closed; the release is the switch turning on (while on, a local commit is not a held push).
  setSwitch(false);
  const s = setup();
  await githubHeldTick(s.db, s.d, at(-1));
  setSwitch(true);
  await githubHeldTick(s.db, s.d, at(0));
  assert.deepEqual(openRows(s.db, 'push').map((r) => r.state), ['woken']);
  return s;
}

test('a released push under 30 minutes raises nothing', async () => {
  const { db, d, alerts } = await release();
  await githubHeldTick(db, d, at(29));
  assert.deepEqual(alerts, []);
  assert.deepEqual(lines(db), []);
});

test('a released push still unpushed after 30 minutes alerts once, and not again on the next ticks', async () => {
  const { db, d, alerts } = await release();
  await githubHeldTick(db, d, at(31));
  assert.deepEqual(alerts, [{ key: 'push:ericb/a', minutes: 31 }]);
  assert.equal(lines(db).length, 1);
  assert.match(lines(db)[0], /Released push sat unacted for 31 min: ericb\/a \(rows-backend#1\)/);
  await githubHeldTick(db, d, at(32));
  await githubHeldTick(db, d, at(90));
  assert.equal(alerts.length, 1);
  assert.equal(lines(db).length, 1);
});

test('a released push that gets pushed before 30 minutes never alerts', async () => {
  const { db, d, alerts, counts } = await release();
  counts['ericb/a'] = 0;
  await githubHeldTick(db, d, at(10));
  assert.deepEqual(openRows(db, 'push'), []);
  await githubHeldTick(db, d, at(45));
  assert.deepEqual(alerts, []);
});

test('writes switched off before 30 minutes: no alert', async () => {
  const { db, d, alerts } = await release();
  setSwitch(false);
  await githubHeldTick(db, d, at(45));
  assert.deepEqual(alerts, []);
  assert.deepEqual(lines(db), []);
});

test('the PR turned hands-off before 30 minutes: no alert', async () => {
  const { db, d, alerts } = await release();
  noteNotReady(db, 'rows-backend#1', true, 'ericb/a');
  await githubHeldTick(db, d, at(45));
  assert.deepEqual(alerts, []);
});

test('box pause time does not count toward the 30 minutes', async () => {
  const { db, d, alerts } = await release();
  // Paused from minute 5 to minute 25 (20 min), logged on recovery.
  recordActivity(db, { kind: 'infra', category: 'recovery', bot: null, source: 'script', at: at(25).toISOString(), text: 'Tailscale on the box was restarted (box paused for 1200s)' });
  await githubHeldTick(db, d, at(40));
  assert.deepEqual(alerts, [], '20 awake minutes so far');
  await githubHeldTick(db, d, at(51));
  assert.deepEqual((alerts as { minutes: number }[]).map((a) => a.minutes), [31]);
});

test('awakeMs leaves out overlapping pauses once', () => {
  assert.equal(awakeMs([{ start: 10, end: 30 }, { start: 20, end: 40 }, { start: 90, end: 200 }], 0, 100), 100 - 30 - 10);
});
