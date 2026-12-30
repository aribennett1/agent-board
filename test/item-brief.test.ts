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
  assert.match(out, /ab handoff widgets#9001 --bot Engineer --note "what was done, what is left"/);
  assert.match(out, /php-check dev\/ROWS-9001-widths --bot Engineer/);
  assert.ok(out.length <= BRIEF_MAX_CHARS + 1);
  assert.equal(run(db, ['brief', 'widgets#9001', '--bot', 'Engineer']).stdout, out, 'deterministic');
});

// Cost audit Dec 29 2026 §8: subagents ran ab with no bot and their parent turn was a time guess. The brief now ends with the export line
// that gives the subagent AGENT_BOT and the spawning turn's run id; the versioned one-line repeat still works because the line is outside it.
test('ab brief: ends with the SUBAGENT ENV line naming the bot and the calling turn; an unchanged repeat is one line plus that line', () => {
  const db = tmpBoard();
  const env = abEnv({ AGENT_BOARD_DB: db, AB_NO_SERVER: '1', ROWS_BACKEND_DIR: '/nonexistent/repo', CURSOR_REQUEST_ID: 'req-parent-1', CURSOR_CONVERSATION_ID: 'conv-main-1' });
  const first = spawnSync('node', [AB, 'brief', '9001', '--bot', 'Engineer'], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const lines = first.stdout.trimEnd().split('\n');
  assert.equal(lines.at(-1), 'SUBAGENT ENV (a subagent started from this brief runs it once, first): export AGENT_BOT=Engineer AB_PARENT_INVOCATION_ID=req-parent-1');
  assert.match(first.stdout, /^BRIEF widgets#9001 for Engineer/);
  const again = spawnSync('node', [AB, 'brief', '9001', '--bot', 'Engineer'], { env: { ...env, CURSOR_REQUEST_ID: 'req-parent-2' }, encoding: 'utf8' }).stdout.trimEnd().split('\n');
  assert.equal(again.length, 2, 'the versioned repeat line plus the env line: ' + again.join(' | '));
  assert.match(again[1], /AB_PARENT_INVOCATION_ID=req-parent-2$/);
});

// Cost audit Dec 29 2026 §5: fresh subagents looked up help 3.1 times per conversation (1.0-1.3 before Dec 26), mostly the flags of the
// commands the brief already names, and followed "--full prints everything" to 15-71 KB outputs. The brief now carries each named
// command's synopsis from the help header (one source), and the short forms name ab help <cmd> before --full.
test('ab brief: USAGE gives the synopsis of every command COMMANDS names, from the help header; QA gets qa-record and qa-finding; the block stays small', () => {
  const db = tmpBoard();
  const eng = run(db, ['brief', '9001', '--bot', 'Engineer']).stdout;
  const usage = eng.slice(eng.indexOf('USAGE (flags of the commands above; ab help <cmd> prints one command in full)'));
  assert.ok(usage.startsWith('USAGE'), 'has a USAGE block');
  const block = usage.slice(0, usage.indexOf('\n\n'));
  assert.match(block, /\n  ab handoff <item> --bot <name> --note "what was done, what is left"/);
  assert.match(block, /\n  ab say --bot <Planner\|QA\|Engineer\|dr eggbot\|Grok Bot> --text "\.\.\."/);
  assert.match(block, /\n  ab push-card\|ready-push --bot <name> --pr N/);
  assert.match(block, /\n  ab build <undo-pass\|decision\|review\|slack> --bot <name>/);
  assert.match(eng, /ab ci-diagnosis ci:widgets\/9001:<check> --verdict code\|not_ours\|flaky/, 'CI is failing on this PR');
  assert.ok(Buffer.byteLength(block) < 1600, 'the USAGE block is about 1 KB, not a help dump: ' + Buffer.byteLength(block));
  const qa = run(db, ['brief', '9001', '--bot', 'QA']).stdout;
  assert.match(qa, /ab qa-record --bot QA --pass\|--fail widgets#9001 a{40}/);
  assert.match(qa, /ab qa-finding --bot QA < finding\.json/);
  assert.match(qa, /USAGE[^\n]*\n(?:  [^\n]*\n)*  ab qa-finding --bot QA '<json>'/);
  assert.doesNotMatch(qa, /ci-diagnosis/, 'not Engineer');
  const help = run(db, ['help']).stdout;
  assert.match(help, /^ab commands \(one line each\)\. ab help <cmd> prints one command in full; ab help --full prints all of them \(about 70 KB\)/);
  assert.match(run(db, ['rules']).stdout, /\(Short form\. ab help <cmd> prints the rules of one command; ab rules --full prints every rule; every later step re-reads/);
});

// Cost audit Dec 29 2026 proposal 3: concurrent runs of one bot on one item at the same state (QA 8422 started 18 s after QA run 8421 on
// the same PR). The brief records a work claim; a separate tree briefing the same item at the same state is told first; the delegate of
// the claiming run, another bot, or a changed state is not.
test('ab brief: work claims name an active same-bot run on the same state to a separate tree only; delegates, other bots and handoffs pass', () => {
  const db = tmpBoard();
  const brief = (bot: string, conv: string, req: string, parent?: string) => spawnSync('node', [AB, 'brief', '9001', '--bot', bot], { encoding: 'utf8',
    env: abEnv({ AGENT_BOARD_DB: db, AB_NO_SERVER: '1', ROWS_BACKEND_DIR: '/nonexistent/repo', CURSOR_CONVERSATION_ID: conv, CURSOR_REQUEST_ID: req, ...(parent ? { AB_PARENT_INVOCATION_ID: parent } : {}) }) }).stdout;
  const first = brief('QA', 'sand-subagent-routine-run', 'req-r');
  assert.match(first, /^BRIEF widgets#9001 for QA/, 'the first run claims silently');
  assert.match(brief('QA', 'sand-subagent-delegate', 'req-d', 'req-r'), /^BRIEF /, 'its delegate (parent id = the claiming run) is not held');
  assert.match(brief('QA', 'sand-subagent-unknown', 'req-u'), /^BRIEF /, 'a subagent with no parent id may be the delegate: telemetry only');
  const main = brief('QA', 'qa-main-conversation', 'req-m');
  assert.match(main, /^ACTIVE RUN: another QA run \(conversation …tine-run, briefed [^)]+\) is working widgets#9001 and nothing the board records has changed since\./);
  assert.match(main, /\nBRIEF widgets#9001 for QA/, 'the brief still follows: nothing is refused');
  assert.match(brief('Engineer', 'eng-main-conversation', 'req-e'), /^BRIEF /, 'another bot (independent work) never sees QA\'s claim');
  assert.equal(run(db, ['handoff', '9001', '--bot', 'QA', '--note', 'reviewed']).status, 0);
  assert.match(brief('QA', 'qa-main-conversation', 'req-m2'), /^BRIEF /, 'the handoff released the claim');
  const d = open(db);
  const jobs = d.prepare("SELECT job_id, done_at FROM task_session_jobs WHERE job_id LIKE 'brief:%' ORDER BY added_at").all() as Json[];
  const active = d.prepare("SELECT active_jobs FROM task_sessions WHERE role = 'QA'").get() as Json;
  d.close();
  assert.ok(jobs[0].done_at, 'the routine run\'s claim is closed by the handoff');
  assert.equal(active.active_jobs, '[]', 'claims stay out of active_jobs, so routing and rotation are unchanged');
});

test('ab handoff: stores the note with the head sha and the next brief shows it; a note over the cap is refused (exit 2)', () => {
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
  assert.equal(run(db, ['handoff', '9001', '--bot', 'Engineer', '--note', 'y'.repeat(HANDOFF_MAX + 1)]).status, 2, 'the cap holds for --note too');
  assert.equal(run(db, ['handoff', '9001'], 'note').status, 2, '--bot is required');
});

// A blank handoff is never refused (Eric, Dec 17 2026 12:25 AM ET, card grok-bots-handoff-empty-note: "Sure, make it easier to send").
const notesOf = (db: string) => { const d = open(db); try { return d.prepare('SELECT item, bot, note FROM handoff_notes ORDER BY id').all() as Json[]; } finally { d.close(); } };
const activityOf = (db: string, kind: string) => { const d = open(db); try { return d.prepare('SELECT bot, item_key, text, source FROM activity_log WHERE kind = ?').all(kind) as Json[]; } finally { d.close(); } };

test('ab handoff --note: the note inline, before or after the item; --note wins over stdin', () => {
  const db = tmpBoard();
  const a = run(db, ['handoff', '9001', '--bot', 'Engineer', '--note', 'Inline: capped the width; card waits on Eric.']);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(JSON.parse(a.stdout).auto, undefined, 'a real note is not marked auto');
  const b = run(db, ['handoff', '--note', 'Note first, item after.', '--bot', 'Engineer', 'widgets#9001'], 'stdin loses\n');
  assert.equal(b.status, 0, b.stderr);
  const c = run(db, ['handoff', '9001', '--bot', 'Engineer'], 'From stdin.\n');
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(notesOf(db).map((n) => n.note), ['Inline: capped the width; card waits on Eric.', 'Note first, item after.', 'From stdin.']);
  assert.equal(activityOf(db, 'handoff.auto_note').length, 0);
});

test('ab handoff with a blank note: reuses the bot\'s last board message (on the item first), exit 0, one activity line, no refusal', () => {
  const db = tmpBoard();
  const d = open(db);
  // An ab say about the PR, a newer reply on the PR's thread, and an even newer say about something else.
  d.prepare("INSERT INTO activity_log (at, bot, kind, category, item_key, pr, text, template, source) VALUES (?, 'Engineer', 'bot.statement', 'engineer_work', 'ci:widgets#9001', 'widgets#9001', 'CI is green on widgets#9001.', 't', 'bot')").run('2026-12-14T20:10:00.000Z');
  d.prepare("INSERT INTO activity_log (at, bot, kind, category, item_key, pr, text, template, source) VALUES (?, 'Engineer', 'bot.statement', 'engineer_work', 'ci:widgets#77', 'widgets#77', 'Unrelated PR is green.', 't', 'bot')").run('2026-12-14T20:30:00.000Z');
  const doc = JSON.parse((d.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as Json).json);
  doc.details = { 'mypr:widgets/9001': { thread: [{ at: '2026-12-14T20:20:00.000Z', from: 'bot', bot: 'Engineer', text: 'Pushed the width cap; waiting on CI.' }, { at: '2026-12-14T20:25:00.000Z', from: 'eric', text: 'ok' }] } };
  d.prepare("UPDATE ui_doc SET json = ? WHERE key = 'board'").run(JSON.stringify(doc));
  d.close();
  for (const input of ['  \n', undefined]) {
    const r = run(db, ['handoff', '9001', '--bot', 'Engineer'], input);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.auto, 'reused_last_message_on_item');
    assert.equal(j.note, '(auto: reused last message) Pushed the width cap; waiting on CI.');
  }
  assert.equal(run(db, ['handoff', '9001', '--bot', 'Engineer', '--note', '   ']).status, 0, 'a blank --note is not refused either');
  const acts = activityOf(db, 'handoff.auto_note');
  assert.equal(acts.length, 3);
  assert.equal(acts[0].bot, 'Engineer');
  assert.equal(acts[0].item_key, 'widgets#9001');
  assert.equal(acts[0].source, 'script');
  // On a card with nothing said on it, the bot's newest message anywhere stands in.
  const card = run(db, ['handoff', 'engineer-prc-9001-1', '--bot', 'Engineer'], '');
  assert.equal(card.status, 0, card.stderr);
  assert.equal(JSON.parse(card.stdout).auto, 'reused_last_message');
  assert.equal(JSON.parse(card.stdout).note, '(auto: reused last message) Unrelated PR is green.');
  assert.match(run(db, ['brief', '9001', '--bot', 'QA']).stdout, /\(auto: reused last message\) Pushed the width cap/);
});

test('ab handoff with a blank note and no history: stores the placeholder, exit 0, no refusal', () => {
  const db = tmpBoard();
  const r = run(db, ['handoff', '9001', '--bot', 'QA'], '');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '', 'no refusal output');
  assert.equal(JSON.parse(r.stdout).auto, 'placeholder');
  assert.deepEqual(notesOf(db).map((n) => ({ ...n })), [{ item: 'widgets#9001', bot: 'QA', note: '(auto) no note given' }]);
  assert.equal(activityOf(db, 'handoff.auto_note').length, 1);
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

// Decision-ready context (Eric, Dec 22 2026): the next operation, what moved since the handoff, and nothing repeated in full.
test('ab brief: leads with NEXT; after a handoff unchanged threads print as one line and --full brings them back; a new head is named', () => {
  const db = tmpBoard();
  const first = run(db, ['brief', '9001', '--bot', 'Engineer']).stdout;
  assert.match(first, /\nNEXT: diagnose and fix the failing check\(s\): test\n/);
  assert.doesNotMatch(first, /SINCE YOUR LAST HANDOFF/);
  assert.equal(run(db, ['handoff', '9001', '--bot', 'Engineer', '--note', 'read the threads']).status, 0);
  const after = run(db, ['brief', '9001', '--bot', 'Engineer']).stdout;
  assert.match(after, /SINCE YOUR LAST HANDOFF \([^)]*\): nothing the board records has changed/);
  assert.match(after, /app\/Widget\.php by reviewer-a \(unchanged since your handoff/);
  assert.doesNotMatch(after, /Please cap the width/);
  assert.ok(after.length < first.length + 400);
  assert.match(run(db, ['brief', '9001', '--bot', 'Engineer', '--full']).stdout, /Please cap the width/);
  assert.match(run(db, ['brief', '9001', '--bot', 'QA']).stdout, /NEXT: review head aaaaaaaaa/, 'another bot has its own handoff history');
  const d = open(db);
  const feed = JSON.parse(String(d.prepare("SELECT json FROM ui_feed WHERE key = 'feed'").get()!.json));
  feed.mine[0].head_sha = 'b'.repeat(40);
  feed.mine[0].checks = { passed: 4, failed: 0, pending: 0, queued: 0, failing: [] };
  feed.mine[0].unresolved.push({ id: 't3', author: 'reviewer-b', path: 'app/New.php', body: 'One more thing.', url: 'https://github.com/example-org/widgets/pull/9001#discussion_r3' });
  feed.mine[0].unresolved_count = 3;
  d.prepare("UPDATE ui_feed SET json = ? WHERE key = 'feed'").run(JSON.stringify(feed));
  d.close();
  const moved = run(db, ['brief', '9001', '--bot', 'Engineer']).stdout;
  assert.match(moved, /head moved aaaaaaaaa -> bbbbbbbbb; 1 new or changed review thread/);
  assert.match(moved, /NEXT: answer 1 review thread\(s\) that are new since your handoff/);
  assert.match(moved, /One more thing\./);
});
