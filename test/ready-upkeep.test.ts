import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readyBlockers } from '../src/ready-upkeep.ts';
import { open } from '../src/db.ts';
import { loadReviewPushConfig } from '../src/config.ts';
import { runReviewPushWatch } from '../src/review-push-watch.ts';
import { hydrateRows } from '../src/review-rows.ts';

// Eric, Dec 23 2026: a ready card for his manual look-over comes down when its PR merges or closes.
test('a merged or closed PR clears its ready cards (every head) and their notifications; other PRs untouched; a repeat is a no-op', async () => {
  const db = open(':memory:');
  const url = (n: number, repo = 'rows-backend') => `https://github.com/ROWSHR/${repo}/pull/${n}`;
  const ready = (n: number, sha: string, repo?: string) => ({ id: `qa-pr-${n}-ready-${sha}`, raised_by: 'QA', priority: 'medium', tier: 'quick', group: `#${n}`, card_ref: url(n, repo), sha,
    title: `[#${n}](${url(n, repo)}) looks ready`, context: 'QA passed it.', question: 'Look it over?', status: 'open', created_at: '2026-12-23T20:00:00.000Z',
    options: [{ id: 'look', label: "I'll look it over" }, { id: 'not-yet', label: 'Not yet' }] });
  const cards = [ready(2100, 'aaaaaaa'), ready(2100, 'bbbbbbb'), ready(2101, 'ccccccc'), ready(2102, 'ddddddd'), ready(2103, 'eeeeeee'), ready(2100, 'fffffff', 'rows-frontend')];
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, '2026-12-23T20:00:00.000Z')").run(JSON.stringify({ decisions: cards, asks: [] }));
  const notice = (link: string) => Number(db.prepare("INSERT INTO ui_notifications (bot, text, link, created_at) VALUES ('QA', 'ready', ?, '2026-12-23T20:00:00.000Z')").run(link).lastInsertRowid);
  const n2100 = notice('qa-pr-2100-ready-bbbbbbb'), n2102 = notice('qa-pr-2102-ready-ddddddd');
  const state: Record<number, string> = { 2100: 'MERGED', 2101: 'CLOSED', 2102: 'OPEN', 2103: 'OPEN' };
  const head: Record<number, string> = { 2100: 'bbbbbbb0', 2101: 'ccccccc0', 2102: 'ddddddd0', 2103: 'eeeeeee0' };
  const viewed: number[] = [];
  const gh = async (args: string[]) => {
    if (args[1] === 'list') return '[]';
    if (args[1] !== 'view') return '';
    viewed.push(Number(args[2]));
    return JSON.stringify({ number: Number(args[2]), url: url(Number(args[2])), title: 'T', headRefOid: head[Number(args[2])], baseRefName: 'main', author: { login: 'teammate' }, state: state[Number(args[2])] });
  };
  const NOW = new Date('2026-12-23T22:00:00.000Z');
  const run = () => runReviewPushWatch(db, { gh, send: async () => true, now: () => NOW, config: loadReviewPushConfig({}), unchangedEdits: () => true });
  const r = await run();
  assert.deepEqual(viewed.sort(), [2100, 2101, 2102, 2103], 'every PR with an open ready card is looked up');
  assert.deepEqual(r.retired, [{ number: 2100, state: 'merged' }, { number: 2101, state: 'closed' }]);
  const board = () => JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions as Record<string, any>[];
  const answer = (id: string) => board().find((d) => d.id === id)?.answer?.answer_label ?? null;
  assert.equal(answer('qa-pr-2100-ready-aaaaaaa'), 'PR #2100 merged');
  assert.equal(answer('qa-pr-2100-ready-bbbbbbb'), 'PR #2100 merged');
  assert.equal(answer('qa-pr-2101-ready-ccccccc'), 'PR #2101 closed');
  assert.equal(answer('qa-pr-2102-ready-ddddddd'), null, 'an open PR keeps its ready card');
  assert.equal(answer('qa-pr-2103-ready-eeeeeee'), null);
  assert.equal(answer('qa-pr-2100-ready-fffffff'), null, 'the same number on another repo is another PR');
  const clearedAt = (id: number) => (db.prepare('SELECT cleared_at FROM ui_notifications WHERE id = ?').get(id) as { cleared_at: string | null }).cleared_at;
  assert.ok(clearedAt(n2100), 'the cleared card took its notification with it');
  assert.equal(clearedAt(n2102), null);
  const before = JSON.stringify(board());
  const again = await run();
  assert.equal(again.retired.length, 0, 'nothing left open to look up for the ended PRs');
  assert.equal(JSON.stringify(board()), before, 'a repeat changes nothing');
});

