import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { destinationOf } from '../src/github-post.ts';
import { makeOriginalComments, withOriginals } from '../src/original-comment.ts';
import { abEnv, env, PRC_SHOWS } from './helpers.ts';

// Every review-reply card shows the comment it answers (Eric, Dec 31 2026 10:39 AM ET: "The card did not list bugbot's comment",
// engineer-prc-2446-5110451252). The board fills author and text for the page when the bot leaves them out; the stored card, where the
// reply posts, and the card's closed state stay as they were.

type Json = Record<string, any>;
const PR = 'https://github.com/ROWSHR/rows-backend/pull/2446';
const C1 = `${PR}#discussion_r5110451252`;
const BUGBOT = '### Reopen skips quietly restored non-exempt rates\n\n**Medium Severity**\n\n<!-- DESCRIPTION START -->\n`assertReopenAllowed()` only judges non-exempt rates that still overlap the company\'s today.\n<!-- DESCRIPTION END -->';
const SNIPPET = "### Reopen skips quietly restored non-exempt rates **Medium Severity** <!-- DESCRIPTION START --> `assertReopenAllowed()` only judges non-exempt rates that still overlap the company's today, and it c…";

// The card as Engineer re-raised it at 10:37 AM ET (kept in ui_tombstones after the 10:39 clear): one finding, in_reply_to only.
const INCIDENT: Json = {
  id: 'engineer-prc-2446-5110451252', title: `[#2446](${PR}) Bugbot: reopen doesn't check a pay rate it reopens`, raised_by: 'Engineer', group: '#2446', card_ref: PR,
  priority: 'medium', tier: 'quick', estimate: '2 min', sha: '6ec1b96efa89c5becb64e051259a421dc9a8ab63',
  context: 'Bugbot found a gap in the reopen check. When a closed employment is reopened, the check looks at each non-exempt rate only up to the end date the close gave it.',
  question: 'Build the reopen check fix for the open-ended pay rate and post this reply to Bugbot?',
  what_happens_after: 'I build the fix with a test, push it, and the reply posts and resolves the thread.', options: [],
  post_comments: [{ n: 1, label: 'Reply to Bugbot', path: 'app/Models/EmployeeCompany.php', line: 795, in_reply_to: 5110451252, severity: 'medium', context: 'Says what was fixed.',
    body: "Good catch. The reopen check now treats each rate that reopen will clear as open-ended. I added a test for this case." }],
  created_at: '2026-12-31T15:33:19.617Z',
};

