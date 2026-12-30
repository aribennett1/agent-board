// QA's pass on a Planner plan wakes Engineer (Eric via Planner, Dec 29 2026 7:44 PM ET; ab idea #89). Until now nothing on the board routed
// a plan pass: QA woke Engineer by hand when it remembered (ROWS-6704, through ops/wake-bot.mjs) and not when it forgot (ROWS-6972 sat ~4.5 h
// after QA's 3:19 PM ET pass). Both plans reached QA outside plan-autoroute because Eric typed his answer, so the route keys off the pass
// itself: a QA `ab reply` that says the plan review passed, on any planner-rows-<n>-* card, for a ticket with an active plan authorization.
// That authorization is the existing approval record: src/authorization.ts authorizeFromAnswer grants it when Eric answers a Planner card,
// option id or typed words alike (a hold, a decline, or a note on a plan card's OK option grants none), so a plan he never approved stays put.
import type { DatabaseSync } from 'node:sqlite';
import { authorizationsFor } from './authorization.ts';
import { wakeBot, makeBotSend } from './bot-wake.ts';
import { postNotice } from './notices.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
type Json = Record<string, any>;

/** The task name on Engineer's wake; one live wake_outbox row per plan card (sent, held to coalesce, or retrying) is the dedupe. */
export const PLAN_QA_PASS_TASK = 'plan-qa-pass';
const PLANNER_CARD = /^decision:planner-(rows-\d+)-[\w-]+$/i;
const PASSED = /\bpass(?:ed|es)?\b/i;
const NEGATED = /\b(?:fail\w*|not|never|did ?n['’]?t|didnt|can['’]?t|cannot|won['’]?t)\b/i;

/**
 * The verdict sentence of a QA reply (its first line, cut at the first ". ") says the review passed, with no negation in it:
 * "QA plan review of ROWS-6972: passed." passes; "Plan review did not pass: ..." and "failed" do not. Later sentences are not read, so
 * "No issues sent back to Planner" or "no blocking findings" further down never count against a pass.
 *
 * @example
 * ```ts
 * import { saysPassed } from './plan-qa-pass.ts'
 * assert.equal(saysPassed('QA plan review of ROWS-6972: passed. The plan matches.'), true)
 * assert.equal(saysPassed('QA plan review of ROWS-1: did not pass. Two gaps.'), false)
 * assert.equal(saysPassed('QA plan review of ROWS-1: failed, the plan has passed tests missing.'), false)
 * assert.equal(saysPassed('Looking at the plan now.\nIt passed.'), false)
 * ```
 */
export function saysPassed(text: unknown): boolean {
  const first = String(text ?? '').trim().split(/\r?\n|\\n/)[0].split(/\.\s/)[0];
  return PASSED.test(first) && !NEGATED.test(first);
}

/**
 * The ticket a planner-rows-<n>-* card key is about (ROWS-<n>), or null for any other key.
 *
 * @example
 * ```ts
 * import { plannerCardTicket } from './plan-qa-pass.ts'
 * assert.equal(plannerCardTicket('decision:planner-rows-6972-intake'), 'ROWS-6972')
 * assert.equal(plannerCardTicket('decision:planner-rows-6704-repro'), 'ROWS-6704')
 * assert.equal(plannerCardTicket('decision:qa-rows-6704-plan'), null)
 * assert.equal(plannerCardTicket('ticket:ROWS-6704'), null)
 * ```
 */
export const plannerCardTicket = (key: unknown): string | null => { const m = PLANNER_CARD.exec(String(key ?? '')); return m ? m[1].toUpperCase() : null; };

export type QaPassCheck = { route: false; why: string } | { route: true; ticket: string; card: string; auth_id: string; quote: string };

/**
 * Whether a reply is QA passing a Planner plan that Eric approved, and Engineer was not yet woken for it. Needs: bot QA, a
 * decision:planner-rows-<n>-* key, status done (or none), a passing verdict (saysPassed), an active plan authorization on the ticket, and no
 * plan-qa-pass wake for that card already in wake_outbox (a paused or expired one does not count, so a later pass retries it). Reads the
 * board database; writes nothing.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { qaPassCheck } from './plan-qa-pass.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec("CREATE TABLE authorizations (id TEXT, source_kind TEXT, source_id TEXT, quote TEXT, pr INTEGER, repo TEXT, ticket TEXT, branch TEXT, work_item TEXT, status TEXT, granted_at TEXT)")
 * db.exec("CREATE TABLE wake_outbox (task TEXT, bot TEXT, state TEXT, refs TEXT)")
 * const r = { bot: 'QA', key: 'decision:planner-rows-6972-intake', status: 'done', text: 'QA plan review of ROWS-6972: passed.' }
 * assert.deepEqual(qaPassCheck(db, r), { route: false, why: 'Eric has not approved a plan for ROWS-6972 (no active plan authorization)' })
 * db.exec("INSERT INTO authorizations VALUES ('auth-1', 'plan', 'planner-rows-6972-intake', '1) Choice A', NULL, NULL, 'ROWS-6972', NULL, NULL, 'active', '2026-12-29')")
 * assert.equal(qaPassCheck(db, r).route, true)
 * db.exec(`INSERT INTO wake_outbox VALUES ('plan-qa-pass', 'engineer', 'held', '["ticket:ROWS-6972","decision:planner-rows-6972-intake"]')`)
 * assert.equal(qaPassCheck(db, r).route, false)
 * assert.equal(qaPassCheck(db, { ...r, bot: 'Planner' }).route, false)
 * ```
 */
export function qaPassCheck(db: DatabaseSync, r: { bot: unknown; key: unknown; status?: unknown; text?: unknown }): QaPassCheck {
  if (r.bot !== 'QA') return { route: false, why: 'not a QA reply' };
  const ticket = plannerCardTicket(r.key);
  if (!ticket) return { route: false, why: 'not a Planner card' };
  if (r.status != null && String(r.status).toLowerCase() !== 'done') return { route: false, why: 'status is not done' };
  if (!saysPassed(r.text)) return { route: false, why: 'the reply does not say the plan review passed' };
  const card = String(r.key).slice('decision:'.length);
  const auth = authorizationsFor(db, { ticket }).find((a) => a.source_kind === 'plan');
  if (!auth) return { route: false, why: `Eric has not approved a plan for ${ticket} (no active plan authorization)` };
  const done = db.prepare("SELECT 1 FROM wake_outbox WHERE task = ? AND lower(bot) = 'engineer' AND state NOT IN ('paused', 'expired') AND refs LIKE ? LIMIT 1").get(PLAN_QA_PASS_TASK, `%"decision:${card}"%`);
  if (done) return { route: false, why: `Engineer was already woken for QA's pass on ${card}` };
  return { route: true, ticket, card, auth_id: auth.id, quote: auth.quote };
}

/**
 * Wakes Engineer (act) on ticket:<ticket> to build the approved plan, through the normal wake path (wake target ask:Engineer:ticket:<ticket>,
 * dedupe, burst coalescing), and posts one activity line. Returns whether the wake was accepted or held for coalescing.
 * @no-example wakes Engineer over its webhook and writes the notice feed
 */
export async function routeQaPassToEngineer(db: DatabaseSync, c: Extract<QaPassCheck, { route: true }>, o: { envFile?: string; at?: string } = {}): Promise<boolean> {
  const at = o.at ?? new Date().toISOString();
  const plan = `/workspace/plans/${c.ticket}/plan.md`;
  const text = `${c.ticket}: QA passed Planner's plan on ${c.card}. Eric approved it ("${c.quote.replace(/\s+/g, ' ').slice(0, 200)}", ${c.auth_id}). Build it from dev following ${plan}; QA's pass is the last reply on ${c.card} (ab brief ${c.card} --bot Engineer).`;
  const ok = await wakeBot({
    db, kind: 'act', bot: 'engineer', task: PLAN_QA_PASS_TASK, at, refs: [`ticket:${c.ticket}`, `decision:${c.card}`],
    items: [{ key: `ticket:${c.ticket}`, kind: 'ticket', ref: `${c.ticket} plan`, label: `${c.ticket} approved plan passed QA`, link: `https://linear.app/rows/issue/${c.ticket}`, state: `qa-pass:${c.card}` }],
    payload: { event: 'plan.passed', to_bot: 'Engineer', ticket: c.ticket, plan_card: c.card, plan_file: plan, auth_id: c.auth_id, text },
    send: makeBotSend(db, { envFile: o.envFile ?? join(ROOT, '.env') }),
    okLine: `plan-qa-pass: woke Engineer to build the ${c.ticket} plan`, failLine: `plan-qa-pass: Engineer's webhook did not accept the wake for ${c.ticket}`,
  });
  postNotice(db, { bot: 'QA', text: `${c.ticket}: plan passed QA, sent to Engineer to build.` + (ok ? '' : " Engineer's wake was not delivered."), itemKey: `ticket:${c.ticket}`, at, kind: 'bot.statement' });
  return ok;
}
