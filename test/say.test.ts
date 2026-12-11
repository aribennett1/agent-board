import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv, clearStrikes } from './helpers.ts';
import { isStatement, isYourTurn } from '../src/card-lifecycle.ts';
import { liveView } from '../src/board-view.ts';
import { needsYou } from '../src/ui-modules.ts';
import { boardFeed } from '../src/ui-routes.ts';
import { ticketCards } from '../src/planner-glance.ts';

// ab say: a statement that answers Eric's question is a sidebar notification, the same ui_notifications row as ab notify.
// Every child runs with telemetry off (abEnv) against a temp DB, never the live one.

// A statement is a notification only when it answers a question Eric asked (src/notices.ts): each db is seeded with his free-text asks,
// and every say/notify here answers the next one (--answers), so these tests cover the notification path. The activity path (no
// question) is covered in test/attention-auth.test.ts and test/ci-status-notice.test.ts.
const nextAsk = new Map<string, number>();
const withAnswers = (dbPath: string, args: string[]) => {
  if (!['say', 'notify'].includes(args[0]) || args.includes('--answers') || args.includes('--no-answers')) return args.filter((a) => a !== '--no-answers');
  const n = (nextAsk.get(dbPath) ?? 0) + 1;
  nextAsk.set(dbPath, n);
  return [...args, '--answers', `ask-${n}`];
};
const ab = (dbPath: string, ...rawArgs: string[]) => {
  const args = withAnswers(dbPath, rawArgs);
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};
const ASKS = () => { const at = new Date(Date.now() - 3600_000).toISOString(); return Array.from({ length: 80 }, (_, i) => ({ id: `ask-${i + 1}`, item_key: 'decision:synthetic-question', at, kind: 'custom', text: 'Synthetic: how is it going?' })); };
const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-say-')), 'board.db');
  const db = open(dbPath);
  const at = new Date(Date.now() - 3600_000).toISOString();
  db.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ decisions: [], asks: ASKS() }), at);
  db.close();
  return dbPath;
};
const board = (dbPath: string) => {
  const db = open(dbPath);
  try { return JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined)?.json ?? '{"decisions":[]}'); } finally { db.close(); }
};
const TEXT = 'Merged the checkout image fix and the page now loads quickly again.';
const PR = 'https://github.com/ROWSHR/rows-backend/pull/2014';

// The script's own refusal notice (src/notices.ts, test/refusal-notice.test.ts) is not a statement, so it is left out here.
const notices = (dbPath: string) => {
  const db = open(dbPath);
  try { return db.prepare('SELECT id, bot, text, link, title, next_update, created_at, cleared_at FROM ui_notifications WHERE text NOT LIKE \'%refused by the linter%\' ORDER BY id').all() as any[]; } finally { db.close(); }
};
test('say creates a notification and prints its id; nothing lands in the card document', () => {
  const db = fresh();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT);
  assert.equal(r.code, 0, r.stderr);
  const [n] = notices(db);
  assert.equal(r.out.id, n.id);
  assert.deepEqual([n.bot, n.text, n.title, n.link, n.cleared_at], ['Engineer', TEXT, TEXT, null, null]);
  assert.ok(n.created_at);
  assert.deepEqual(board(db).decisions ?? [], []);
});

test('the title is the first sentence, kept as markdown', () => {
  const db = fresh();
  ab(db, 'say', '--bot', 'QA', '--text', `Merged [#2014](${PR}) today. The page loads quickly again now.`);
  assert.equal(notices(db)[0].title, `Merged [#2014](${PR}) today.`);
});

test('say keeps a PR link or a known card id as --ref, and refuses anything else', () => {
  const db = fresh();
  const first = ab(db, 'say', '--bot', 'QA', '--text', TEXT, '--ref', PR);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(notices(db)[0].link, PR);
  const card = { id: 'qa-known', title: 't', created_at: '2026-11-26T09:00:00Z' };
  const d = open(db);
  d.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify({ decisions: [card], asks: ASKS() }));
  d.close();
  const byCard = ab(db, 'say', '--bot', 'QA', '--text', 'Followed up on the earlier update as promised.', '--ref', 'qa-known');
  assert.equal(byCard.code, 0, byCard.stderr);
  assert.equal(notices(db)[1].link, 'qa-known');
  const unknown = ab(db, 'say', '--bot', 'QA', '--text', TEXT, '--ref', 'qa-no-such-card');
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /not a card on the board/);
  const junk = ab(db, 'say', '--bot', 'QA', '--text', TEXT, '--ref', 'not a link');
  assert.equal(junk.code, 2);
  assert.equal(notices(db).length, 2);
});

