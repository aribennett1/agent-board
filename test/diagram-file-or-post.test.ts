import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagramError, onlyAsksToFileOrPost } from '../src/raise-core.ts';

const card = (question: string) => ({ title: 'UTC gap on time-off lookups', context: 'The time-off lookups compare dates in UTC, so a late-evening request can land on the wrong day.', question });

test('a card that only asks to create a ticket needs no diagram, even when it says lookups (Engineer #2374, Dec 10 2026)', () => {
  assert.equal(diagramError(card('Should I create a follow-up Linear ticket for the UTC lookups?')), null);
  assert.equal(diagramError(card('Do you want me to open an issue for the overlap?')), null);
});

test('a card that only asks to post or edit a note needs no diagram', () => {
  assert.equal(diagramError(card('Should I post a comment on the PR about the midnight overlap?')), null);
  assert.equal(diagramError(card('Can I edit my reply about the merge order?')), null);
});

test('a real flow decision still needs a diagram', () => {
  assert.match(String(diagramError(card('Which day should a late-evening request count on for UTC lookups?'))), /add an svg diagram/);
  assert.match(String(diagramError(card('Should the lookups use the company time zone, and should I create a ticket?'))), /add an svg diagram/);
  assert.equal(onlyAsksToFileOrPost('Should I create a ticket? And which day counts?'), false);
});
