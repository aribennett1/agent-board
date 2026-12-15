import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { rulesMarkdown } from '../src/bot-rules.ts';
import { detailKeyOf, isItemKey, parseSayRef, proofCommand, ITEM_KEY_KINDS } from '../src/item-keys.ts';
import { namesComment } from '../src/pr-comment-card.ts';
import {
  AFTER_MIN_WORDS,
  CONTEXT_MAX,
  CONTEXT_MIN_WORDS,
  GLANCE_SUMMARY_MAX,
  GLANCE_SUMMARY_MIN_WORDS,
  PARA_MAX,
  QUESTION_CONTEXT_MAX,
  SAY_MAX,
  SAY_MIN_WORDS,
  TITLE_MAX,
  VIDEO_MAX_MB,
} from '../src/raise-core.ts';
import { MAX_VISIBLE } from '../src/first-sentence.ts';
import { abEnv } from './helpers.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('docs/BOT-RULES.md matches rulesMarkdown() so the committed note cannot drift from the code', () => {
  const onDisk = readFileSync(join(ROOT, 'docs/BOT-RULES.md'), 'utf8');
  assert.equal(onDisk, rulesMarkdown());
});

test('the rules note states every lint limit and every wake-key kind from the code', () => {
  const doc = rulesMarkdown();
  for (const n of [
    CONTEXT_MAX, PARA_MAX, TITLE_MAX, CONTEXT_MIN_WORDS, SAY_MAX, SAY_MIN_WORDS,
    AFTER_MIN_WORDS, GLANCE_SUMMARY_MAX, GLANCE_SUMMARY_MIN_WORDS, QUESTION_CONTEXT_MAX,
    MAX_VISIBLE, VIDEO_MAX_MB,
  ]) {
    assert.match(doc, new RegExp(`\\b${n}\\b`), `missing limit ${n}`);
  }
  for (const kind of ITEM_KEY_KINDS) {
    assert.match(doc, new RegExp('`' + kind + ':'), `missing kind ${kind}`);
  }
  assert.match(doc, /Never tell the owner it was posted/);
  assert.match(doc, /exit codes:.*\b6\b/i);
  assert.match(doc, /NOT POSTED/);
  assert.match(doc, /glance\.ticket/);
  assert.match(doc, /\{id, summary\}/);
  assert.match(doc, new RegExp(proofCommand('<key>').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('ab rules --full prints that same note', () => {
  const out = execFileSync(process.execPath, [join(ROOT, 'bin/ab.mjs'), 'rules', '--full'], {
    env: { ...abEnv(), AB_TELEMETRY_DISABLE: '1' },
    encoding: 'utf8',
  });
  assert.equal(out, rulesMarkdown());
});

test('detailKeyOf accepts every wake-key kind and still refuses unknown prefixes', () => {
  assert.equal(detailKeyOf('decision:qa-known'), 'decision:qa-known');
  assert.equal(detailKeyOf('pr:rows-backend/1917'), 'pr:rows-backend/1917');
  assert.equal(detailKeyOf('prc:rows-backend/1917:31'), 'prc:rows-backend/1917:31');
  assert.equal(detailKeyOf('chk:rows-backend/1917:Tests'), 'chk:rows-backend/1917:Tests');
  assert.equal(detailKeyOf('rev:rows-backend/1917'), 'rev:rows-backend/1917');
  assert.equal(detailKeyOf('attn:rows-backend/1917'), 'attn:rows-backend/1917');
  assert.equal(detailKeyOf('ROWS-1234'), 'ticket:ROWS-1234');
  assert.equal(detailKeyOf('qa-known'), 'decision:qa-known');
  assert.equal(detailKeyOf('foo:bar'), null);
  assert.equal(detailKeyOf('not a key'), null);
});

test('parseSayRef accepts urls, card ids and wake keys, and normalizes decision:<id>', () => {
  assert.deepEqual(parseSayRef('https://github.com/ROWSHR/rows-backend/pull/1917'), {
    kind: 'url', stored: 'https://github.com/ROWSHR/rows-backend/pull/1917',
  });
  assert.deepEqual(parseSayRef('qa-known'), { kind: 'card', id: 'qa-known', fromKey: false });
  assert.deepEqual(parseSayRef('decision:qa-known'), { kind: 'card', id: 'qa-known', fromKey: true });
  assert.deepEqual(parseSayRef('pr:rows-backend/1917'), { kind: 'item', key: 'pr:rows-backend/1917' });
  assert.deepEqual(parseSayRef('prc:rows-backend/1917:31'), { kind: 'item', key: 'prc:rows-backend/1917:31' });
  assert.deepEqual(parseSayRef('not a link'), { kind: 'bad' });
  assert.equal(isItemKey('chk:rows-backend/1917:Tests'), true);
  assert.equal(isItemKey('qa-known'), false);
});

test('every wake item key a producer emits passes ab say --ref (resource-watch woke Grok Bot with resource:mem, refused bad_ref, Dec 4 2026)', () => {
  // Producers outside src/ (eric-skills/ops/resource-watch-wake.mjs) build keys by hand; the proof line they print must be postable.
  for (const key of ['resource:mem', 'resource:cpu', 'failure:refusal:Grok-Bot:notify', 'pr:rows-backend/1917', 'chk:rows-backend/1917:Tests', 'ticket:ROWS-1']) {
    assert.notEqual(parseSayRef(key).kind, 'bad', key);
  }
  for (const kind of ITEM_KEY_KINDS) assert.equal(parseSayRef(`${kind}:x1`).kind === 'bad', false, kind);
});

test('namesComment treats a prc: wake key as naming that comment', () => {
  const url = 'https://github.com/ROWSHR/rows-backend/pull/1917#discussion_r31';
  assert.equal(namesComment('prc:rows-backend/1917:31', url, '31', 1917), true);
  assert.equal(namesComment('prc:rows-backend/1917:99', url, '31', 1917), false);
  assert.equal(namesComment(url, url, '31', 1917), true);
});

test('pr-watch blocker keys (blk:) are proof refs ab say accepts, and itemKey refuses a kind ab say would refuse', async () => {
  const { itemKey } = await import('../src/item-keys.ts');
  const key = 'blk:rows-backend/1821:conflict:48971335a60f1ee46fbeb87fb2ab8be414c8fd65:conflict';
  assert.deepEqual(parseSayRef(key), { kind: 'item', key });
  assert.equal(itemKey('blk', 'rows-backend/1821:conflict:abc'), 'blk:rows-backend/1821:conflict:abc');
  assert.throws(() => itemKey('nope' as any, 'x'), /unknown kind/);
});

test('every wake item key prefix pr-watch mints is in ITEM_KEY_KINDS', () => {
  const src = readFileSync(join(ROOT, 'src/pr-watch.ts'), 'utf8');
  for (const m of src.matchAll(/makeItemKey\('([a-z]+)'/g)) assert.ok((ITEM_KEY_KINDS as readonly string[]).includes(m[1]), m[1]);
  assert.doesNotMatch(src, /`(blk|chk):\$\{/, 'build pr-watch item keys with makeItemKey, not a raw template');
});