const seen = (db: any, url: string, snippet: string, author = 'cursor', kind = 'review_comment') =>
  db.prepare('INSERT INTO pr_watch_seen (pr, kind, ext_id, author, url, snippet, first_seen, sent_at, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('rows-backend#2446', kind, url, author, url, snippet, '2026-12-31T15:33:20Z', '2026-12-31T15:33:20Z', 'sent');
const ghOf = (bodies: Record<string, { login: string; body: string } | Error>) => {
  const calls: string[] = [];
  const gh = async (args: string[]) => {
    calls.push(args.join(' '));
    const hit = bodies[args[1]];
    if (!hit) throw new Error('HTTP 404: Not Found');
    if (hit instanceof Error) throw hit;
    return JSON.stringify({ user: { login: hit.login }, body: hit.body });
  };
  return { gh, calls };
};
const settle = async (get: () => Promise<Json>, done: (v: Json) => boolean) => {
  for (let i = 0; i < 50; i++) { const v = await get(); if (done(v)) return v; await new Promise((r) => setTimeout(r, 5)); }
  return get();
};
function app(db: any, gh: (args: string[]) => Promise<string>, clock = env().clock) {
  const a = createApp(db, clock, { ui: { webhook: null, distDir: '/nonexistent', runAb: async () => ({ code: 0 }), originalGh: gh } });
  return { request: (p: string) => a.request(p), get: async (p: string) => (await a.request(p)).json() as Promise<Json> };
}
const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: '', stderr: String(err.stderr ?? '') };
  }
};
const storedBoard = (db: any) => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
const put = (db: any, b: Json) => db.prepare('INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify(b), 'now');

test('a per-finding reply raised with only in_reply_to shows the Bugbot comment: the stored excerpt at once, the full text after one GitHub read', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-original-')), 'board.db');
  open(dbPath).close();
  const { id: _id, raised_by: _r, created_at: _c, ...card } = INCIDENT;
  const r = ab(dbPath, 'raise', '--bot', 'Engineer', JSON.stringify({ id: INCIDENT.id, ...card, context: card.context + PRC_SHOWS }));
  assert.equal(r.code, 0, r.stderr);
  const db = open(dbPath);
  seen(db, C1, SNIPPET);
  const before = JSON.stringify(storedBoard(db));
  const { gh, calls } = ghOf({ 'repos/ROWSHR/rows-backend/pulls/comments/5110451252': { login: 'cursor[bot]', body: BUGBOT } });
  const a = app(db, gh);

  const first = (await a.get('/__ab/board')).decisions.find((d: Json) => d.id === INCIDENT.id);
  assert.ok(first, 'the raised card is on the board');
  const o1 = first.post_comments[0].original;
  assert.equal(o1.url, C1);
  assert.ok(o1.state === 'snippet' || o1.state === 'full', o1.state);
  if (o1.state === 'snippet') assert.equal(o1.author, 'cursor');

  const full = await settle(async () => (await a.get('/__ab/board')).decisions.find((d: Json) => d.id === INCIDENT.id), (d) => d.post_comments[0].original.state === 'full');
  assert.deepEqual(full.post_comments[0].original, { url: C1, author: 'cursor[bot]', body: BUGBOT, state: 'full' });
  await a.get('/__ab/board');
  assert.deepEqual(calls, ['api repos/ROWSHR/rows-backend/pulls/comments/5110451252'], 'read once, then served from pr_comment_originals');

  // Display only: the stored board, ?view=all (what bots read) and where the reply posts are as they were.
  assert.equal(JSON.stringify(storedBoard(db)), before);
  const all = (await a.get('/__ab/board?view=all')).decisions.find((d: Json) => d.id === INCIDENT.id);
  assert.equal(all.post_comments[0].original, undefined);
  assert.equal(all.post_comments[0].in_reply_to, 5110451252);
  db.close();
});

test('a single reply card (answers_comment with no author or body, filled by raise) shows the comment; posting still reads the inferred thread', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-original-')), 'board.db');
  open(dbPath).close();
  const url = `${PR}#discussion_r777`;
  const r = ab(dbPath, 'raise', '--bot', 'Engineer', JSON.stringify({
    id: 'engineer-prc-2446-777', title: `[#2446](${PR}) Reply to Sam about the null check`, group: '#2446', card_ref: PR, priority: 'medium',
    context: 'Sam asked whether the null check is still needed after the refactor. It is: the importer still passes null for old rows.' + PRC_SHOWS,
    question: 'Post this reply to Sam?', what_happens_after: 'The reply posts in his thread.',
    options: [{ id: 'post', label: 'Post', post_text: 'Still needed: old imports pass null here.' }, { id: 'dont', label: "Don't post" }],
  }));
  assert.equal(r.code, 0, r.stderr);
  const db = open(dbPath);
  const stored = storedBoard(db).decisions.find((d: Json) => d.id === 'engineer-prc-2446-777');
  assert.deepEqual(stored.answers_comment, { pr: 2446, url }, 'raise fills only where it posts');
  const { gh } = ghOf({ 'repos/ROWSHR/rows-backend/pulls/comments/777': { login: 'sam', body: 'Is this null check still needed?' } });
  const a = app(db, gh);
  const d = await settle(async () => (await a.get('/__ab/board')).decisions.find((x: Json) => x.id === 'engineer-prc-2446-777'), (x) => x.original_comment?.state === 'full');
  assert.deepEqual(d.original_comment, { url, author: 'sam', body: 'Is this null check still needed?', state: 'full' });
  assert.deepEqual(d.answers_comment, { pr: 2446, url }, 'answers_comment is sent as stored');
  assert.deepEqual(destinationOf(storedBoard(db).decisions.find((x: Json) => x.id === 'engineer-prc-2446-777')), { repo: 'rows-backend', pr: 2446, replyTo: '777', inferred: true });
  db.close();
});

