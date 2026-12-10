// The card contract (Eric, Dec 10 2026 10:20 AM ET): one schema from the validator, builders that fill the mechanical fields, structured errors,
// terminal answered / identical refusals, one correction and then a blocker. Replays the shapes of Engineer's Dec 9 refusals as SYNTHETIC cards
// (no real card text: this repo is public).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { BUILD_KINDS, buildCard, cardSchema, exampleOf } from '../src/card-builders.ts';
import { errorClass, fieldOf, raiseError } from '../src/card-errors.ts';
import { PARA_MAX, lintRaise, raiseShapeError, words } from '../src/raise-core.ts';

const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-contract-')), 'board.db'); open(p).close(); return p; };
const ab = (db: string, bot: string | undefined, args: string[], input?: string) => {
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' } as NodeJS.ProcessEnv;
  delete env.AGENT_BOT; delete env.CURSOR_CONVERSATION_ID; delete env.AB_LEGACY_STRIKES;
  if (bot) env.AGENT_BOT = bot;
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input });
  const last = r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  let json: any = null; try { json = JSON.parse(r.stdout); } catch { try { json = last ? JSON.parse(last) : null; } catch { json = null; } }
  return { code: r.status ?? 1, stderr: r.stderr, stdout: r.stdout, json };
};
const notices = (db: string) => (open(db).prepare("SELECT text FROM ui_notifications WHERE text LIKE '%refused by the linter%'").all() as { text: string }[]).length;
const boardCard = (db: string, id: string) => {
  const row = open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  return row ? (JSON.parse(row.json).decisions as any[]).find((d) => d.id === id) : undefined;
};
const sentence = (n: number, w: string) => (w + ' ').repeat(n).trim() + '.';
const allWords = (v: string[]): string => v.join(' ').match(/\p{L}+/gu)!.join(' ');

const base = (extra: Record<string, unknown> = {}) => ({
  id: 'engineer-pr-9001-shape', title: 'Vendor sync retry choice', group: '#9001', link: 'https://github.com/ROWSHR/rows-backend/pull/9001', priority: 'medium',
  context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows on bad nights.',
  question: 'How many times should the nightly vendor sync retry a failed page?', what_happens_after: 'Engineer sets the retry count and pushes the change.',
  options: [{ id: 'two', label: 'Twice' }, { id: 'five', label: 'Five times' }],
  tier: 'decision', estimate: '1 min',
  glance: { asking: 'Pick the vendor sync retry count', outcomes: [{ id: 'two', happens: 'Two retries, then skip' }, { id: 'five', happens: 'Five retries, then skip' }] },
  ...extra,
});

test('Dec 9 long_paragraph shapes: over-long question, after, glance and recommendation prose is split at sentence ends, with no word lost', () => {
  const long = [sentence(30, 'retry'), sentence(30, 'skip'), sentence(20, 'report')].join(' ');   // three sentences, about 400 chars
  assert.ok(long.length > PARA_MAX);
  const d: any = base({
    question: 'How many times should the nightly vendor sync retry? ' + long,
    what_happens_after: long, recommendation: { id: 'two', reason: long },
    glance: { asking: long, outcomes: [{ id: 'two', happens: long }, { id: 'five', happens: 'Five retries, then skip' }] },
  });
  const before = allWords([d.question, d.what_happens_after, d.recommendation.reason, d.glance.asking, d.glance.outcomes[0].happens]);
  assert.equal(lintRaise(d, 'raise'), null);
  assert.equal(allWords([d.question, d.what_happens_after, d.recommendation.reason, d.glance.asking, d.glance.outcomes[0].happens]), before, 'no text dropped');
  for (const t of [d.question, d.what_happens_after, d.recommendation.reason, d.glance.asking, d.glance.outcomes[0].happens]) assert.match(t, /\n\n/);
});