const head = 'abc1234def';
const gate = (mark: string, sha = 'abc1234') => ({ author: { login: 'github-actions' }, body: `<!-- review-gate -->\n### Review gate: Tier 1 — 1 human approval\n- [ ] 0/1 human approvals on the current commit\n- [${mark}] Cally approved the current commit\nEvaluated at \`${sha}\`` });
const pr = (over: Record<string, unknown> = {}) => ({ headRefOid: head, isDraft: false, mergeable: 'MERGEABLE', reviewThreads: { nodes: [] }, reviews: { nodes: [] }, comments: { nodes: [gate('x')] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] }, ...over });

test('ready only when every condition holds at the head; Eric\'s own missing approval does not count', () => {
  assert.deepEqual(readyBlockers(pr(), head), []);
  assert.deepEqual(readyBlockers(pr({ comments: { nodes: [gate('x', '0000000')] } }), head), ['gate_not_at_head']);
  assert.deepEqual(readyBlockers(pr({ headRefOid: 'other' }), head), ['head_moved']);
  assert.deepEqual(readyBlockers(pr({ isDraft: true, mergeable: 'CONFLICTING', reviewThreads: { nodes: [{ isResolved: false }] }, comments: { nodes: [gate(' ')] } }), head), ['draft', 'not_mergeable', 'open_threads', 'qa_reviewer_approval']);
});

// Eric, Dec 28 2026: on a Tier 3 PR, Ethan's required approval doesn't hold up Eric's ready card; the QA reviewer and bot reviews still do.
test('Tier 3: an unmet required human approval does not block the ready card; Cally and the bot reviews still do', () => {
  const tier3 = (cally: string, aikido: string) => ({ author: { login: 'github-actions' }, body: '<!-- review-gate -->\n### Review gate: Tier 3 — 3 human approvals\n' +
    '- [ ] 1/3 human approvals on the current commit\n- [ ] Approval from `zedatrix`\n' + `- [${cally}] Cally approved the current commit\n` +
    '- [x] Bot review `Cursor Bugbot` passed\n' + `- [${aikido}] Bot review \`Aikido Security: check code\` passed\nEvaluated at \`abc1234\`` });
  assert.deepEqual(readyBlockers(pr({ comments: { nodes: [tier3('x', 'x')] } }), head), []);
  assert.deepEqual(readyBlockers(pr({ comments: { nodes: [tier3(' ', 'x')] } }), head), ['qa_reviewer_approval']);
  assert.deepEqual(readyBlockers(pr({ comments: { nodes: [tier3('x', ' ')] } }), head), ['bot_review']);
});

