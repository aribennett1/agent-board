import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.ts';
import { alertMissingWakeLinks, alertNoWakeLink, noWakeLinkCardId } from '../src/wake-alert.ts';
import { deliverToBot } from '../src/deliver.ts';
import { NOTICE_TAIL } from '../src/notices.ts';

// Synthetic fixtures only: temp env files, in-memory DBs, dummy https URLs.
const T0 = Date.parse('2026-11-26T10:00:00.000Z');
const MIN = 60_000;
const at = (ms: number) => new Date(T0 + ms);
const envWith = (text: string) => {
  const f = join(mkdtempSync(join(tmpdir(), 'ab-wakealert-')), '.env');
  writeFileSync(f, text);
  return f;
};
const cardsOf = (db: ReturnType<typeof open>, bot: string) => {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  const ds = row ? (JSON.parse(row.json).decisions as { id: string }[]) : [];
  return ds.filter((d) => d.id === noWakeLinkCardId(bot));
};
const noticesOf = (db: ReturnType<typeof open>, bot: string) =>
  db.prepare("SELECT text FROM ui_notifications WHERE text LIKE ?").all(`${bot} has no wake link%`) as { text: string }[];

test('alertNoWakeLink raises the card once and the notice once per hour', () => {
  const db = open(':memory:');
  const err = console.error;
  const lines: string[] = [];
  console.error = (m: string) => void lines.push(String(m));
  try {
    alertNoWakeLink(db, 'QA', at(0));
    alertNoWakeLink(db, 'QA', at(30 * MIN));
    assert.equal(noticesOf(db, 'QA').length, 1);
    alertNoWakeLink(db, 'QA', at(61 * MIN));
  } finally {
    console.error = err;
  }
  assert.equal(noticesOf(db, 'QA').length, 2);
  assert.equal(cardsOf(db, 'QA').length, 1);
  assert.ok(noticesOf(db, 'QA').every((n) => n.text.endsWith(NOTICE_TAIL)));
  assert.equal(lines.length, 3, 'one loud console line per call');
  assert.match(lines[0], /AB_WEBHOOK_URL_QA.*AB_WEBHOOK_SECRET_QA/);
});

test('deliverToBot with no key for QA fails and leaves the card and notice', async () => {
  const db = open(':memory:');
  const err = console.error;
  console.error = () => {};
  try {
    const r = await deliverToBot(db, { event: 'pr.watch', to_bot: 'QA' }, { envFile: envWith(''), now: () => at(0), fetchImpl: async () => { throw new Error('must not send'); } });
    assert.equal(r, 'failed');
  } finally {
    console.error = err;
  }
  assert.equal(cardsOf(db, 'QA').length, 1);
  assert.equal(noticesOf(db, 'QA').length, 1);
});

test('alertMissingWakeLinks reports every keyed bot without a link', () => {
  const db = open(':memory:');
  const envFile = envWith('AB_WEBHOOK_URL_PLANNER=https://example.test/planner\nAB_WEBHOOK_SECRET_PLANNER=dummy\n');
  const err = console.error;
  console.error = () => {};
  let missing;
  try {
    missing = alertMissingWakeLinks(db, envFile, at(0));
  } finally {
    console.error = err;
  }
  assert.deepEqual(missing, ['QA', 'Engineer', 'dr eggbot']);
  assert.equal(cardsOf(db, 'Planner').length, 0);
  assert.equal(cardsOf(db, 'QA').length, 1);
});
