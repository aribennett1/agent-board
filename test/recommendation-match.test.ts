// A recommendation that names an option by label or a unique piece of its id gets the option's real id from the builder, so the raise
// lint stops refusing it (Engineer's #2027 card, bad_triage twice, Dec 10 2026). SYNTHETIC card text: this repo is public.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCard, recommendedId } from '../src/card-builders.ts';
import { lintRaise, triageError } from '../src/raise-core.ts';

const opts = [{ id: 'retry-twice', label: 'Retry twice', happens: 'Two retries' }, { id: 'retry-five-times', label: 'Retry five times', happens: 'Five retries' }];

test('recommendation resolves by id, label or unique part, and only then', () => {
  assert.equal(recommendedId('retry-twice', opts, opts), 'retry-twice');
  assert.equal(recommendedId('Retry five times', opts, opts), 'retry-five-times');
  assert.equal(recommendedId('twice', opts, opts), 'retry-twice');
  assert.equal(recommendedId('retry', opts, opts), 'retry', 'ambiguous stays as written so lint still refuses it');
  assert.equal(recommendedId('never', opts, opts), 'never');
});

test('a built card with a short recommendation passes the raise lint', () => {
  const b: any = buildCard('decision', {
    title: 'Vendor sync retry count', context: 'The nightly vendor sync stops after one failed page, so the morning report misses rows on bad nights.',
    question: 'How many times should the nightly vendor sync retry a failed page?',
    options: [{ label: 'Retry twice', happens: 'Two retries, then skip the page' }, { label: 'Retry five times', happens: 'Five retries, then skip the page' }],
    recommendation: { id: 'twice', reason: 'Two retries cover the short outages seen so far.' },
  }, { bot: 'Engineer', pr: 9001, topic: 'retry count' } as any);
  assert.equal(b.card.recommendation.id, 'retry-twice');
  assert.equal(triageError(b.card), null);
  assert.equal(lintRaise(b.card, 'raise'), null);
});
