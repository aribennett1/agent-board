import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSayRef, assertProvableKeys } from '../src/item-keys.ts';
import { wakeBot } from '../src/bot-wake.ts';

// ops/claude-launch and ops/ci-wait wake bots with these keys; the proof the wake asks for must be accepted (Dec 10 2026: refused bad_ref).
test('claude: and ci: wake keys are accepted as ab say --ref', () => {
  for (const k of ['claude:ea00197f-4a27-4263-a8c4-ad141107020e', 'ci:rows-backend#2374']) assert.deepEqual(parseSayRef(k), { kind: 'item', key: k });
});

test('wakeBot refuses an item key its own proof would refuse, before sending', async () => {
  assert.throws(() => assertProvableKeys(['pr:rows-backend/1', 'k1', 'bogus:1']), /bogus:1/);
  let sent = false;
  await assert.rejects(wakeBot({ kind: 'act', bot: 'engineer', task: 't', at: new Date().toISOString(), refs: [], okLine: '', failLine: '',
    items: [{ key: 'bogus:1', kind: 'x', ref: 'x', link: null }], payload: { to_bot: 'Engineer' }, send: async () => (sent = true) } as any), /ITEM_KEY_KINDS/);
  assert.equal(sent, false);
});
