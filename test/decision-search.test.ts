// ab decisions: the targeted search that replaces reading the whole board before raising a card. Every planted relevant card
// must come back (settled answers with Eric's words, open questions, Slack drafts, his notes), across tickets that share
// feature words and through the board's ticket <-> PR links; unrelated cards must not; the output stays bounded. Synthetic data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { searchDecisions, stemWords, SEARCH } from '../src/decision-search.ts';
import { abEnv } from './helpers.ts';

const NOW = new Date('2026-11-26T20:00:00.000Z');
const ans = (label: string, at = '2026-11-20T15:00:00.000Z', custom?: string) => ({ answer: custom ? 'custom' : 'a', answer_label: label, ...(custom ? { custom_text: custom } : {}), answered_at: at });
const card = (id: string, extra: object) => ({ id, title: `Card ${id}`, question: 'Which way?', options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }], priority: 'medium', created_at: '2026-11-19T15:00:00.000Z', ...extra });
const cards = () => [
  // Settled on ticket ROWS-9101 (PR #8101 is tied to it by the card's link).
  { card: card('planner-9101-cutoff', { raised_by: 'Planner', group: 'ROWS-9101', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/8101', question: 'Should widgets ship on the settlement date or the request date?', answer: ans('Settlement date', '2026-11-20T15:00:00.000Z', 'Use the settlement date, never the request date') }) },
  // Open with Eric on the same ticket.
  { card: card('engineer-8101-rounding', { raised_by: 'Engineer', group: '#8101', question: 'Round widget totals up or down?' }) },
  // Cross-ticket terminology: another ticket settled the same feature words.
  { card: card('qa-9202-settlement', { raised_by: 'QA', group: 'ROWS-9202', question: 'Is the settlement dates column the source of truth for late widgets?', answer: ans('Yes') }) },
  // A Slack draft on the linked PR, still open.
  { card: card('engineer-8101-slack', { raised_by: 'Engineer', group: 'ROWS-9101', kind: 'slack_draft', slack: { channel: '#widgets', text: 'Can we confirm the settlement window?' }, question: 'Send this message to #widgets?' }) },
  // Archived settled card for the PR, only reachable through the archive.
  { card: card('engineer-8101-old', { raised_by: 'Engineer', group: '#8101', question: 'Keep the legacy flag?', answer: ans('Drop it', '2026-11-02T15:00:00.000Z') }), archived: true },
  // Noise: a different ticket and words.
  { card: card('planner-9999-colors', { raised_by: 'Planner', group: 'ROWS-9999', question: 'Blue or green buttons?', answer: ans('Blue') }) },
  // A notice is not a decision.
  { card: { id: 'engineer-8101-notice', kind: 'statement', group: '#8101', title: 'Pushed', raised_by: 'Engineer' } },
];
const asks = [
  { id: 'n1', at: '2026-11-21T15:00:00.000Z', item_key: 'ticket:ROWS-9101', kind: 'note', text: 'Settlement date applies to refunds too' },
  { id: 'n2', at: '2026-11-21T16:00:00.000Z', item_key: 'ticket:ROWS-9999', kind: 'note', text: 'Colors are fine' },
];
const isOpen = (d: any) => !d.answer;
const run = (q: Partial<Parameters<typeof searchDecisions>[2]>) => searchDecisions(cards(), asks, { prs: [], tickets: [], terms: [], now: NOW, ...q }, isOpen);
const ids = (r: ReturnType<typeof run>) => r.hits.map((h) => h.id);

test('a PR search finds its settled, open, Slack-draft and archived cards, plus the ticket the board links to it', () => {
  const r = run({ prs: ['8101'] });
  for (const id of ['planner-9101-cutoff', 'engineer-8101-rounding', 'engineer-8101-slack', 'engineer-8101-old', 'n1']) assert.ok(ids(r).includes(id), id);
  assert.ok(!ids(r).includes('planner-9999-colors'));
  assert.ok(!ids(r).includes('engineer-8101-notice'));
  assert.match(r.text, /linked: ROWS-9101/);
  assert.match(r.text, /planner-9101-cutoff \[settled Nov 20 .*\n.*\n    Eric: "Use the settlement date, never the request date"/);
  assert.match(r.text, /engineer-8101-rounding \[open with Eric\]/);
  assert.match(r.text, /engineer-8101-slack \[open with Eric, Slack draft\]/);
  assert.match(r.text, /engineer-8101-old \[settled .*archived\]/);
  assert.match(r.text, /More: ab context --card engineer-8101-rounding/);
});

test('feature words find a decision settled on a different ticket (cross-ticket terminology), with light stemming', () => {
  const r = run({ tickets: ['ROWS-9303'], terms: ['settlement date'] });
  for (const id of ['planner-9101-cutoff', 'qa-9202-settlement', 'n1']) assert.ok(ids(r).includes(id), id);
  assert.ok(!ids(r).includes('planner-9999-colors'));
  assert.deepEqual(stemWords('Settlement Dates'), stemWords('settlement date'));
});

test('nothing matching says so plainly, so the bot knows it may ask', () => {
  const r = run({ tickets: ['ROWS-4040'], terms: ['quantum flux'] });
  assert.equal(r.total, 0);
  assert.match(r.text, /Nothing on the board matches/);
});

test('ranking, --limit, --more and the byte cap: bounded pages that reach every hit', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ card: card(`engineer-8101-m${i}`, { raised_by: 'Engineer', group: '#8101', question: 'Q ' + 'z'.repeat(400), answer: ans('A ' + 'y'.repeat(600)) }) }));
  const seen = new Set<string>();
  let offset: number | null = 0;
  let pages = 0;
  while (offset !== null) {
    const r = searchDecisions(many, [], { prs: ['8101'], tickets: [], terms: [], now: NOW, limit: 25, offset }, isOpen);
    assert.ok(Buffer.byteLength(r.text) <= SEARCH.maxBytes + 200);
    assert.ok(r.hits.length <= 25);
    r.hits.forEach((h) => seen.add(h.id));
    if (r.next !== null) assert.match(r.text, new RegExp(`More: add --more ${r.next}$`));
    offset = r.next;
    pages++;
  }
  assert.equal(seen.size, 40);
  assert.ok(pages >= 2);
  // Direct ref hits rank above word-only hits.
  const r = run({ prs: ['8101'], terms: ['settlement date'] });
  assert.ok(ids(r).indexOf('engineer-8101-rounding') < ids(r).indexOf('qa-9202-settlement'));
});