test('quality is not weakened: one over-long sentence and an over-long option label are still refused, naming the field', () => {
  const one = sentence(70, 'retry');   // one sentence, 420 chars: nothing to split at
  const q = lintRaise(base({ what_happens_after: one }) as any, 'raise');
  assert.equal(q?.rule, 'long_paragraph');
  assert.equal(raiseError(q!.rule!, q!.msg).field, 'what_happens_after');
  const lab = lintRaise(base({ options: [{ id: 'two', label: one }, { id: 'five', label: 'Five times' }] }) as any, 'raise');
  assert.equal(lab?.rule, 'long_paragraph');
  assert.equal(raiseError(lab!.rule!, lab!.msg).field, 'options.two');
  assert.equal(raiseError(lab!.rule!, lab!.msg).class, 'format');
});

test('a refusal prints a structured error with code, class, field path and hint, and lists every problem at once', () => {
  const db = fresh();
  const d = base({ options: [{ id: 'two', label: 'Twice' }], priority: 'urgent' });
  const r = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', JSON.stringify(d)]);
  assert.equal(r.code, 2);
  assert.equal(r.json.ok, false);
  assert.ok(r.json.errors.length >= 2, r.stdout);
  for (const e of r.json.errors) { assert.ok(e.code && e.class && e.field && e.hint, JSON.stringify(e)); assert.equal(e.retry, 'once'); }
  assert.ok(r.json.errors.some((e: any) => e.field === 'options'));
});

test('no refusal is unclassified: bad JSON gets not_json, and a bare usage refusal gets usage_<cmd>', () => {
  const db = fresh();
  const r = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', '{not json']);
  assert.equal(r.code, 2);
  assert.equal(r.json.error.code, 'not_json');
  const s = ab(db, 'Engineer', ['schema', 'nonsense']);
  assert.equal(s.code, 2);
  assert.equal(raiseError('usage_raise', 'x').class, 'structural');
});

test('Dec 9 pattern: four already-answered raises in four seconds. The first is a quiet terminal refusal; later ones are refused at once, one wake, one notice', () => {
  const db = fresh();
  const card = JSON.stringify(base({ id: 'engineer-pr-9001-push' , question: 'Push a1b2c3d to the vendor sync branch?', sha: 'a1b2c3d4e5', tier: 'quick' }));
  assert.equal(ab(db, 'Engineer', ['stamp', '#9001', 'a1b2c3d4e5']).code, 0);
  assert.equal(ab(db, 'Engineer', ['raise', '--bot', 'Engineer', card]).code, 0);
  assert.equal(ab(db, 'Engineer', ['answer', 'engineer-pr-9001-push', 'two', '--by', 'app']).code, 0);
  const tries = [1, 2, 3, 4].map(() => ab(db, 'Engineer', ['raise', '--bot', 'Engineer', card]));
  for (const t of tries) {
    assert.equal(t.code, 4, t.stderr);
    assert.equal(t.json.error.class, 'terminal');
    assert.equal(t.json.error.retry, 'none');
    assert.doesNotMatch(t.stderr, /new id now|NEW card id|use a new id/);
  }
  assert.equal(tries[0].json.error.code, 'answered');
  assert.match(tries[0].stderr, /Nobody was woken or pinged/);
  assert.equal(tries[1].json.error.code, 'identical_resubmit');
  assert.doesNotMatch(tries[1].stderr, /already answered; never restore/, 'an identical resubmit is refused before the board is read');
  assert.equal(tries[2].json.error.code, 'card_blocked');
  assert.equal(notices(db), 1);
});

test('Dec 9 pattern: a correctable refusal gets one correction; the second refusal wakes Grok Bot and notifies Eric; the third is blocked; a passing try still posts', () => {
  const db = fresh();
  const d = base({ id: 'engineer-pr-9001-retry' });
  const r1 = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', JSON.stringify({ ...d, what_happens_after: sentence(70, 'retry') })]);
  assert.equal(r1.code, 2);
  assert.match(r1.stderr, /First refusal of this card/);
  assert.equal(notices(db), 0);
  const r2 = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', JSON.stringify({ ...d, what_happens_after: sentence(60, 'retry') })]);
  assert.equal(r2.code, 2);
  assert.equal(notices(db), 1);
  const r3 = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', JSON.stringify({ ...d, what_happens_after: sentence(55, 'retry') })]);
  assert.equal(r3.code, 4);
  assert.equal(r3.json.error.code, 'card_blocked');
  assert.equal(notices(db), 1);
  const ok = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', JSON.stringify(d)]);
  assert.equal(ok.code, 0, ok.stderr);
});

test('an identical invalid resubmit is refused before lint runs', () => {
  const db = fresh();
  const bad = JSON.stringify(base({ id: 'engineer-pr-9001-same', options: [] }));
  assert.equal(ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad]).code, 2);
  const again = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad]);
  assert.equal(again.code, 4);
  assert.equal(again.json.error.code, 'identical_resubmit');
  assert.doesNotMatch(again.stderr, /need at least two options/);
});

