import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';

const ab = (dbPath: string, ...args: string[]) => {
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, ['bin/ab.mjs', ...args], { env: { ...abEnv(), AGENT_BOARD_DB: dbPath, AB_NO_SERVER: '1', AB_FILE: '' }, encoding: 'utf8' })), stderr: '' };
  } catch (err: any) {
    return { code: typeof err.status === 'number' ? err.status : 1, out: null, stderr: String(err.stderr ?? '') };
  }
};

const fresh = () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'ab-shape-')), 'board.db');
  open(dbPath).close();
  return dbPath;
};

const valid = (extra: Record<string, unknown> = {}) => ({
  id: 'planner-shape-ok',
  title: 'Checkout image compression',
  context: 'The checkout page is slow because it loads every product image at full size before the page can be used.',
  question: 'Should we compress the images?',
  what_happens_after: 'The assistant starts compressing them.',
  options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'Hold' }],
  priority: 'medium',
  group: 'ROWS-5207',
  card_ref: 'https://linear.app/rows/issue/ROWS-5207/checkout-images',
  ...extra,
});

const boardIds = (dbPath: string) => {
  const row = open(dbPath).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json?: string } | undefined;
  if (!row?.json) return [];
  return (JSON.parse(row.json).decisions as { id: string }[]).map((d) => d.id);
};

test('a complete raise with --bot writes the card', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid()));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(boardIds(db), ['planner-shape-ok']);
});

test('raised_by in the JSON is accepted without --bot', () => {
  const db = fresh();
  const r = ab(db, 'raise', JSON.stringify(valid({ raised_by: 'QA', id: 'qa-shape-json' })));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(boardIds(db), ['qa-shape-json']);
});

test('svg is optional; a raise without it still succeeds', () => {
  const db = fresh();
  const card = valid({ id: 'planner-no-svg' });
  assert.equal('svg' in card, false);
  const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(card));
  assert.equal(r.code, 0, r.stderr);
});

test('a free-text card (allowCustom and no options) is allowed', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-freetext', options: [], allowCustom: true })));
  assert.equal(r.code, 0, r.stderr);
});

test('a PR group with a matching GitHub card_ref is allowed', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(valid({
    id: 'engineer-pr-shape',
    group: 'rows-backend#2019',
    card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2019',
  })));
  assert.equal(r.code, 0, r.stderr);
});

test('raise without --bot or raised_by takes the bot from the id prefix; with no bot prefix either it exits 2 and leaves the board untouched', () => {
  const db = fresh();
  const filled = fresh();
  assert.equal(ab(filled, 'raise', JSON.stringify(valid())).code, 0);
  assert.equal(boardIds(filled).length, 1);
  const r = ab(db, 'raise', JSON.stringify(valid({ id: 'vendor-sync-no-bot' })));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--bot/);
  assert.deepEqual(boardIds(db), []);
});

test('an unknown --bot name is refused and the board is untouched', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'ops', JSON.stringify(valid()));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--bot must be/);
  assert.deepEqual(boardIds(db), []);
});

test('id prefix must match the raising bot', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'QA', JSON.stringify(valid({ id: 'planner-wrong-prefix' })));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /id must start with qa-/);
  assert.deepEqual(boardIds(db), []);
});

test('what_happens_after is required, non-empty, and at least 4 plain words', () => {
  const db = fresh();
  for (const [i, after] of [undefined, '', '   ', 'Go.'].entries()) {
    const card = valid({ id: 'planner-after-' + i });
    if (after === undefined) delete (card as any).what_happens_after;
    else (card as any).what_happens_after = after;
    const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(card));
    assert.equal(r.code, 2, String(after));
    assert.match(r.stderr, /what_happens_after/);
    assert.deepEqual(boardIds(db), []);
  }
});

