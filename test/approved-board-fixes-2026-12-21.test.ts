import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { githubHeldTick, resetGithubHeldState, wakePushRelease, type BranchInfo } from '../src/github-held.ts';
import { buildCard, cardSchema } from '../src/card-builders.ts';
import { splitLongParagraphs } from '../src/raise-core.ts';
import { deferRefusalWake, clearRefusalWake, flushRefusalWakes, REFUSAL_DEBOUNCE_MS } from '../src/refusal-debounce.ts';

// Eric, Dec 21 2026 1:28 PM ET: cards eggbot-bots-board-bugs-2026-12-21-plain ("Yes, fix both") and
// eggbot-bots-engineer-card-context-lint-how ("Add a one-line feature summary field").

const dir = () => mkdtempSync(join(tmpdir(), 'gb296-'));

// ---- push-release dedupe ----
test('a second release of the same held push within 24 h (same unpushed count) wakes Engineer again, keyed by the release event', async () => {
  const db = open(':memory:');
  const sent: any[] = [];
  const send = async (p: any) => { sent.push(p); return true; };
  const b: BranchInfo = { branch: 'ericb/ROWS-1-x', pr: 'rows-backend#2519', base: 'dev', notReady: false };
  const t0 = new Date('2026-12-18T15:00:00Z');
  assert.equal(await wakePushRelease(db, send, b, 2, '7@2026-12-18T14:00:00.000Z', t0), true);
  // same release retried: already delivered, still counts as sent (the row is marked woken)
  assert.equal(await wakePushRelease(db, send, b, 2, '7@2026-12-18T14:00:00.000Z', new Date(t0.getTime() + 60_000)), true);
  assert.equal(sent.length, 1);
  // second release later the same day, same branch, same count
  assert.equal(await wakePushRelease(db, send, b, 2, '7@2026-12-18T19:00:00.000Z', new Date(t0.getTime() + 5 * 3_600_000)), true);
  assert.equal(sent.length, 2);
  const rows = db.prepare("SELECT json_extract(data, '$.key') k FROM activity_log WHERE kind = 'github_writes.push_released'").all() as any[];
  assert.deepEqual(rows.map((r) => r.k).sort(), ['7@2026-12-18T14:00:00.000Z', '7@2026-12-18T19:00:00.000Z']);
});

test('a push wake that did not go out returns false, so the github_held row is not marked woken', async () => {
  const db = open(':memory:');
  const b: BranchInfo = { branch: 'ericb/ROWS-2-y', pr: 'rows-backend#2095', base: 'dev', notReady: false };
  assert.equal(await wakePushRelease(db, async () => false, b, 1, '9@2026-12-18T14:00:00.000Z'), false);
  // end to end through the tick: the release mark reaches wakePush and a false result leaves the row held
  const file = join(dir(), 'github-writes.env');
  writeFileSync(file, 'GITHUB_WRITES=on\n');
  resetGithubHeldState();
  const seen: (string | undefined)[] = [];
  const t = new Date('2026-12-18T15:00:00Z');
  // Held while writes are closed, then released when they open (while on, a local commit is not a held push).
  const d = { listBranches: async () => [b], unpushed: () => 1, wakePush: async (_b: BranchInfo, _n: number, rel?: string) => { seen.push(rel); return false; }, file };
  writeFileSync(file, 'GITHUB_WRITES=off');
  await githubHeldTick(db, d, new Date('2026-12-18T14:59:00Z'));
  writeFileSync(file, 'GITHUB_WRITES=on');
  await githubHeldTick(db, d, t);
  const row = db.prepare("SELECT id, state, updated_at FROM github_held WHERE key = 'push:ericb/ROWS-2-y'").get() as any;
  assert.equal(row.state, 'held');
  assert.deepEqual(seen, [row.id + '@' + row.updated_at]);
});

// ---- reply cards without options ----
test('ab build decision with post_text + answers_comment and no options fills glance.outcomes and what_happens_after', () => {
  const b: any = buildCard('decision', {
    title: 'Reply to the reviewer about the retry count',
    feature_summary: 'The nightly vendor sync retries a failed page before it gives up.',
    context: 'A teammate asked on the vendor sync PR why the sync retries twice. Two retries cover the short outages seen so far, and the reply says so.',
    question: 'Post this reply to the retry question on [#1234](https://github.com/ROWSHR/rows-backend/pull/1234)?',
    answers_comment: { author: 'teammate', pr: 1234, path: 'app/Sync.php', line: 12, url: 'https://github.com/ROWSHR/rows-backend/pull/1234#discussion_r99', body: 'Why two retries?' },
    post_text: 'Two retries cover the short outages we have seen so far.',
  }, { bot: 'Engineer', pr: 1234, topic: 'retry-reply' });
  assert.equal(b.ok, true, JSON.stringify(b.errors));
  assert.deepEqual(b.card.glance.outcomes.map((o: any) => o.id), ['post', 'dont']);
  assert.match(b.card.what_happens_after, /Post sends the reply/);
});