test('every schema example is built by its builder and passes the raise lint and shape rules', () => {
  for (const k of BUILD_KINDS) {
    const b = exampleOf(k);
    assert.ok(b.ok, k + ': ' + JSON.stringify(!b.ok && b.errors));
    const c = structuredClone(b.card);
    assert.equal(lintRaise(c, k === 'slack' ? 'slack-draft' : 'raise'), null, k);
    assert.equal(raiseShapeError(c, 'raise'), null, k);
  }
  const s = cardSchema();
  assert.match(JSON.stringify(s.limits), new RegExp(String(PARA_MAX)));
  assert.deepEqual(Object.keys(s.kinds), [...BUILD_KINDS]);
});

test('the builder fills id, group, link, priority, tier, estimate, option ids, glance and what_happens_after from records; the bot writes prose only', () => {
  const b = buildCard('decision', {
    title: 'Vendor sync retry choice', context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows.',
    question: 'How many times should the nightly vendor sync retry a failed page?',
    options: [{ label: 'Twice', happens: 'Two retries, then skip' }, { label: 'Five times', happens: 'Five retries, then skip' }],
  }, { bot: 'Engineer', pr: 9001, topic: 'Retry Count' });
  assert.ok(b.ok, JSON.stringify(!b.ok && b.errors));
  assert.equal(b.card.id, 'engineer-pr-9001-retry-count');
  assert.equal(b.card.group, '#9001');
  assert.equal(b.card.card_ref, 'https://github.com/ROWSHR/rows-backend/pull/9001');
  assert.deepEqual(b.card.options.map((o: any) => o.id), ['twice', 'five-times']);
  assert.deepEqual(b.card.glance.outcomes.map((o: any) => o.id), ['twice', 'five-times']);
  assert.equal(b.card.priority, 'medium');
  assert.equal(b.card.tier, 'decision');
  assert.ok(words(b.card.what_happens_after).length >= 4);
});

test('builder preflight returns every problem as structured errors and never drops prose', () => {
  const b = buildCard('push', { title: 'x', context: 'short', extra_field: 'y' } as any, { bot: 'Engineer' });
  assert.equal(b.ok, false);
  if (b.ok) return;
  const codes = b.errors.map((e) => e.code);
  for (const c of ['unknown_field', 'bad_triage', 'missing_group']) assert.ok(codes.includes(c), c + ' in ' + codes.join(','));
});

