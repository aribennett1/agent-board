import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prLifecycleEvents } from '../src/telemetry-board.ts';
import { parseLessonLog, parseRepeatedMisses } from '../src/learning-telemetry.ts';

const pr = (o: Record<string, unknown> = {}) => ({
  link: 'https://github.com/ROWSHR/rows-backend/pull/2100', author: 'teammate', branch: 'x/ROWS-123-thing', created_at: '2026-11-20T10:00:00Z',
  updated_at: '2026-11-29T10:00:00Z', who: 'Involves you', reviews: 1, comments: 2, unresolved_count: 0, ci: 'pending', review_decision: null,
  additions: 10, deletions: 2, files: 1, ...o,
});
const kinds = (evs: { kind: string }[]) => evs.map((e) => e.kind).sort();

test('PR lifecycle: no baseline -> only opened (createdAt, provider_reported), which backfills listed PRs', () => {
  const evs = prLifecycleEvents({}, { mine: [], others: [pr()] }, '2026-11-29T12:00:00Z');
  assert.deepEqual(kinds(evs), ['pr.opened']);
  assert.equal(evs[0].occurred_at, '2026-11-20T10:00:00Z');
  assert.equal(evs[0].value_kind, 'provider_reported');
  assert.equal(evs[0].pr, 'rows-backend#2100');
  assert.equal(evs[0].ticket, 'ROWS-123');
  assert.equal(evs[0].work_category, 'teammate_review');
});

test('PR lifecycle: review requested, review submitted, comments, CI, approved, inferred push, left feed', () => {
  const prev = { mine: [], others: [pr()] };
  const next = { mine: [], others: [pr({ who: 'Your review requested', reviews: 2, comments: 5, ci: 'passing', review_decision: 'APPROVED', additions: 14, updated_at: '2026-11-29T11:00:00Z' })] };
  const evs = prLifecycleEvents(prev, next, '2026-11-29T12:00:00Z');
  assert.deepEqual(kinds(evs), ['pr.approved', 'pr.ci', 'pr.comments', 'pr.opened', 'pr.push_inferred', 'pr.review_requested', 'pr.review_submitted']);
  const by = Object.fromEntries(evs.map((e) => [e.kind, e]));
  assert.equal(by['pr.ci'].outcome, 'passing');
  assert.deepEqual(by['pr.ci'].meta, { list: 'others', own: false, from: 'pending', to: 'passing' });
  assert.equal(by['pr.comments'].metrics!.delta, 3);
  assert.equal(by['pr.review_submitted'].outcome, 'approved');
  assert.equal(by['pr.push_inferred'].value_kind, 'inferred');
  const gone = prLifecycleEvents(next, { mine: [], others: [] }, '2026-11-29T13:00:00Z');
  assert.deepEqual(kinds(gone), ['pr.closed_or_merged']);
});

test('PR lifecycle uids are stable: the same observation twice gives the same event_uids (dedup)', () => {
  const prev = { mine: [], others: [pr()] };
  const next = { mine: [], others: [pr({ reviews: 3, ci: 'failing' })] };
  const a = prLifecycleEvents(prev, next, '2026-11-29T12:00:00Z').map((e) => e.event_uid).sort();
  const b = prLifecycleEvents(prev, next, '2026-11-29T12:05:00Z').map((e) => e.event_uid).sort();
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length);
});

test('lesson commits: added/changed/removed/renamed with blob hashes; non-lesson files ignored', () => {
  const z = '0'.repeat(40), b1 = 'a'.repeat(40), b2 = 'b'.repeat(40);
  const log = [
    'C\tc1\t2026-11-29T10:00:00-05:00',
    `:000000 100644 ${z} ${b1} A\tlessons/qa/new-lesson.md`,
    `:100644 100644 ${b1} ${b2} M\tlessons/shared/INDEX.md`,
    `:100644 100644 ${b1} ${b2} M\tops/start.sh`,
    '',
    'C\tc2\t2026-11-28T10:00:00-05:00',
    `:100644 000000 ${b1} ${z} D\tlessons/engineer/old.md`,
    `:100644 100644 ${b1} ${b1} R100\tlessons/qa/a.md\tlessons/qa/b.md`,
  ].join('\n');
  const evs = parseLessonLog(log);
  assert.deepEqual(evs.map((e) => e.kind), ['lesson.added', 'lesson.changed', 'lesson.removed', 'lesson.renamed']);
  assert.equal(evs[0].event_uid, 'lesson:c1:lessons/qa/new-lesson.md');
  assert.equal(evs[0].occurred_at, '2026-11-29T15:00:00.000Z');
  assert.equal((evs[0].meta as any).blob, b1);
  assert.equal((evs[2].meta as any).blob, null);
  assert.equal((evs[3].meta as any).renamed_from, 'lessons/qa/a.md');
});

test('repeated misses: one event per row, recurring when the same lesson id repeats; other tables ignored', () => {
  const md = [
    '# Repeated misses', '', '## Defects that got past an existing lesson', '',
    '| date | lesson id | bot | PR | retrieved? | followed? | why missed |', '|---|---|---|---|---|---|---|',
    '| 2026-11-26 | lock-pass | QA | https://github.com/ROWSHR/rows-backend/pull/2016 | yes | no | x |',
    '| 2026-11-27 | lock-pass | Engineer | https://github.com/ROWSHR/rows-backend/pull/2027 | no | no | y |',
    '', '## Lessons that cost more than they caught', '',
    '| 2026-11-29 | other | Engineer | https://github.com/ROWSHR/rows-backend/pull/2036 | z |',
  ].join('\n');
  const evs = parseRepeatedMisses(md);
  assert.deepEqual(evs.map((e) => e.outcome), ['first', 'recurring']);
  assert.equal(evs[1].bot, 'Engineer');
  assert.equal(evs[1].pr, 'rows-backend#2027');
  assert.equal((evs[0].meta as any).retrieved, 'yes');
  assert.equal(parseRepeatedMisses(md)[0].event_uid, evs[0].event_uid, 'stable uid');
});
