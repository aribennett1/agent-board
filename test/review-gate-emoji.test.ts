import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReviewGate } from '../src/review-gate.ts';

test('the emoji checklist shape (⏳ waiting, ✅ done) is read like task boxes', () => {
  const g = parseReviewGate(`<!-- review-gate -->\n### Review gate: Tier 3 — 3 human approvals, including \`zedatrix\`\n\n**Waiting on:**\n- ⏳ 2/3 human approvals on the current commit (\`vladutdb\`, \`alexmglover\`)\n- ⏳ Approval from \`zedatrix\`\n- ✅ Cally approved the current commit\n- ✅ Bot review \`Cursor Bugbot\` passed\n\n**Why this tier**\n- Tier 3: x\n`);
  assert.deepEqual(g?.items.map((i) => [i.ok, i.kind]), [[false, 'approvals'], [false, 'required'], [true, 'qa'], [true, 'bot']]);
});
