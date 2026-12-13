import { test, expect } from "vitest";
import { workStages, CAR_TONES } from "../src/workStages";
// Blocked stage (t1298u): stopped runs with uncommitted work or a refused launch; ticket-only work included; the tone is in the shared legend.
const assert = { deepEqual: (a: unknown, b: unknown) => expect(a).toEqual(b), equal: (a: unknown, b: unknown) => expect(a).toBe(b), match: (a: string, r: RegExp) => expect(a).toMatch(r), ok: (v: unknown) => expect(v).toBeTruthy() };
test('workStages: a Blocked stage with the blocked tone (in the shared legend), ticket-only named by ticket, handed PRs not repeated', () => {
  const now = Date.parse('2026-12-13T06:00:00Z');
  const stages = workStages([{ bot: 'Engineer', blocked: [{ key: 'blocked:run:r', bot: 'Engineer', pr: null, ticket: 'ROWS-6810', branch: 'b', worktree: '/w/6810', reason: 'infra_failure', detail: 'php-check infra failure, 3 uncommitted', since: '2026-12-13T05:00:00Z', uncommitted: 3 },
    { key: 'blocked:env:/w/2441', bot: 'Engineer', pr: 2441, ticket: null, branch: null, worktree: '/w/2441', reason: 'env_preflight', detail: 'environment: passport_key_invalid', since: '2026-12-13T05:10:00Z', uncommitted: 2 }],
    handed: [{ label: '#2441', repo: 'rows-backend', pr: 2441, title: null, link: null, woken_at: '2026-12-13T05:00:00Z', stalled: false, waiting_on: { text: 'a failing check', source: 'check', since: null } }] }], [], now);
  assert.deepEqual(stages.map((s) => s.stage), ['blocked']);
  assert.equal(stages[0].items[0].name, 'ROWS-6810'); assert.match(stages[0].items[0].detail, /^no PR · php-check infra failure/);
  assert.ok(stages[0].items.every((i) => i.tone === 'blocked'));
  assert.ok(CAR_TONES.some((t) => t.tone === 'blocked'));
});