test('options need at least two unique ids and none may be preselected', () => {
  const db = fresh();
  const one = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-one-opt', options: [{ id: 'a', label: 'Yes' }] })));
  assert.equal(one.code, 2);
  assert.match(one.stderr, /at least two options/);
  const dup = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-dup-opt', options: [{ id: 'a', label: 'Yes' }, { id: 'a', label: 'Hold' }] })));
  assert.equal(dup.code, 2);
  assert.match(dup.stderr, /unique id/);
  const pre = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-pre', options: [{ id: 'a', label: 'Yes', selected: true }, { id: 'b', label: 'Hold' }] })));
  assert.equal(pre.code, 2);
  assert.match(pre.stderr, /preselected/);
  assert.deepEqual(boardIds(db), []);
});

test('group is required and must be a ticket key or a PR', () => {
  const db = fresh();
  for (const [i, group] of [undefined, '', 'dev-merge', 'PR #2019', 'pr:rows-backend/2019'].entries()) {
    const card = valid({ id: 'planner-group-' + i });
    if (group === undefined) delete (card as any).group;
    else (card as any).group = group;
    const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(card));
    assert.equal(r.code, 2, String(group));
    assert.match(r.stderr, /group is required|group must be/);
    assert.deepEqual(boardIds(db), []);
  }
});

test('card_ref must be a Linear or GitHub URL that matches group', () => {
  const db = fresh();
  // A ticket group with no link gets the Linear link filled in from the group, not a refusal.
  const missing = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-nolink', card_ref: undefined })));
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(storedCard(db, 'planner-nolink').card_ref, /^https:\/\/linear\.app\/rows\/issue\/ROWS-\d+$/);
  const wrongTicket = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-wrong-ticket', card_ref: 'https://linear.app/rows/issue/ROWS-1/x' })));
  assert.equal(wrongTicket.code, 2);
  assert.match(wrongTicket.stderr, /must match group/);
  // A ticket group with a PR link is regrouped under that PR, not refused.
  const prLink = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-pr-link', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/1' })));
  assert.equal(prLink.code, 0, prLink.stderr);
  assert.equal(storedCard(db, 'planner-pr-link').group, '#1');
  const notLinear = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-not-linear', card_ref: 'https://example.com/x' })));
  assert.equal(notLinear.code, 2);
  assert.match(notLinear.stderr, /Linear URL/);
  const badPr = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(valid({
    id: 'engineer-bad-pr', group: 'rows-backend#2019', card_ref: 'https://github.com/ROWSHR/other/pull/2019',
  })));
  assert.equal(badPr.code, 2);
  assert.match(badPr.stderr, /repo must match group/);
  const wrongNum = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(valid({
    id: 'engineer-wrong-num', group: '#2019', card_ref: 'https://github.com/ROWSHR/rows-backend/pull/12',
  })));
  assert.equal(wrongNum.code, 2);
  assert.match(wrongNum.stderr, /PR number must match/);
  assert.deepEqual(boardIds(db).sort(), ['planner-nolink', 'planner-pr-link']);
});

test('priority is required and must be high, medium or low', () => {
  const db = fresh();
  const missing = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(((c) => { delete (c as any).priority; return c; })(valid({ id: 'planner-noprio' }))));
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /priority is required/);
  const bad = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-badprio', priority: 'urgent' })));
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /priority/);
  assert.deepEqual(boardIds(db), []);
});

test('unknown fields are rejected and the board is untouched', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-unknown', mystery: true })));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown field/);
  assert.deepEqual(boardIds(db), []);
});

test('a re-raise without --bot keeps the stored author, but still has to pass the other checks', () => {
  const db = fresh();
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid())).code, 0);
  const ok = ab(db, 'raise', JSON.stringify(valid({ context: 'The checkout page is still slow because full-size images load before the page can be used.' })));
  assert.equal(ok.code, 0, ok.stderr);
  const row = JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json);
  assert.equal(row.decisions[0].raised_by, 'Planner');
  const badGroup = ab(db, 'raise', JSON.stringify(valid({ question: 'Should we compress the images now?', group: 'dev-merge' })));
  assert.equal(badGroup.code, 2);
  assert.match(badGroup.stderr, /group is required|group must be/);
  const noPrio = ab(db, 'raise', JSON.stringify(((c) => { delete (c as any).priority; return c; })(valid({ question: 'Compress the images today?' }))));
  assert.equal(noPrio.code, 2);
  assert.match(noPrio.stderr, /priority is required/);
  assert.equal(JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json).decisions[0].question, 'Should we compress the images?');
});

