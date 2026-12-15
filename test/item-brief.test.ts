// Per-item fresh sessions (Eric, Dec 14 2026, 10:09 PM ET: "Build it"): ab brief prints one compact brief for one PR or card, ab handoff stores a
// short note the next brief shows, act wakes carry the exact brief command, and ab help / rules / schema / activity are short by default
// (--full prints everything). Synthetic fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { BRIEF_MAX_CHARS, HANDOFF_MAX, briefItemOfKey, parseBriefItem, renderBrief, wakeBriefLines, type BriefFacts } from '../src/item-brief.ts';
import { withWake } from '../src/wake-kind.ts';
import { rulesMarkdown } from '../src/bot-rules.ts';
import { abEnv } from './helpers.ts';

type Json = Record<string, any>;
const AB = join(import.meta.dirname, '..', 'bin', 'ab.mjs');
const AT = '2026-12-14T20:00:00.000Z';
const HEAD = 'a'.repeat(40);

function tmpBoard(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'ab-brief-')), 'board.db');
  const db = open(path);
  const pr = {
    repo: 'widgets', repo_full: 'example-org/widgets', number: 9001, title: 'ROWS-9001: Widgets keep their width', link: 'https://github.com/example-org/widgets/pull/9001',
    branch: 'dev/ROWS-9001-widths', base: 'main', head_sha: HEAD, head_committed_at: AT, state: 'changes requested', ci: 'failing',
    checks: { passed: 3, failed: 1, pending: 0, queued: 0, failing: ['test'] }, other_requested: ['reviewer-b'], approved_by: [], changes_requested_by: ['reviewer-a'],
    additions: 40, deletions: 2, files: 2, unresolved_count: 2,
    unresolved: [
      { id: 't1', author: 'reviewer-a', path: 'app/Widget.php', body: 'Please cap the width at the container. ' + 'Long reason. '.repeat(80), url: 'https://github.com/example-org/widgets/pull/9001#discussion_r1' },
      { id: 't2', author: 'reviewer-a', path: 'app/Size.php', body: 'Rename this helper.', url: 'https://github.com/example-org/widgets/pull/9001#discussion_r2' },
    ],
  };
  db.prepare("INSERT INTO ui_feed (key, json, updated_at) VALUES ('feed', ?, ?)").run(JSON.stringify({ mine: [pr], others: [] }), AT);
  const cards = [
    { id: 'engineer-prc-9001-1', title: 'Cap the widget width?', question: 'Cap the widget width at the container on the widgets pull request?', raised_by: 'Engineer', group: 'widgets#9001', card_ref: pr.link, created_at: AT, options: [{ id: 'yes', label: 'Cap it' }] },
    { id: 'engineer-prc-9001-0', title: 'Reply to the rename ask', raised_by: 'Engineer', group: 'widgets#9001', card_ref: pr.link, created_at: '2026-12-13T20:00:00.000Z',
      options: [{ id: 'send', label: 'Post to GitHub' }], answer: { answer: 'send', answer_label: 'Post to GitHub', answered_at: '2026-12-13T21:00:00.000Z', answered_by: 'app' } },
  ];
  db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?)").run(JSON.stringify({ decisions: cards, asks: [] }), AT);
  db.close();
  return path;
}
const run = (db: string, args: string[], input?: string) => spawnSync('node', [AB, ...args], { env: abEnv({ AGENT_BOARD_DB: db, AB_NO_SERVER: '1', ROWS_BACKEND_DIR: '/nonexistent/repo' }), encoding: 'utf8', input });

test('items: a PR number, repo#N, a PR link, a PR wake key or a card id; wake keys map to the item a brief takes', () => {
  assert.deepEqual(parseBriefItem('2095', 'rows-backend'), { kind: 'pr', repo: 'rows-backend', number: 2095 });
  assert.deepEqual(parseBriefItem('#2095', 'rows-backend'), { kind: 'pr', repo: 'rows-backend', number: 2095 });
  assert.deepEqual(parseBriefItem('Widgets#7', 'rows-backend'), { kind: 'pr', repo: 'widgets', number: 7 });
  assert.deepEqual(parseBriefItem('https://github.com/o/widgets/pull/7', 'x'), { kind: 'pr', repo: 'widgets', number: 7 });
  assert.deepEqual(parseBriefItem('prc:widgets/7:123', 'x'), { kind: 'pr', repo: 'widgets', number: 7 });
  assert.deepEqual(parseBriefItem('decision:engineer-prc-7-1', 'x'), { kind: 'card', id: 'engineer-prc-7-1' });
  assert.deepEqual(parseBriefItem('engineer-prc-7-1', 'x'), { kind: 'card', id: 'engineer-prc-7-1' });
  assert.equal(parseBriefItem('two words', 'x'), null);
  assert.equal(briefItemOfKey('chk:rows-backend/2095:test'), 'rows-backend#2095');
  assert.equal(briefItemOfKey('blk:rows-backend/2095:conflict:abc'), 'rows-backend#2095');
  assert.equal(briefItemOfKey('decision:qa-pr-1-drafts'), 'qa-pr-1-drafts');
  assert.equal(briefItemOfKey('ticket:ROWS-1'), null);
});

