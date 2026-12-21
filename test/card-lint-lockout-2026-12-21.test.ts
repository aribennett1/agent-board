// Card lint and lockout fixes (Eric, Dec 21 2026): the card contract in ab brief / ab schema, quoted lines and code blocks
// not counted toward the context and paragraph limits, a free --check on ab build and ab raise, and no card_blocked lockout on a card id.
// Fixtures are synthetic (this repo is public).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.ts';
import { abEnv } from './helpers.ts';
import { contextError, paragraphError, prcContextError, lintRaise } from '../src/raise-core.ts';

const fresh = () => { const p = join(mkdtempSync(join(tmpdir(), 'ab-lint-')), 'board.db'); open(p).close(); return p; };
const ab = (db: string, bot: string | undefined, args: string[], input?: string) => {
  const env = { ...abEnv(), AGENT_BOARD_DB: db, AB_NO_SERVER: '1', AB_FILE: '' } as NodeJS.ProcessEnv;
  delete env.AGENT_BOT; delete env.CURSOR_CONVERSATION_ID; delete env.AB_LEGACY_STRIKES;
  if (bot) env.AGENT_BOT = bot;
  const r = spawnSync(process.execPath, ['bin/ab.mjs', ...args], { env, encoding: 'utf8', input });
  let json: any = null; try { json = JSON.parse(r.stdout); } catch { const l = r.stdout.trim().split('\n').filter((x) => x.startsWith('{')).pop(); try { json = l ? JSON.parse(l) : null; } catch { json = null; } }
  return { code: r.status ?? 1, stderr: r.stderr, stdout: r.stdout, json };
};
const strikes = (db: string) => { const d = join(db, '..', 'lint-strikes'); return existsSync(d) ? readdirSync(d).sort() : []; };
const F = '\u0060\u0060\u0060';

const base = (extra: Record<string, unknown> = {}) => ({
  id: 'engineer-pr-9001-shape', title: 'Vendor sync retry choice', group: '#9001', link: 'https://github.com/ROWSHR/rows-backend/pull/9001', priority: 'medium',
  context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows on bad nights.',
  question: 'How many times should the nightly vendor sync retry a failed page?', what_happens_after: 'Engineer sets the retry count and pushes the change.',
  options: [{ id: 'two', label: 'Twice' }, { id: 'five', label: 'Five times' }],
  tier: 'decision', estimate: '1 min',
  glance: { asking: 'Pick the vendor sync retry count', outcomes: [{ id: 'two', happens: 'Two retries, then skip' }, { id: 'five', happens: 'Five retries, then skip' }] },
  ...extra,
});

test('ab schema and ab brief print the compact card contract with the limits and the free pre-flight', () => {
  const db = fresh();
  const sc = ab(db, 'Engineer', ['schema']);
  assert.equal(sc.code, 0, sc.stderr);
  for (const out of [sc.stdout, ab(db, 'Engineer', ['schema', 'decision']).stdout, ab(db, 'Engineer', ['brief', '9001', '--bot', 'Engineer']).stdout]) {
    assert.match(out, /CARD CONTRACT/);
    assert.match(out, /title: 60 characters or fewer/);
    assert.match(out, /context: 800 prose characters or fewer; paragraphs: 280/);
    assert.match(out, /quoted lines \(starting with >\) and fenced code blocks do not count/);
    assert.match(out, /engineer-prc-\* cards: quote the reviewer comment/);
    assert.match(out, /ab build <kind> --bot <name> \.\.\. --check/);
    assert.match(out, /ab raise --bot <name> --check/);
    assert.match(out, /a card id is never blocked/);
  }
});

const longQuote = '> ' + 'The reviewer explains the narrow screen case in one long run-on sentence that keeps going and going without any break at all so it would be far past the paragraph limit on its own if quoted lines counted toward it and it keeps going well past that';
const code = F + 'php\n' + '$rows = $this->repository->findByCompanyAndDateRange($company, $from, $to, $includeDeleted, $onlyActive, $withTrashed, $orderBy, $limit, $offset);\n' + F;