const setupCard = (extra: Record<string, unknown> = {}) => {
  const { group: _g, card_ref: _c, ...rest } = valid({
    id: 'qa-setup-token',
    title: 'Token for the QA bot',
    context: 'The QA bot cannot read private repositories yet because it has no access token on the shared machine.',
    question: 'Should the QA bot get a read-only token?',
  });
  return { ...rest, ...extra } as Record<string, unknown>;
};

test('a bot-setup card with no group and no link raises and is stored without either', () => {
  const db = fresh();
  const r = ab(db, 'raise', '--bot', 'QA', JSON.stringify(setupCard()));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.card.link, null);
  assert.deepEqual(boardIds(db), ['qa-setup-token']);
  const stored = (JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions as any[])[0];
  assert.equal('group' in stored, false);
  assert.equal(stored.card_ref, null);
  assert.equal(stored.raised_by, 'QA');
});

test('a setup card may use group bots or setup, with or without a plain http(s) link', () => {
  const db = fresh();
  assert.equal(ab(db, 'raise', '--bot', 'QA', JSON.stringify(setupCard({ id: 'qa-setup-one', group: 'setup' }))).code, 0);
  assert.equal(ab(db, 'raise', '--bot', 'QA', JSON.stringify(setupCard({ id: 'qa-setup-two', group: 'bots', card_ref: 'https://docs.example.test/bots/tokens' }))).code, 0);
  const bad = ab(db, 'raise', '--bot', 'QA', JSON.stringify(setupCard({ id: 'qa-setup-three', group: 'bots', card_ref: 'not a url' })));
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /card_ref must be an http\(s\) URL/);
  assert.deepEqual(boardIds(db), ['qa-setup-one', 'qa-setup-two']);
});

test('PR and ticket cards still need their group and matching link', () => {
  const db = fresh();
  const noLink = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(setupCard({ id: 'engineer-pr-nolink', group: 'acme-app#123' })));
  assert.equal(noLink.code, 2);
  assert.match(noLink.stderr, /card_ref \(or link\) is required/);
  const ticketNoLink = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(setupCard({ id: 'planner-ticket-nolink', group: 'ROWS-123' })));
  assert.equal(ticketNoLink.code, 0, ticketNoLink.stderr);
  assert.equal(storedCard(db, 'planner-ticket-nolink').card_ref, 'https://linear.app/rows/issue/ROWS-123');
  const linkNoGroup = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(setupCard({ id: 'engineer-link-nogroup', card_ref: 'https://github.com/ROWSHR/app/pull/123' })));
  assert.equal(linkNoGroup.code, 2);
  assert.match(linkNoGroup.stderr, /group is required/);
  assert.deepEqual(boardIds(db), ['planner-ticket-nolink']);
});

const storedCard = (db: string, id: string) =>
  (JSON.parse((open(db).prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as any).json).decisions as any[]).find((d) => d.id === id);

test('repeat_of: settable on raise, validated against open, answered and archived cards, kept on a re-raise', () => {
  const db = fresh();
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-first' }))).code, 0);
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-second', repeat_of: 'planner-first' }))).code, 0);
  assert.equal(storedCard(db, 'planner-second').repeat_of, 'planner-first');
  // an answered earlier card still counts
  assert.equal(ab(db, 'answer', 'planner-first', 'a', '--by', 'app').code, 0);
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-third', repeat_of: 'planner-first' }))).code, 0);
  // an archived earlier card counts too
  open(db).prepare("INSERT INTO archive_cards (card_id, json, archived_at) VALUES ('planner-old', '{}', '2026-01-01T00:00:00Z')").run();
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-fourth', repeat_of: 'planner-old' }))).code, 0);
  // unknown, self and blank are refused and nothing is written
  for (const [id, of] of [['planner-fifth', 'planner-nope'], ['planner-sixth', 'planner-sixth'], ['planner-seventh', ' ']]) {
    const r = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id, repeat_of: of })));
    assert.equal(r.code, 2, id);
    assert.match(r.stderr, /repeat_of/);
  }
  assert.equal(storedCard(db, 'planner-fifth'), undefined);
  // a re-raise that leaves repeat_of out keeps it
  assert.equal(ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-second', question: 'Should we compress all the images?' }))).code, 0);
  assert.equal(storedCard(db, 'planner-second').repeat_of, 'planner-first');
});