test('ab brief: the PR, its open threads (long text cut with a pointer), its cards with Eric\'s answers, notes and commands; same facts, same text', () => {
  const db = tmpBoard();
  const r = run(db, ['brief', '9001', '--bot', 'Engineer']);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /^BRIEF widgets#9001 for Engineer/);
  assert.match(out, /PR #9001 ROWS-9001: Widgets keep their width/);
  assert.match(out, /branch dev\/ROWS-9001-widths -> base main, head aaaaaaaaa/);
  assert.match(out, /CI failing .*failing: test/);
  assert.match(out, /UNRESOLVED REVIEW THREADS \(2\)/);
  assert.match(out, /Please cap the width at the container\..*… \(cut; full: https:\/\/github\.com\/example-org\/widgets\/pull\/9001#discussion_r1\)/);
  assert.match(out, /Rename this helper\./);
  assert.match(out, /\[open\] engineer-prc-9001-1: Cap the widget width\?/);
  assert.match(out, /\[answered\] engineer-prc-9001-0: Reply to the rename ask[^\n]*\n    Eric: "Post to GitHub" at Dec 13 4:00 PM ET/);
  assert.match(out, /WAITING ON: your answer: Cap the widget width\?/);
  assert.match(out, /ab handoff widgets#9001 --bot Engineer < note\.txt/);
  assert.match(out, /php-check dev\/ROWS-9001-widths --bot Engineer/);
  assert.ok(out.length <= BRIEF_MAX_CHARS + 1);
  assert.equal(run(db, ['brief', 'widgets#9001', '--bot', 'Engineer']).stdout, out, 'deterministic');
});

test('ab handoff: stores the note with the head sha and the next brief shows it; a note over the cap or an empty one is refused (exit 2)', () => {
  const db = tmpBoard();
  const ok = run(db, ['handoff', '9001', '--bot', 'Engineer'], 'Capped the width in Widget.php; reply card engineer-prc-9001-1 waits on Eric.\n');
  assert.equal(ok.status, 0, ok.stderr);
  const j = JSON.parse(ok.stdout);
  assert.equal(j.item, 'widgets#9001');
  assert.equal(j.head_sha, HEAD);
  const brief = run(db, ['brief', '9001', '--bot', 'QA']).stdout;
  assert.match(brief, /HANDOFF NOTES \(newest first\)\n  - [^\n]* Engineer at aaaaaaaaa:\n    Capped the width in Widget\.php/);
  // A card brief shows the notes left on its PR too.
  assert.match(run(db, ['brief', 'engineer-prc-9001-1', '--bot', 'Engineer']).stdout, /\(on widgets#9001\):\n    Capped the width/);
  const long = run(db, ['handoff', '9001', '--bot', 'Engineer'], 'x'.repeat(HANDOFF_MAX + 1));
  assert.equal(long.status, 2);
  assert.match(long.stderr, new RegExp('limit is ' + HANDOFF_MAX));
  assert.equal(run(db, ['handoff', '9001', '--bot', 'Engineer'], '  \n').status, 2);
  assert.equal(run(db, ['handoff', '9001'], 'note').status, 2, '--bot is required');
});

test('renderBrief stays under the cap however much the item has', () => {
  const f: BriefFacts = {
    item: { kind: 'pr', repo: 'widgets', number: 1 }, bot: 'Engineer', card_text: null, pr_missing: null, wait: null, ledger: [], status_note: null, notes: [], feed_at: AT,
    cards: Array.from({ length: 60 }, (_, i) => ({ id: 'engineer-c-' + i, title: 'T'.repeat(300), open: true, at: AT, question: 'Q'.repeat(400) })),
    files: Array.from({ length: 500 }, (_, i) => 'app/F' + i + '.php'),
    pr: { repo: 'widgets', repo_full: null, number: 1, title: 'x', link: null, branch: 'b', base: 'main', head_sha: HEAD, head_committed_at: AT, state: 'open', ci: 'passing', checks: null,
      requested: [], approved_by: [], changes_requested_by: [], additions: 1, deletions: 1, files_count: 500, unresolved_count: 10,
      unresolved: Array.from({ length: 10 }, (_, i) => ({ author: 'r', path: 'p' + i, body: 'B'.repeat(2000), url: 'https://example.test/' + i })) },
  };
  const out = renderBrief(f);
  assert.ok(out.length <= BRIEF_MAX_CHARS, String(out.length));
  assert.match(out, /COMMANDS\n  ab handoff widgets#1 --bot Engineer/, 'the commands come before the file list a cut drops first');
});

test('act wakes carry the fresh-session line and one exact ab brief per PR or card item; fyi wakes and unknown bots get none', () => {
  const items = [
    { key: 'prc:rows-backend/2095:11', kind: 'comment', ref: 'rows-backend#2095 comment 11', link: null },
    { key: 'chk:rows-backend/2095:test', kind: 'check', ref: 'rows-backend#2095 check test', link: null },
    { key: 'decision:qa-pr-7-drafts', kind: 'answer', ref: 'decision:qa-pr-7-drafts', link: null },
    { key: 'ticket:ROWS-1', kind: 'note', ref: 'ticket:ROWS-1', link: null },
  ];
  const act = withWake({ event: 'pr.watch', to_bot: 'Engineer', instruction: 'Work them.' }, 'act', items);
  assert.match(act.instruction, /Fresh session per item: start a fresh subagent/);
  assert.equal((act.instruction.match(/Brief: ab brief rows-backend#2095 --bot Engineer/g) ?? []).length, 1, 'one brief per PR');
  assert.match(act.instruction, /Brief: ab brief qa-pr-7-drafts --bot Engineer/);
  assert.doesNotMatch(act.instruction, /ab brief ROWS-1/);
  assert.deepEqual(wakeBriefLines(['decision:x-card-1'], 'Grok Bot'), [wakeBriefLines(['decision:x-card-1'], 'Grok Bot')[0], 'Brief: ab brief x-card-1 --bot "Grok Bot"']);
  assert.doesNotMatch(withWake({ event: 'slack.sent', to_bot: 'Engineer', instruction: '' }, 'fyi', items).instruction, /ab brief/);
  assert.doesNotMatch(withWake({ event: 'decision.answered', instruction: '' }, 'act', items).instruction, /ab brief/);
});

test('ab help, rules, schema and activity are short by default; --full prints everything', () => {
  const db = tmpBoard();
  const help = run(db, ['help']).stdout, helpFull = run(db, ['help', '--full']).stdout;
  assert.match(help, /^ab commands \(one line each\)/);
  assert.ok(help.length < 10_000 && helpFull.length > 3 * help.length, help.length + ' vs ' + helpFull.length);
  assert.match(run(db, ['help', 'brief']).stdout, /ab brief <item> --bot <name>/);
  // A command with no header section prints its ab rules section, not the whole header.
  const reply = run(db, ['reply', '--help']).stdout;
  assert.match(reply, /^## \x60ab reply\x60/);
  assert.ok(reply.length < 3000);
  const rules = run(db, ['rules']).stdout;
  assert.ok(rules.length < rulesMarkdown().length / 3);
  assert.match(rules, /## One fresh session per item\nWhen a wake names a PR or a card: run \x60ab brief <item> --bot <name>\x60/);
  assert.equal(run(db, ['rules', '--full']).stdout, rulesMarkdown());
  const schema = run(db, ['schema']).stdout, schemaFull = run(db, ['schema', '--full']).stdout;
  assert.match(schema, /Refusal codes \(each refusal prints its own fix/);
  assert.doesNotMatch(schema, /example prose:/);
  assert.match(schemaFull, /Refusals \(code \[class, field, retry\]: fix\):/);
  assert.match(run(db, ['schema', 'decision']).stdout, /example prose:/);
  const d = open(db);
  for (let i = 0; i < 70; i++) d.prepare("INSERT INTO activity_log (at, bot, kind, category, template, text, source) VALUES (?, 'Engineer', 'say', 'progress', 'Engineer said', ?, 'test')").run(new Date(Date.parse(AT) + i * 1000).toISOString(), 'word '.repeat(100));
  d.close();
  const act = run(db, ['activity']);
  assert.equal(act.status, 0, act.stderr);
  assert.equal(act.stdout.split('\n').filter((l) => / {2}Engineer said$/.test(l)).length, 15);
  assert.match(act.stdout, /--full for more rows and whole texts/);
  const j = JSON.parse(run(db, ['activity', '--limit', '1000', '--json']).stdout);
  assert.equal(j.rows.length, 50);
  assert.equal(j.limit_capped_at, 50);
  assert.ok(j.rows.every((r: Json) => r.text.length <= 300));
  assert.equal(JSON.parse(run(db, ['activity', '--limit', '1000', '--json', '--full']).stdout).rows.length, 70);
});