// Eric, Dec 23 2026 (grok-idea-qa-2026-12-23): QA drafts cards come down with their PR too, and the lookup sweeps cards left from before.
test('drafts cards: a merged PR clears them (unposted drafts noted), the startup tick sweeps stale ready cards, open PRs untouched, a repeat is a no-op', async () => {
  const db = open(':memory:');
  const url = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
  const drafts = (n: number, id: string, rows: string[]) => ({ id, title: 'Review comments', group: `#${n}`, card_ref: url(n), raised_by: 'QA', question: `Which #${n} review comments should be posted inline on GitHub?`,
    options: [], post_comments: rows.map((r, i) => ({ label: `#${i + 1} ${r}`, n: i + 1, review: r })) });
  const row = (id: string, status: string) => ({ id, severity: 'low', path: 'src/a.php', line: 5, body: `Fix ${id}.`, status, head: '490620b0' });
  const ready = (n: number, sha: string) => ({ id: `qa-pr-${n}-ready-${sha}`, raised_by: 'QA', priority: 'medium', group: `#${n}`, card_ref: url(n), sha, title: 'ready', question: 'Look it over?',
    options: [{ id: 'look', label: "I'll look it over" }] });
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, '2026-12-22T20:00:00.000Z')").run(JSON.stringify({
    asks: [],
    reviews: [
      { repo: 'rows-backend', pr: 1917, verdict: 'v', comments: [row('c1', 'pending'), row('c2', 'pending'), row('c3', 'posted')], card: drafts(1917, 'qa-1917-drafts-490620b', ['c1', 'c2', 'c3']) },
      { repo: 'rows-backend', pr: 2600, verdict: 'v', comments: [row('c1', 'pending')], card: drafts(2600, 'qa-2600-drafts-aaaaaaa', ['c1']) },
    ],
    decisions: [ready(2538, '7b18331'), ready(2601, '490620b')],
  }));
  const notice = Number(db.prepare("INSERT INTO ui_notifications (bot, text, link, created_at) VALUES ('QA', 'drafts', 'qa-1917-drafts-490620b', '2026-12-22T20:00:00.000Z')").run().lastInsertRowid);
  const state: Record<number, string> = { 1917: 'MERGED', 2538: 'MERGED', 2600: 'OPEN', 2601: 'OPEN' };
  const viewed: number[] = [];
  const gh = async (args: string[]) => {
    if (args[1] === 'list') return '[]';
    if (args[1] !== 'view') return '';
    viewed.push(Number(args[2]));
    return JSON.stringify({ number: Number(args[2]), url: url(Number(args[2])), title: 'T', headRefOid: '490620b0ff', baseRefName: 'main', author: { login: 'teammate' }, state: state[Number(args[2])] });
  };
  const NOW = new Date('2026-12-23T22:00:00.000Z');
  const run = () => runReviewPushWatch(db, { gh, send: async () => true, now: () => NOW, config: loadReviewPushConfig({}), unchangedEdits: () => true });
  const stored = () => (db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json;
  const logged: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { logged.push(a.join(' ')); };
  let r!: Awaited<ReturnType<typeof run>>;
  try { r = await run(); } finally { console.log = orig; }
  assert.deepEqual([...new Set(viewed)].sort(), [1917, 2538, 2600, 2601], 'every PR with an open ready or drafts card is looked up on the first (startup) tick');
  assert.deepEqual(r.retired.map((p) => p.number).sort(), [1917, 2538]);
  const b = hydrateRows(JSON.parse(stored()));
  const cards = b.decisions as Record<string, any>[];
  assert.deepEqual(cards.filter((d) => !d.answer && !d.superseded_by).map((d) => d.id).sort(), ['qa-2600-drafts-aaaaaaa', 'qa-pr-2601-ready-490620b'],
    'only the open PRs keep their cards, and no fresh drafts card is derived for #1917');
  const answer = (id: string) => cards.find((d) => d.id === id)?.answer?.answer_label ?? null;
  assert.equal(answer('qa-pr-2538-ready-7b18331'), 'PR #2538 merged', 'a ready card left from before the merge-time clear is swept');
  assert.equal(answer('qa-1917-drafts-490620b'), 'PR #1917 merged; 2 unposted drafts dropped');
  assert.equal(b.reviews.find((x: Record<string, any>) => x.pr === 1917).closed?.state, 'merged', 'its drafted review is closed in the same write');
  assert.ok(logged.some((l) => l.includes('qa-1917-drafts-490620b') && l.includes('2 unposted drafts dropped')), 'the dropped drafts are logged');
  assert.ok((db.prepare('SELECT cleared_at FROM ui_notifications WHERE id = ?').get(notice) as { cleared_at: string | null }).cleared_at, 'its notification is dismissed');
  const before = stored();
  viewed.length = 0;
  const again = await run();
  assert.deepEqual(again.retired, [], 'nothing left open on the ended PRs');
  assert.deepEqual([...new Set(viewed)].sort(), [2600, 2601]);
  assert.equal(stored(), before, 'a repeat changes nothing');
});
