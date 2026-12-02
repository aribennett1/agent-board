import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gateOf, parseReviewGate } from '../src/review-gate.ts';

const sample = (n: number) => readFileSync(new URL(`./fixtures/review-gate/rows-backend-${n}.md`, import.meta.url), 'utf8');

test('PR 2122: tier 1, changes requested by two people, 0/1 approvals, Cally and both bots passed', () => {
  const g = parseReviewGate(sample(2122))!;
  assert.deepEqual([g.tier, g.need, g.met, g.sha], [1, 1, false, 'c3ac645']);
  assert.deepEqual(g.items.map((i) => [i.kind, i.ok]), [['changes', false], ['approvals', false], ['qa', true], ['bot', true], ['bot', true]]);
  assert.deepEqual(g.items[0].who, ['abucurows', 'alexmglover']);
  assert.deepEqual([g.items[1].have, g.items[1].need], [0, 1]);
  assert.deepEqual(g.items[2].who, ['Cally']);
  assert.deepEqual(g.items[4].who, ['Cursor Security Agent: Security Reviewer']);
});

test('PR 2115: "Requirements met." with the approver named', () => {
  const g = parseReviewGate(sample(2115))!;
  assert.equal(g.met, true);
  assert.ok(g.items.every((i) => i.ok));
  assert.deepEqual([g.items[1].have, g.items[1].need, g.items[1].who], [1, 1, ['vladutdb']]);
});

test('PR 2104: tier 3 including a named person, partial approvals, a required approver still missing', () => {
  const g = parseReviewGate(sample(2104))!;
  assert.deepEqual([g.tier, g.need, g.including], [3, 3, 'zedatrix']);
  assert.deepEqual(g.items.slice(0, 2).map((i) => [i.kind, i.ok, i.have, i.who]), [['approvals', false, 1, ['abucurows']], ['required', false, undefined, ['zedatrix']]]);
});

test('PR 2103 and 2076: a stale Cally review is an unchecked qa item, not a bot', () => {
  for (const n of [2103, 2076]) {
    const g = parseReviewGate(sample(n))!;
    const qa = g.items.find((i) => i.kind === 'qa')!;
    assert.deepEqual([qa.ok, qa.who], [false, ['Cally']]);
    assert.match(qa.text, /older commit/);
  }
});

test('an unknown checklist line is kept as "other"; a non-gate body is null; the reasons are never read as items', () => {
  const body = '<!-- review-gate -->\n### Review gate: Tier 2 — 2 human approvals\n\n**Waiting on:**\n- [ ] A brand new rule\n\n**Why this tier**\n- [ ] not an item\n';
  const g = parseReviewGate(body)!;
  assert.deepEqual(g.items.map((i) => [i.kind, i.text]), [['other', 'A brand new rule']]);
  assert.equal(parseReviewGate('LGTM'), null);
  assert.equal(parseReviewGate(undefined), null);
});

test('gateOf takes the github-actions comment and ignores a human quoting it', () => {
  const g = gateOf([{ author: { login: 'someone' }, body: sample(2115) }, { author: { login: 'github-actions' }, body: sample(2122) }]);
  assert.equal(g?.sha, 'c3ac645');
  assert.equal(gateOf([{ author: { login: 'someone' }, body: sample(2115) }]), null);
});