test('a prc card with a long Bugbot blockquote and a code block passes the context and paragraph limits', () => {
  const context = 'Bugbot flagged the date range lookup on the report page.\n\n' + longQuote + '\n>\n' + longQuote + '\n>\n' + longQuote + '\n\n' + code + '\n\nThe fix keeps the lookup in company time and adds a test.';
  assert.ok(context.length > 800, 'the whole context is over 800 chars: ' + context.length);
  assert.equal(contextError(context), null);
  assert.equal(paragraphError(longQuote, 'details[0]'), null);
  const d = base({ id: 'engineer-prc-2446-5006343202', context, group: '#9001' });
  assert.equal(prcContextError(d), null);
  const r = lintRaise(structuredClone(d), 'raise');
  assert.ok(!r || !['bad_context', 'long_paragraph', 'prc_no_context'].includes(r.rule ?? ""), JSON.stringify(r));
});

test('over-long prose outside quotes and fences is still refused deterministically', () => {
  const prose = ('word '.repeat(40)).trim();
  const over = (prose + ' ').repeat(5).trim();
  assert.ok(over.length > 800);
  assert.match(String(contextError(over + '\n\n' + longQuote + '\n\n' + code)), /context is \d+ visible chars of prose/);
  const sentence = ('alpha '.repeat(60)).trim();
  assert.match(String(paragraphError(sentence + '\n' + longQuote, 'details[0]')), /paragraph of \d+ visible characters/);
  assert.match(String(contextError('Lead in.\n\n' + sentence)), /paragraph of \d+ visible characters/);
});

test('prc_no_context still requires the quote and code or Today/Proposed', () => {
  const d = base({ id: 'engineer-prc-2446-5006343202', context: 'Bugbot flagged the date range lookup on the report page, and the fix is ready.' });
  assert.match(String(prcContextError(d)), /blockquote/);
});

test('--check on ab raise and ab build validates, writes nothing and records no strike or refused payload', () => {
  const db = fresh();
  const bad = JSON.stringify(base({ id: 'engineer-pr-9001-check', context: 'Too short.' }));
  for (let i = 0; i < 3; i++) {
    const r = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', '--check', bad]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /bad_context|no_context|context/);
  }
  const b = ab(db, 'Engineer', ['build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--check'], JSON.stringify({ title: 'Vendor sync retry choice', context: 'Too short.' }));
  assert.equal(b.code, 1, b.stderr);
  assert.equal(b.json.check, true);
  assert.deepEqual(strikes(db), [], 'no strike files from --check');
  const okBuild = ab(db, 'Engineer', ['build', 'decision', '--bot', 'Engineer', '--pr', '9001', '--check'], JSON.stringify({ feature_summary: 'The nightly vendor sync retries a failed page before it gives up.', title: 'Vendor sync retry choice', context: 'The nightly vendor sync stops after one failed page, so the morning report is missing rows.', question: 'How many times should the nightly vendor sync retry a failed page?', options: [{ label: 'Twice', happens: 'Two retries' }, { label: 'Five times', happens: 'Five retries' }] }));
  assert.equal(okBuild.code, 0, okBuild.stderr + okBuild.stdout);
  assert.equal(okBuild.json.check, true);
  // the real raise of the same bad payload is still the first (quiet) refusal, not an identical resubmit
  const real = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad]);
  assert.equal(real.code, 2, real.stderr);
  assert.notEqual(real.json.error.code, 'identical_resubmit');
});

test('failing lint twice, then a fixed card with the same id posts; the same unchanged bad payload is identical_resubmit', () => {
  const db = fresh();
  const id = 'engineer-prc-2446-5006343202';
  const bad1 = JSON.stringify(base({ id, context: 'Too short.' }));
  const bad2 = JSON.stringify(base({ id, context: 'Still too short here.' }));
  const r1 = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad1]);
  assert.equal(r1.code, 2, r1.stderr);
  const r2 = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad2]);
  assert.equal(r2.code, 2, r2.stderr);
  // an old .blocked marker from before the change must not lock the id either
  const dir = join(db, '..', 'lint-strikes');
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (!f.includes('.')) { writeFileSync(join(dir, f + '.blocked'), 'x\n'); }
  const again = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad2]);
  assert.equal(again.code, 4);
  assert.equal(again.json.error.code, 'identical_resubmit');
  const bad3 = JSON.stringify(base({ id, context: 'Tiny.' }));
  const r3 = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', bad3]);
  assert.equal(r3.code, 2, r3.stderr);
  assert.notEqual(r3.json.error.code, 'card_blocked');
  const good = ab(db, 'Engineer', ['raise', '--bot', 'Engineer', JSON.stringify(base({ id, context: 'Bugbot flagged the retry count.\n\n> Please add a test for the narrow screen case.\n\n' + code }))]);
  assert.equal(good.code, 0, good.stderr + good.stdout);
});