test('a multi-finding card shows each finding its own comment; a new review comment (no in_reply_to) gets none', async () => {
  const e = env();
  seen(e.db, `${PR}#discussion_r11`, 'first bug…');
  put(e.db, { decisions: [{ ...INCIDENT, id: 'engineer-prc-2446-11', post_comments: [
    { n: 1, label: '#1 Reply', path: 'a.php', line: 1, in_reply_to: 11, body: 'Fixed one.', context: 'x' },
    { n: 2, label: '#2 Reply', path: 'b.php', line: 2, in_reply_to: '12', body: 'Fixed two.', context: 'y' },
    { n: 3, label: '#3 New', path: 'c.php', line: 3, body: 'What do you think about a guard here?', context: 'z' },
  ] }] });
  const { gh, calls } = ghOf({
    'repos/ROWSHR/rows-backend/pulls/comments/11': { login: 'cursor[bot]', body: 'First bug, full.' },
    'repos/ROWSHR/rows-backend/pulls/comments/12': { login: 'zedatrix', body: 'Second point.' },
  });
  const a = app(e.db, gh, e.clock);
  const d = await settle(async () => (await a.get('/__ab/board')).decisions[0], (x) => x.post_comments.slice(0, 2).every((f: Json) => f.original.state === 'full'));
  assert.deepEqual(d.post_comments.map((f: Json) => f.original && [f.original.author, f.original.body]), [['cursor[bot]', 'First bug, full.'], ['zedatrix', 'Second point.'], undefined]);
  assert.deepEqual(d.post_comments.map((f: Json) => f.in_reply_to), [11, '12', undefined], 'each finding keeps its own in_reply_to');
  assert.equal(calls.length, 2);
});

test('the cleared incident card reads back from its tombstone with the Bugbot comment, and stays cleared', async () => {
  const e = env();
  put(e.db, { decisions: [] });
  const tomb = JSON.stringify({ id: INCIDENT.id, reason: "Repeat of Bugbot's Dec 23 comment 5038215199.", at: '2026-12-31T15:39:59.200Z', card: INCIDENT });
  e.db.prepare('INSERT INTO ui_tombstones (card_id, json) VALUES (?, ?)').run(INCIDENT.id, tomb);
  seen(e.db, C1, SNIPPET);
  const { gh } = ghOf({ 'repos/ROWSHR/rows-backend/pulls/comments/5110451252': { login: 'cursor[bot]', body: BUGBOT } });
  const a = app(e.db, gh, e.clock);
  const d = await settle(() => a.get(`/__ab/decision?id=${INCIDENT.id}`), (x) => x.post_comments?.[0]?.original?.state === 'full');
  assert.equal(d.post_comments[0].original.body, BUGBOT);
  assert.equal(d.cleared.at, '2026-12-31T15:39:59.200Z');
  assert.equal((e.db.prepare('SELECT json FROM ui_tombstones WHERE card_id = ?').get(INCIDENT.id) as Json).json, tomb, 'the tombstone is not rewritten');
  assert.deepEqual(storedBoard(e.db).decisions, [], 'not reopened');
  assert.ok(!(await a.get('/__ab/board')).decisions.some((x: Json) => x.id === INCIDENT.id));
});