test('say --check refuses an unknown card id like the real post, and names the PR link when the id has one (Engineer bad_ref twice, Dec 7 2026)', () => {
  const db = fresh();
  const checked = ab(db, 'say', '--check', '--bot', 'Engineer', '--text', TEXT, '--ref', 'engineer-pr-1976-no-such-card');
  assert.equal(checked.code, 1);
  assert.match(checked.stderr, /not a card on the board/);
  assert.match(checked.stderr, /--ref https:\/\/github\.com\/ROWSHR\/rows-backend\/pull\/1976/);
  const real = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT, '--ref', 'engineer-pr-1976-no-such-card');
  assert.equal(real.code, 2);
  assert.match(real.stderr, /pull\/1976/);
  const plain = ab(db, 'say', '--check', '--bot', 'QA', '--text', TEXT, '--ref', 'qa-no-such-card');
  assert.equal(plain.code, 1);
  assert.match(plain.stderr, /wake item key/);
  assert.equal(notices(db).length, 0);
});

test('say --ref with the card id a wake named (not raised yet) is stored as that wake item key, not refused (Engineer bad_ref, Dec 8 2026 4:07 PM ET)', () => {
  const db = fresh();
  const d = open(db);
  d.prepare("INSERT INTO wake_targets (key, kind, bot, item_key, pr, label, link, woken_at, updated_at, wake_kind, item_ref) VALUES ('pr:Engineer:prc:rows-backend/2014:r62', 'pr', 'Engineer', 'prc:rows-backend/2014:r62', 'rows-backend#2014', '#2014 review 62', ?, 'x', 'x', 'act', 'rows-backend#2014 review 62 by teammate-a -> card engineer-prc-2014-r62 (re-raise this id)')").run(PR + '#pullrequestreview-62');
  d.close();
  const checked = ab(db, 'say', '--check', '--bot', 'Engineer', '--text', TEXT, '--ref', 'engineer-prc-2014-r62');
  assert.equal(checked.code, 0, checked.stderr);
  const real = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT, '--ref', 'engineer-prc-2014-r62');
  assert.equal(real.code, 0, real.stderr);
  assert.equal(notices(db)[0].link, 'prc:rows-backend/2014:r62');
  const other = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT, '--ref', 'engineer-prc-2014-r63');
  assert.equal(other.code, 2);
  assert.match(other.stderr, /not a card on the board/);
});

test('say --ref accepts a wake item key, and stores decision:<id> as the bare card id', () => {
  const db = fresh();
  const card = { id: 'qa-known', title: 't', created_at: '2026-11-26T09:00:00Z' };
  const d = open(db);
  d.prepare("INSERT OR REPLACE INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x')").run(JSON.stringify({ decisions: [card], asks: ASKS() }));
  d.close();
  const byKey = ab(db, 'say', '--bot', 'QA', '--text', 'Followed up on the earlier update as promised.', '--ref', 'decision:qa-known');
  assert.equal(byKey.code, 0, byKey.stderr);
  assert.equal(notices(db)[0].link, 'qa-known');
  assert.equal(byKey.out.ref, 'qa-known');
  const prKey = ab(db, 'say', '--bot', 'QA', '--text', 'Left a note on the pull request as asked.', '--ref', 'pr:rows-backend/1917');
  assert.equal(prKey.code, 0, prKey.stderr);
  assert.equal(notices(db)[1].link, 'pr:rows-backend/1917');
  const comment = ab(db, 'say', '--bot', 'Engineer', '--text', 'Handling this review comment on the branch now.', '--ref', 'prc:rows-backend/1917:31');
  assert.equal(comment.code, 0, comment.stderr);
  assert.equal(notices(db)[2].link, 'prc:rows-backend/1917:31');
  const check = ab(db, 'say', '--bot', 'Engineer', '--text', 'The failing Tests check is being fixed now.', '--ref', 'chk:rows-backend/1917:Tests');
  assert.equal(check.code, 0, check.stderr);
  assert.equal(notices(db)[3].link, 'chk:rows-backend/1917:Tests');
});

