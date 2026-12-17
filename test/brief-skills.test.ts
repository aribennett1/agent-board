// Item 6 of the cost work (Eric, Dec 17 2026): the brief names only the skills the item needs. Public repo: placeholder data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderBrief, skillsFor, type BriefFacts } from '../src/item-brief.ts';

const AT = '2026-12-17T15:00:00.000Z';
const base = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  item: { kind: 'pr', repo: 'widgets', number: 1 }, bot: 'Engineer', card_text: null, pr_missing: null, wait: null, ledger: [], status_note: null, notes: [], feed_at: AT, cards: [], files: [],
  pr: { repo: 'widgets', repo_full: null, number: 1, title: 'x', link: null, branch: 'b', base: 'dev', head_sha: 'a'.repeat(40), head_committed_at: AT, state: 'open', ci: 'passing', checks: null,
    requested: [], approved_by: [], changes_requested_by: [], additions: 1, deletions: 1, files_count: 1, unresolved_count: 0, unresolved: [] },
  ...over,
});

test('a quiet Engineer PR gets only the base set; CI failure, threads and open cards add their skill', () => {
  assert.deepEqual(skillsFor(base()), ['engineer-plan-and-verify', 'rows-backend-standards', 'ponytail', 'learn-from-misses']);
  const busy = base({ ledger: [{ id: 'ci:widgets/1:test', kind: 'failed_check', state: 'assigned', owner: 'Engineer', waiting_on: null, attempts: 0 }], cards: [{ id: 'engineer-x', title: 't', open: true, at: AT }] });
  busy.pr!.unresolved_count = 2;
  assert.deepEqual(skillsFor(busy).slice(4), ['ci-flake-triage', 'eric-writing', 'eric-context-story', 'bro']);
  const resolved = base({ ledger: [{ id: 'ci:widgets/1:test', kind: 'failed_check', state: 'resolved', owner: null, waiting_on: null, attempts: 1 }] });
  assert.ok(!skillsFor(resolved).includes('ci-flake-triage'), 'a resolved failure needs no triage skill');
});

test('QA never gets the writing or card skills, and the brief prints the list once', () => {
  const f = base({ bot: 'QA', cards: [{ id: 'qa-x', title: 't', open: true, at: AT }] });
  assert.deepEqual(skillsFor(f), ['qa-clean-context-check', 'rows-backend-standards', 'ponytail-review', 'learn-from-misses']);
  const out = renderBrief(f);
  assert.equal(out.match(/^SKILLS /gm)?.length, 1);
  assert.match(out, /SKILLS \(load these; any other only when the work turns out to need it\): qa-clean-context-check, /);
  assert.equal(skillsFor(base({ bot: 'Somebody' })).length, 0);
});
