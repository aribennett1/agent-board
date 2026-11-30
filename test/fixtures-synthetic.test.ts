// Guard: test/fixtures/cursor must hold synthetic values only (this repo is public).
// The fixtures keep real Cursor response shapes and types, but every id is a <placeholder-N>, every timestamp is
// before 2024 (the account's real data is later), every free-text field is a placeholder, and nothing looks like an
// email, a UUID (in particular a real agent id from /home/box/agent-data/agents) or a token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const DIR = new URL('./fixtures/cursor/', import.meta.url);
const AGENTS = process.env.AGENT_DATA_AGENTS_DIR ?? '/home/box/agent-data/agents';
const CUTOFF_MS = Date.parse('2024-01-01T00:00:00Z');
const ID_KEY = /(Id|^owningUser|^owningTeam)$/;
const TEXT_KEY = /(Message|Tooltip|Url)$/;
const PLACEHOLDER = /^<[a-z][a-z-]*-\d+>$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const TOKEN = /\beyJ[A-Za-z0-9_-]{10,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9-]{20,}|\b[A-Za-z0-9_-]{40,}\b/;

type Problem = { file: string; path: string; rule: string };

/** Walks one parsed fixture and returns rule violations (never the offending value). */
export function fixtureProblems(file: string, json: unknown, realAgentIds: string[] = []): Problem[] {
  const out: Problem[] = [];
  const walk = (v: unknown, path: string, key: string) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`, key));
    if (v && typeof v === 'object') return Object.entries(v).forEach(([k, x]) => walk(x, path ? `${path}.${k}` : k, k));
    const s = String(v);
    const bad = (rule: string) => out.push({ file, path, rule });
    if (EMAIL.test(s)) bad('email');
    if (UUID.test(s)) bad('uuid');
    if (realAgentIds.some((id) => s.includes(id))) bad('real agent id');
    if (TOKEN.test(s)) bad('token-like value');
    if (typeof v === 'string' && ID_KEY.test(key) && !PLACEHOLDER.test(v)) bad('id is not a <placeholder-N>');
    if (typeof v === 'string' && TEXT_KEY.test(key) && !PLACEHOLDER.test(v)) bad('free text is not a <placeholder-N>');
    if (/^\d{13}$/.test(s) && Number(s) >= CUTOFF_MS) bad('epoch-ms timestamp not synthetic (>= 2024)');
    if (/^\d{4}-\d\d-\d\dT/.test(s) && Date.parse(s) >= CUTOFF_MS) bad('ISO timestamp not synthetic (>= 2024)');
  };
  walk(json, '', '');
  return out;
}

const realAgentIds = () => (existsSync(AGENTS) ? readdirSync(AGENTS).filter((d) => UUID.test(d)) : []);

test('test/fixtures/cursor contains only synthetic values', () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 5, 'fixtures present');
  const ids = realAgentIds();
  const problems = files.flatMap((f) => fixtureProblems(f, JSON.parse(readFileSync(new URL(f, DIR), 'utf8')), ids));
  assert.deepEqual(problems, [], `real-looking data in fixtures:\n${problems.map((p) => `${p.file} ${p.path}: ${p.rule}`).join('\n')}`);
});

test('the guard catches real-looking values', () => {
  const realish = {
    owningUser: 'user_01ABCDEFGHJKMNPQRSTVWXYZ0', conversationId: '123e4567-e89b-42d3-a456-426614174000',
    timestamp: String(Date.parse('2026-11-29T00:00:00Z')), currentPeriodStart: '2026-11-26T15:00:00.000Z',
    displayMessage: "You've used 12% of your included usage", note: 'mail me at someone@company.com',
    auth: `eyJ${'a'.repeat(30)}`, byBot: [{ botId: 'agent-dir-id-0001', ppm: 1 }],
  };
  const rules = new Set(fixtureProblems('x.json', realish, ['agent-dir-id-0001']).map((p) => p.rule));
  for (const r of ['email', 'uuid', 'real agent id', 'token-like value', 'id is not a <placeholder-N>', 'free text is not a <placeholder-N>',
    'epoch-ms timestamp not synthetic (>= 2024)', 'ISO timestamp not synthetic (>= 2024)']) assert.ok(rules.has(r), `catches: ${r}`);
  assert.deepEqual(fixtureProblems('ok.json', { botId: '<bot-1>', timestamp: '1700000000000', displayMessage: '<text-1>' }), []);
});