test('say lints the text like raise: bare #NNNN and ticket refs, length, empty, paragraph size', () => {
  const db = fresh();
  const bad = (args: string[], re: RegExp) => {
    clearStrikes(db);
    const r = ab(db, 'say', ...args);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, re);
    assert.match(r.stderr, /NOT POSTED/);
    assert.equal(r.out, null);
  };
  bad(['--bot', 'QA', '--text', '   '], /--text is required/);
  bad(['--bot', 'QA'], /--text is required/);
  bad(['--bot', 'QA', '--text', 'word '.repeat(200)], /chars; keep it to 800/);
  bad(['--bot', 'QA', '--text', 'word '.repeat(70)], /paragraph of/);
  bad(['--bot', 'Nobody', '--text', TEXT], /--bot/);
  bad(['--text', TEXT], /--bot/);
  assert.equal(ab(db, 'say', '--bot', 'QA', '--text', `Fixed it in [#2014](${PR}) and the build is green.`).code, 0);
  assert.equal(notices(db).length, 1, 'refused says write nothing');
  // A bare ticket id is linked, not refused (its link has one fixed shape).
  assert.equal(ab(db, 'say', '--bot', 'QA', '--text', 'This one is for ROWS-5207 and it is done now.').code, 0);
  assert.ok(notices(db).some((n: any) => String(n.text).includes('[ROWS-5207](https://linear.app/rows/issue/ROWS-5207)')));
  // A bare PR number is linked too: to the --ref's repo, else rows-backend (Dec 1 2026 Engineer refusal).
  assert.equal(ab(db, 'say', '--bot', 'QA', '--text', 'Fixed it in #2014 and the build is green again.').code, 0);
  assert.ok(notices(db).some((n: any) => String(n.text).includes('[#2014](https://github.com/ROWSHR/rows-backend/pull/2014)')));
  assert.equal(ab(db, 'say', '--bot', 'QA', '--text', 'Fixed it in #2016 and the build is green again.', '--ref', 'pr:rows-api/2016').code, 0);
  assert.ok(notices(db).some((n: any) => String(n.text).includes('[#2016](https://github.com/ROWSHR/rows-api/pull/2016)')));
  // A bare PR number in --title is linked the same way, not refused by ticket_link (Dec 1 2026 8 PM Engineer refusal).
  assert.equal(ab(db, 'say', '--bot', 'Engineer', '--title', 'Rebuilt #2016 on the new base', '--text', 'The branch is rebased and the build is green again.').code, 0);
  assert.ok(notices(db).some((n: any) => String(n.title).includes('[#2016](https://github.com/ROWSHR/rows-backend/pull/2016)')));
});

test('a say refusal exits non-zero with NOT POSTED and no ok:true, including a long paragraph', () => {
  const db = fresh();
  const para = ab(db, 'say', '--bot', 'QA', '--text', 'word '.repeat(70));
  assert.equal(para.code, 2);
  assert.match(para.stderr, /NOT POSTED/);
  assert.match(para.stderr, /paragraph of/);
  assert.deepEqual(notices(db), []);
});

test('say rejects options and question flags with a clear error', () => {
  const db = fresh();
  for (const flag of ['--options', '--question', '--option', '--multi']) {
    clearStrikes(db);
    const r = ab(db, 'say', '--bot', 'Planner', '--text', TEXT, flag, 'x');
    assert.equal(r.code, 2, flag);
    assert.match(r.stderr, new RegExp(`${flag} is not allowed: a statement has no options and no question`));
  }
  const stray = ab(db, 'say', '--bot', 'Planner', '--text', TEXT, 'extra');
  assert.equal(stray.code, 2);
  assert.deepEqual(notices(db), []);
});

test('a legacy statement card (not yet migrated) is never his turn: needsYou, the live board, My PRs and ticket cards all leave it out', async () => {
  const stored = { id: 'planner-say-1', kind: 'statement', title: 'Update', text: TEXT, ref: PR, raised_by: 'Planner', created_at: '2026-11-26T09:00:00Z', updated_at: '2026-11-26T09:00:00Z' };
  assert.equal(isStatement(stored), true);
  assert.equal(isYourTurn(stored), false);
  const open = { id: 'planner-open', title: 'Open one', context: 'ctx', question: 'Q?', what_happens_after: 'then', options: [{ id: 'a', label: 'A' }], created_at: '2026-11-26T09:00:00Z' };
  assert.deepEqual(needsYou([stored, open] as any, {}).map((d: any) => d.id), ['planner-open']);
  // The live board no longer shows a statement card anywhere, and does not count it as open.
  const view = liveView({ decisions: [stored, open], asks: [], details: {}, glance: {} }) as any;
  assert.deepEqual(view.decisions.map((d: any) => d.id).sort(), ['planner-open']);
  assert.deepEqual(view.done_summary, { total: 0, by_bot: {} });

  const naming = { ...stored, id: 'engineer-say-x', raised_by: 'Engineer', card_ref: PR, group: 'pr:rows-backend/2014', title: 'Looking at #2014', text: 'PR #2014' };

  // My PRs: no blocker or card comes from a statement tied to the PR.
  const feed = open_(':memory:');
  const mine = { repo: 'rows-backend', repo_full: 'ROWSHR/rows-backend', number: 2014, title: 'ROWS-1 Rounding', link: PR, author: 'alice', who: 'Involves you', state: 'draft', ci: 'passing', checks: { passed: 1, failed: 0, pending: 0, failing: [] }, unresolved_count: 0, mergeable: 'MERGEABLE', branch: 'abc-1', base: 'main', head_sha: 'abc1234', updated_at: new Date().toISOString() };
  feed.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, 'x')").run(JSON.stringify({ tickets: [], mine: [mine], others: [], github: { ok: true } }));
  const statusWith = (decisions: unknown[]) => {
    feed.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, 'x') ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify({ decisions, glance: {}, asks: ASKS() }));
    return (boardFeed(feed).glance.mine as any[])[0].my_status;
  };
  assert.deepEqual(statusWith([{ ...naming, group: 'ROWS-1' }]), statusWith([]));

  assert.deepEqual(ticketCards([{ ...naming, group: 'ROWS-1' }, { id: 'planner-ROWS-1-a', group: 'ROWS-1' }], 'ROWS-1').map((d) => d.id), ['planner-ROWS-1-a']);
});
const open_ = open;