test('ab already-answered --card tags a repeat without touching the card; the plan-question form is unchanged', () => {
  const db = fresh();
  ab(db, 'raise', '--bot', 'QA', JSON.stringify(valid({ id: 'qa-earlier' })));
  ab(db, 'raise', '--bot', 'QA', JSON.stringify(valid({ id: 'qa-later' })));
  const before = storedCard(db, 'qa-later');
  const r = ab(db, 'already-answered', '--card', 'qa-later', '--repeat-of', 'qa-earlier', '--bot', 'QA');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out, { ok: true, status: 'repeat-tagged', id: 'qa-later', repeat_of: 'qa-earlier' });
  assert.deepEqual(storedCard(db, 'qa-later'), { ...before, repeat_of: 'qa-earlier' });
  assert.equal(ab(db, 'already-answered', '--card', 'qa-later', '--repeat-of', 'qa-missing').code, 2);
  assert.equal(ab(db, 'already-answered', '--card', 'qa-later', '--repeat-of', 'qa-later').code, 2);
  assert.equal(ab(db, 'already-answered', '--card', 'qa-missing', '--repeat-of', 'qa-earlier').code, 5);
  assert.equal(ab(db, 'already-answered', '--card', 'qa-later').code, 2);
  // plan-question form still validates as before
  assert.match(ab(db, 'already-answered', 'ticket:ROWS-1', 'Q1').stderr, /usage: ab already-answered <item> <Qid>/);
});

const glanceOf = (ids: string[] = ['a', 'b']) => ({
  asking: 'Whether to go ahead with this change.',
  outcomes: ids.map((id) => ({ id, happens: id === 'a' ? 'The change is applied as written.' : 'Nothing is applied yet.' })),
});

test('glance.ticket may be omitted when the card has no ticket', () => {
  const db = fresh();
  const noTicket = (extra: Record<string, unknown>) => {
    const { group: _g, card_ref: _c, ...card } = valid(extra);
    return card;
  };
  const r = ab(db, 'raise', '--bot', 'Grok Bot', JSON.stringify(noTicket({ id: 'grok-glance-setup', glance: glanceOf() })));
  assert.equal(r.code, 0, r.stderr);
  const r2 = ab(db, 'raise', '--bot', 'Grok Bot', JSON.stringify(noTicket({ id: 'grok-glance-empty', glance: { ticket: {}, ...glanceOf() } })));
  assert.equal(r2.code, 0, r2.stderr);
  const pr = valid({
    id: 'engineer-glance-pr',
    group: 'rows-backend#2019',
    card_ref: 'https://github.com/ROWSHR/rows-backend/pull/2019',
    glance: glanceOf(),
  });
  const r3 = ab(db, 'raise', '--bot', 'Engineer', JSON.stringify(pr));
  assert.equal(r3.code, 0, r3.stderr);
});

test('a raise refusal exits non-zero with NOT POSTED and no ok:true, including a missing glance.ticket on a ticket card', () => {
  const db = fresh();
  const missing = ab(db, 'raise', '--bot', 'Planner', JSON.stringify(valid({ id: 'planner-glance-ticket', glance: glanceOf() })));
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /NOT POSTED/);
  assert.match(missing.stderr, /glance\.ticket needs an id/);
  assert.equal(missing.out, null);
  const noBot = ab(db, 'raise', JSON.stringify(valid({ id: 'glance-nobot-card' })));
  assert.equal(noBot.code, 2);
  assert.match(noBot.stderr, /NOT POSTED/);
  assert.deepEqual(boardIds(db), []);
});