test('ab build push --worktree reads the sha from git; --raise posts the card; a failed build writes nothing and wakes nobody', () => {
  const db = fresh();
  const repo = mkdtempSync(join(tmpdir(), 'ab-wt-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'x');
  const sha = git('rev-parse', 'HEAD').trim();
  const prose = JSON.stringify({ title: 'Vendor sync retry fix ready', context: 'The nightly vendor sync now retries a failed page twice and then moves on, with a new test for it.' });
  const dry = ab(db, 'Engineer', ['build', 'push', '--bot', 'Engineer', '--pr', '9001', '--topic', 'retry', '--worktree', repo], prose);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.card.sha, sha);
  assert.equal(boardCard(db, 'engineer-pr-9001-retry'), undefined, 'no --raise: nothing written');
  assert.match(ab(db, 'Engineer', ['build', 'push', '--bot', 'Engineer', '--pr', '9001', '--topic', 'retry', '--worktree', repo, '--raise'], prose).stderr, /isn't stamped/);
  assert.equal(boardCard(db, 'engineer-pr-9001-retry'), undefined, 'unstamped: refused, nothing written');
  assert.equal(ab(db, 'Engineer', ['stamp', '#9001', sha]).code, 0);
  const posted = ab(db, 'Engineer', ['build', 'push', '--bot', 'Engineer', '--pr', '9001', '--topic', 'retry', '--worktree', repo, '--raise'], prose);
  assert.equal(posted.code, 0, posted.stderr);
  assert.equal(boardCard(db, 'engineer-pr-9001-retry').sha, sha);
  const bad = ab(db, 'Engineer', ['build', 'decision', '--bot', 'Engineer', '--pr', '9001'], JSON.stringify({ title: 'Vendor sync retry choice', context: 'Too short.' }));
  assert.equal(bad.code, 2);
  assert.ok(bad.json.errors.length >= 2);
  assert.equal(notices(db), 0);
});

test('error classes and field paths', () => {
  for (const c of ['answered', 'cleared', 'archived', 'identical_resubmit', 'card_blocked', 'answered_note_unchanged']) assert.equal(errorClass(c), 'terminal', c);
  assert.equal(errorClass('long_paragraph'), 'format');
  assert.equal(errorClass('missing_group'), 'structural');
  assert.equal(errorClass('not_posted'), 'transient');
  assert.equal(fieldOf('long_paragraph', 'glance.outcomes.push has a paragraph of 300 visible characters'), 'glance.outcomes.push');
  assert.equal(fieldOf('long_paragraph', 'details[2].items[0] has a paragraph of 300 visible characters'), 'details[2].items[0]');
  assert.equal(fieldOf('bad_title', 'title: "ABC-1" is only an id.'), 'title');
  assert.equal(fieldOf('no_priority', 'raise: priority is required'), 'priority');
  assert.equal(fieldOf('missing_group', 'raise: group is required'), 'group');
});

test('Dec 10 Engineer:build refusal: a decision card that replies in a review thread carries answers_comment and option post_text through the builder and passes lint', () => {
  const b = buildCard('decision', {
    title: 'Reply to the reviewer about the retry count',
    context: 'A teammate asked on the vendor sync PR why the sync retries twice. Two retries cover the short outages seen so far, and the reply says so.',
    question: 'Post this reply to the retry question on [#1234](https://github.com/ROWSHR/rows-backend/pull/1234)?',
    answers_comment: { author: 'teammate', pr: 1234, path: 'app/Sync.php', line: 12, url: 'https://github.com/ROWSHR/rows-backend/pull/1234#discussion_r99', body: 'Why two retries?' },
    options: [
      { id: 'post', label: 'Post', happens: 'The reply goes to the review thread as written', post_text: 'Two retries cover the short outages we have seen so far.' },
      { id: 'skip', label: "Don't post", happens: 'Nothing is posted' },
    ],
  }, { bot: 'Engineer', pr: 1234, topic: 'retry-reply' });
  assert.equal(b.ok, true, JSON.stringify((b as any).errors));
  assert.equal(b.card.answers_comment.pr, 1234);
  assert.equal(b.card.options.find((o: any) => o.id === 'post').post_text, 'Two retries cover the short outages we have seen so far.');
});

test('a title with a bare PR number passes the builder AND the raise of the built (already linked) card: the title limit counts visible text', () => {
  const b = buildCard('decision', {
    title: 'Replay the vendor sync retry commits (#9001)', context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows.',
    question: 'Should the vendor sync retry commits go on top of the open branch?',
    options: [{ label: 'Replay them', happens: 'The commits go on top' }, { label: 'Hold', happens: 'Nothing is pushed yet' }],
  }, { bot: 'Engineer', pr: 9001, topic: 'Replay Commits' });
  assert.ok(b.ok, JSON.stringify(!b.ok && b.errors));
  assert.match(b.card.title, /\]\(https:\/\/github\.com\//, 'the preflight linked the bare #9001 in the title');
  assert.ok(b.card.title.length > 60, 'the linked title is longer than 60 raw chars');
  assert.equal(lintRaise(structuredClone(b.card), 'raise'), null, 'ab build --raise lints the built card again; it must still pass');
});