// ---- blockquote wrapping ----
test('a long blockquote paragraph keeps "> " on every wrapped piece', () => {
  const q = '> ' + Array.from({ length: 12 }, (_, i) => 'This is quoted sentence number ' + i + ' from the reviewer about the accrual export behavior and its edge cases.').join(' ');
  assert.ok(q.length > 280);
  const out = splitLongParagraphs('Summary of the feature in plain words.\n\n' + q);
  const pieces = out.split('\n').filter((l) => l.trim() !== '');
  for (const l of pieces.slice(1)) assert.match(l, /^>/, out);
  assert.ok(pieces.filter((l) => /^> \S/.test(l)).length >= 2, out);
});

// ---- refusal wake debounce ----
test('a parked refusal wake is dropped when the same card succeeds within 2 minutes, and fires when it does not', async () => {
  const db = open(':memory:');
  const t0 = new Date('2026-12-21T18:00:00Z');
  const f = { kind: 'refusal', ref: 'Engineer:build', error: 'rule bad_triage: x' };
  deferRefusalWake(db, 'engineer-pr-1-a', f, t0);
  deferRefusalWake(db, 'engineer-pr-2-b', f, t0);
  assert.equal(clearRefusalWake(db, ['engineer-pr-1-a']), 1);
  assert.deepEqual(await flushRefusalWakes(db, new Date(t0.getTime() + 60_000)), []);
  assert.deepEqual(await flushRefusalWakes(db, new Date(t0.getTime() + REFUSAL_DEBOUNCE_MS + 1000)), ['engineer-pr-2-b']);
  assert.equal((db.prepare('SELECT count(*) c FROM refusal_debounce').get() as any).c, 0);
});

test('ab build: a second refusal of a card parks its wake; a later successful build of the same card drops it', () => {
  const d = dir();
  const dbPath = join(d, 'board.db');
  open(dbPath);
  const env = { ...process.env, AGENT_BOARD_DB: dbPath, AGENT_BOT: 'Engineer', AB_NO_SERVER: '1' };
  const run = (prose: object, ...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', 'build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--id', 'engineer-pr-9001-debounce', ...args], { env, encoding: 'utf8', input: JSON.stringify(prose) });
  const bad = { title: 'Vendor sync retry choice', context: 'Too short.' };
  run(bad); const second = run(bad);
  assert.notEqual(second.status, 0);
  const db = open(dbPath);
  const parked = () => (db.prepare('SELECT card_id FROM refusal_debounce').all() as any[]).map((r) => r.card_id);
  assert.deepEqual(parked(), ['engineer-pr-9001-debounce']);
  const good = run({ title: 'Vendor sync retry choice', feature_summary: 'The nightly vendor sync retries a failed page before it gives up.', context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows.', question: 'How many times should the nightly vendor sync retry a failed page?', options: [{ label: 'Twice', happens: 'Two retries, then skip' }, { label: 'Five times', happens: 'Five retries, then skip' }] });
  assert.equal(good.status, 0, good.stderr + good.stdout);
  assert.deepEqual(parked(), []);
});

// ---- feature_summary ----
test('feature_summary is required on Engineer decision cards and opens context; other bots are not required to give it', () => {
  const prose = { title: 'Vendor sync retry choice', context: '> Why does the sync retry twice?\n\n**Bottom line:** two retries cover short outages.', question: 'How many times should the nightly vendor sync retry a failed page?', options: [{ label: 'Twice', happens: 'Two retries, then skip' }, { label: 'Five times', happens: 'Five retries, then skip' }] };
  const missing: any = buildCard('decision', prose as any, { bot: 'Engineer', pr: 9001, topic: 'retry' });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e: any) => e.code === 'missing_feature_summary'));
  const multi: any = buildCard('decision', { ...prose, feature_summary: 'One line.\nAnother' } as any, { bot: 'Engineer', pr: 9001, topic: 'retry' });
  assert.ok(multi.errors.some((e: any) => e.code === 'missing_feature_summary'));
  const ok: any = buildCard('decision', { ...prose, feature_summary: 'The nightly vendor sync retries a failed page before it gives up' } as any, { bot: 'Engineer', pr: 9001, topic: 'retry' });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.ok(ok.card.context.startsWith('The nightly vendor sync retries a failed page before it gives up.\n\n> Why'), ok.card.context);
  assert.equal(ok.card.feature_summary, undefined);
  const planner: any = buildCard('decision', prose as any, { bot: 'Planner', pr: 9001, topic: 'retry' });
  assert.equal(planner.ok, true, JSON.stringify(planner.errors));
  assert.equal(planner.card.context, prose.context);
  const schema: any = cardSchema('decision');
  assert.ok(JSON.stringify(schema.kinds.decision.prose).includes('feature_summary'));
  assert.ok(schema.kinds.decision.example.card.context.startsWith('The nightly vendor sync retries a failed page before it gives up.'));
});