const ab = (dbPath: string, ...args: string[]) =>
  execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_NO_FORWARD: '1', AB_FILE: '', AGENT_BOARD_TIMEZONE: 'America/New_York' }, encoding: 'utf8' });

test('ab decisions reads live and archived cards and asks from the database, read-only, and refuses an empty or malformed query', () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-dec-')), 'board.db');
  const db = open(dbPath);
  const all = cards();
  db.prepare('INSERT INTO ui_doc (key, json, updated_at) VALUES (?, ?, ?)').run('board', JSON.stringify({ decisions: all.filter((c) => !c.archived).map((c) => c.card), details: {}, asks: [asks[1]] }), 'now');
  const arch = all.find((c) => c.archived)!.card;
  db.prepare('INSERT INTO archive_cards (card_id, json, details_json, answered_at, archived_at) VALUES (?, ?, ?, ?, ?)').run(arch.id, JSON.stringify(arch), null, '2026-11-02T15:00:00.000Z', '2026-11-20T00:00:00.000Z');
  db.prepare('INSERT INTO archive_asks (ask_id, item_key, at, json, archived_at) VALUES (?, ?, ?, ?, ?)').run('n1', asks[0].item_key, asks[0].at, JSON.stringify(asks[0]), '2026-11-22T00:00:00.000Z');
  const before = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get();
  const t = ab(dbPath, 'decisions', '--pr', '#8101', '--terms', 'settlement date');
  for (const id of ['planner-9101-cutoff', 'engineer-8101-rounding', 'engineer-8101-old', 'qa-9202-settlement']) assert.match(t, new RegExp(`• ${id} \\[`));
  assert.match(t, /Settlement date applies to refunds too/);
  assert.doesNotMatch(t, /planner-9999-colors/);
  assert.deepEqual(db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get(), before);
  assert.throws(() => ab(dbPath, 'decisions'), /at least one of --pr, --ticket, --terms/);
  assert.throws(() => ab(dbPath, 'decisions', '--ticket', '9101'), /ROWS-1234/);
});