test('a GitHub read that fails says so on the card, is not retried on every poll, and is retried after its backoff', async () => {
  const e = env();
  let t = Date.parse('2026-12-31T16:00:00Z');
  let fail: Error | null = new Error('HTTP 502: Bad Gateway');
  const calls: string[] = [];
  const oc = makeOriginalComments(e.db, { now: () => t, autoDrain: false, gh: async (args) => { calls.push(args[1]); if (fail) throw fail; return JSON.stringify({ user: { login: 'ann' }, body: 'Why not cache it?' }); } });
  const url = `${PR}#issuecomment-42`;
  seen(e.db, `${PR}#discussion_r9`, 'short excerpt…', 'sam');
  assert.equal(oc.get(url).state, 'loading');
  await oc.drain();
  const failed = oc.get(url);
  assert.equal(failed.state, 'unavailable');
  assert.match(failed.note!, /Couldn't load the full comment from GitHub \(HTTP 502/);
  await oc.drain();
  assert.deepEqual(calls, ['repos/ROWSHR/rows-backend/issues/comments/42'], 'no retry inside the backoff');
  fail = null;
  t += 61_000;
  oc.get(url);
  await oc.drain();
  assert.deepEqual(oc.get(url), { url, author: 'ann', body: 'Why not cache it?', state: 'full' });
  // A failure with a stored excerpt keeps showing the excerpt, marked as such.
  fail = new Error('HTTP 502');
  oc.get(`${PR}#discussion_r9`);
  await oc.drain();
  const ex = oc.get(`${PR}#discussion_r9`);
  assert.equal(ex.state, 'snippet');
  assert.equal(ex.body, 'short excerpt…');
  assert.match(ex.note!, /Couldn't load the full comment/);
});

test('reviews and rate limits: a review URL reads the review; a rate limit pauses every read', async () => {
  const e = env();
  const t = Date.parse('2026-12-31T16:00:00Z');
  const calls: string[] = [];
  const oc = makeOriginalComments(e.db, { now: () => t, autoDrain: false, gh: async (args) => { calls.push(args[1]); throw new Error('API rate limit exceeded for user'); } });
  oc.get(`${PR}#pullrequestreview-5`);
  oc.get(`${PR}#discussion_r6`);
  await oc.drain();
  assert.deepEqual(calls, ['repos/ROWSHR/rows-backend/pulls/2446/reviews/5'], 'the second read waits out the pause');
  assert.equal(oc.queued(), 1);
});

test('a bot-given author and body are used as given, with no GitHub read; a stored full read survives a restart', async () => {
  const e = env();
  const { gh, calls } = ghOf({ 'repos/o/r/pulls/comments/3': { login: 'ann', body: 'Full.' } });
  const b = { decisions: [{ id: 'x', answers_comment: { author: 'ann', pr: 1, url: 'https://github.com/o/r/pull/1#discussion_r2', body: 'Given.' }, post_text: 'Ok.' }] };
  const oc = makeOriginalComments(e.db, { gh, autoDrain: false });
  const stub = { decisions: [{ id: 'y', detail_deferred: true, answers_comment: { pr: 1, url: 'https://github.com/o/r/pull/1#discussion_r4' } }] };
  assert.equal(withOriginals(stub, oc).decisions[0].original_comment, undefined, 'a stub is filled when its whole card is fetched');
  assert.equal(oc.queued(), 0);
  assert.deepEqual(withOriginals(b, oc).decisions[0].original_comment, { url: 'https://github.com/o/r/pull/1#discussion_r2', author: 'ann', body: 'Given.', state: 'full' });
  oc.get('https://github.com/o/r/pull/1#discussion_r3');
  await oc.drain();
  assert.equal(calls.length, 1);
  const again = makeOriginalComments(e.db, { gh, autoDrain: false });
  assert.equal(again.get('https://github.com/o/r/pull/1#discussion_r3').state, 'full');
  assert.equal(again.queued(), 0);
  assert.equal(calls.length, 1);
});