test('a say notice is dismissed like an ab notify notice (the same clear route sets cleared_at)', () => {
  const db = fresh();
  ab(db, 'say', '--bot', 'QA', '--text', TEXT);
  const d = open(db);
  d.prepare('UPDATE ui_notifications SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL').run('2026-11-26T10:00:00Z', notices(db)[0].id);
  d.close();
  assert.equal(notices(db)[0].cleared_at, '2026-11-26T10:00:00Z');
});

// The board confirms every post by reading the row back: stdout gains posted{}, stderr has exactly one POSTED line, a failed write is NOT POSTED.
import { spawnSync } from 'node:child_process';
const run = (dbPath: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...withAnswers(dbPath, args)], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '', AB_PUBLIC_URL: 'http://board.example.test:9' }, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
const posted = (s: string) => s.split('\n').filter((l) => l.startsWith('POSTED '));

test('say: posted{} in stdout JSON and exactly one POSTED line on stderr', () => {
  const db = fresh();
  const r = run(db, 'say', '--bot', 'Engineer', '--text', TEXT);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.deepEqual(out.posted, { kind: 'notice', id: String(out.id), at: out.created_at, link: 'http://board.example.test:9' });
  assert.deepEqual(posted(r.stderr), [`POSTED notice ${out.id} ${out.created_at} http://board.example.test:9`]);
});

test('raise: posted{} with the card link, one POSTED line, existing fields unchanged', () => {
  const db = fresh();
  const card = { id: 'planner-posted-1', title: 'Checkout image compression', context: 'The checkout page is slow because it loads every product image at full size before the page can be used.', question: 'Should we compress the images?', what_happens_after: 'The assistant starts compressing them.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'Hold' }], priority: 'medium', group: 'ROWS-5207', card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images' };
  const r = run(db, 'raise', '--bot', 'Planner', JSON.stringify(card));
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.card.decision_id, 'planner-posted-1');
  assert.equal(out.posted.kind, 'card');
  assert.equal(out.posted.link, 'http://board.example.test:9/#decision/planner-posted-1');
  assert.equal(posted(r.stderr).length, 1);
  assert.equal(posted(r.stderr)[0], `POSTED card planner-posted-1 ${out.posted.at} ${out.posted.link}`);
});

test('say: a write that fails exits non-zero with NOT POSTED and no ok:true', () => {
  const db = fresh();
  const d = open(db);
  d.exec("CREATE TRIGGER no_notes BEFORE INSERT ON ui_notifications BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
  d.close();
  const r = run(db, 'say', '--bot', 'QA', '--text', TEXT);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /NOT POSTED/);
  assert.doesNotMatch(r.stdout, /"ok":\s*true/);
  assert.equal(posted(r.stderr).length, 0);
});

test('raise: a write that fails exits non-zero with NOT POSTED and no ok:true', () => {
  const db = fresh();
  const d = open(db);
  d.exec("CREATE TRIGGER no_doc BEFORE INSERT ON ui_doc BEGIN SELECT RAISE(ABORT, 'forced failure'); END; CREATE TRIGGER no_doc_u BEFORE UPDATE ON ui_doc BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
  d.close();
  const card = { id: 'qa-posted-2', title: 'Checkout image compression', context: 'The checkout page is slow because it loads every product image at full size before the page can be used.', question: 'Should we compress the images?', what_happens_after: 'The assistant starts compressing them.', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'Hold' }], priority: 'medium', group: 'ROWS-5207', card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images' };
  const r = run(db, 'raise', '--bot', 'QA', JSON.stringify(card));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /NOT POSTED/);
  assert.doesNotMatch(r.stdout, /"ok":\s*true/);
});

const LONG = 'Sara Golub answered the ATS hire question on [#2122](https://github.com/ROWSHR/rows-backend/pull/2122): yes, someone who already holds that position can\'t be marked hired.';

test('a long first sentence stores no title and keeps the full text', () => {
  const db = fresh();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', LONG);
  assert.equal(r.code, 0, r.stderr);
  const [n] = notices(db);
  assert.equal(n.title, null);
  assert.equal(n.text, LONG);
});

test('--title is stored as given, and need not be a prefix of the text', () => {
  const db = fresh();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', LONG, '--title', 'Short complete line');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(notices(db)[0].title, 'Short complete line');
  assert.equal(r.out.title, 'Short complete line');
});

test('--title that is too long, blank or multi-line exits 2 and writes nothing', () => {
  const db = fresh();
  for (const t of ['x '.repeat(60).trim(), '   ', 'two\nlines']) {
    clearStrikes(db);
    const r = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT, '--title', t);
    assert.equal(r.code, 2, JSON.stringify(t));
    assert.match(r.stderr, /title/);
  }
  assert.deepEqual(notices(db), []);
});

test('--title links bare ticket or PR mentions like --text instead of refusing (Dec 1 2026 8 PM Engineer refusal)', () => {
  const db = fresh();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT, '--title', 'Merged ROWS-1234 today.');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(notices(db).some((n: any) => String(n.title).includes('[ROWS-1234](https://linear.app/rows/issue/ROWS-1234)')));
});

test('--title is not in the refused set, and the usage mentions it', () => {
  const db = fresh();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', TEXT, '--title', 'Ok', 'extra');
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.stderr, /--title is not allowed/);
  assert.match(r.stderr, /--title/);
});

test('notify is an alias of say: same row via --link or --ref, --next stored, POSTED line printed', () => {
  const dbPath = fresh();
  const run = (...args: string[]) => spawnSync(process.execPath, ['bin/ab.mjs', ...withAnswers(dbPath, args)], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' });
  const a = run('notify', '--bot', 'Planner', '--text', TEXT, '--link', PR, '--next', '1:15 PM ET');
  const b = run('say', '--bot', 'Planner', '--text', TEXT, '--ref', PR, '--next', '1:15 PM ET');
  assert.equal(a.status, 0);
  assert.equal(b.status, 0);
  assert.match(a.stderr, /POSTED/);
  const oa = JSON.parse(a.stdout);
  assert.ok(oa.posted);
  assert.equal(oa.next_update, '1:15 PM ET');
  assert.equal(oa.link, PR);
  const [r1, r2] = notices(dbPath);
  for (const k of ['bot', 'text', 'link', 'title', 'next_update']) assert.equal(r1[k], r2[k], k);
  assert.equal(r1.next_update, '1:15 PM ET');
  assert.equal(run('say', '--bot', 'Planner', '--text', TEXT, '--link', PR, '--ref', PR).status, 2);
  assert.equal(run('say', '--bot', 'Planner', '--text', TEXT, '--next', '  ').status, 2);
});

test('say splits an over-long prose paragraph at sentence ends instead of refusing it (Engineer say refused for 294 chars, Dec 1 2026)', () => {
  const db = fresh();
  const long = 'The time off screen shows each accrual policy with its balance. '.repeat(5).trim();
  const r = ab(db, 'say', '--bot', 'Engineer', '--text', long);
  assert.equal(r.code, 0, r.stderr);
  const [n] = notices(db);
  assert.ok(String(n.text).includes('\n\n'));
  assert.equal(String(n.text).replace(/\n\n/g, ' '), long);
});

test('say --text - reads the text from stdin, and empty stdin is refused as say_no_text (Engineer say_no_text, Dec 1 2026)', () => {
  const db = fresh();
  const run = (input: string) => {
    try { return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...withAnswers(db, ['say', '--bot', 'Engineer', '--text', '-'])], { env: { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8', input })), stderr: '' }; }
    catch (err: any) { return { code: err.status, out: null, stderr: String(err.stderr ?? '') }; }
  };
  const ok = run(TEXT + '\n');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(notices(db)[0].text, TEXT);
  const empty = run('');
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /--text - with a quoted heredoc/);
  assert.equal(notices(db).length, 1);
});
