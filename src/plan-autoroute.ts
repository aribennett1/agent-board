// Planner plan cards on a ticket whose intake Eric already approved (Eric, Dec 21 2026 4:31 PM ET: "If I already approved to plan and
// nothing chnaged, you can send to QA without asking me"; later that evening on the leftover cards: "Don't refuse it, just send it to QA").
// When Planner raises the generic plan approval card (planner-<ticket>-plan[-vN], options "OK, send to QA then Engineer" + a changes
// option) and the ticket's newest intake card carries Eric's approval, the board neither refuses it nor puts it on his board: it records
// the plan as approved under that intake answer, keeps the plan card's text in a handoff note on ticket:<ticket> (ab brief), wakes QA to
// review the plan, writes one activity line, and exits 0. Anything else (no approved intake, a card with its own decision options, a Slack
// card, --changed / --force-card) is raised normally.
import type { DatabaseSync } from 'node:sqlite';
import { grantAuthorization, authorizationsFor, type AuthRow } from './authorization.ts';
import { saveHandoff } from './item-brief.ts';
import { postNotice } from './notices.ts';
import { wakeBot, makeBotSend } from './bot-wake.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

type Json = Record<string, any>;

const PLAN_ID = /^planner-(rows-\d+)-plan(?:-v\d+)?$/i;
const INTAKE_ID = /^planner-(rows-\d+)-intake(?:-v\d+)?$/i;
const OK_LABEL = /^ok\b.*\bsend to qa\b/i;
const CHANGES_LABEL = /\b(changes?|redo|rework)\b/i;
/** Intake options that do not approve an approach: talk first, wait, hold, or "I'll type my approach" (a typed answer is judged on its words). */
const NON_APPROVAL_OPTION = /talk|discuss|wait|hold|later|first|type/i;
const APPROVES = /\b(use your picks?|your picks|approved?|agree[d]?|sounds good|looks good|go ahead|lgtm|yes|okay|make the plan)\b/i;
const NEGATED_APPROVAL = /\b(don'?t|do not|not|never|no)\s+(use your picks?|approve|agree)/i;

export const planTicket = (id: unknown): string | null => { const m = PLAN_ID.exec(String(id ?? '')); return m ? m[1].toUpperCase() : null; };

/** The generic plan approval card: Planner's planner-<ticket>-plan card whose only choices are "OK, send to QA ..." and a changes option. */
export function isGenericPlanCard(d: Json): boolean {
  if (!planTicket(d?.id) || d.raised_by !== 'Planner' || d.slack || d.kind === 'slack_draft' || d.section === 'assistant') return false;
  if (d.multiSelect === true || d.post_text || (Array.isArray(d.post_comments) && d.post_comments.length)) return false;
  const opts: Json[] = Array.isArray(d.options) ? d.options : [];
  if (opts.length !== 2 || opts.some((o) => o?.hands_to || o?.post_text)) return false;
  const labels = opts.map((o) => String(o?.label ?? '').trim());
  const ok = labels.filter((l) => OK_LABEL.test(l));
  const changes = labels.filter((l) => !OK_LABEL.test(l) && CHANGES_LABEL.test(l));
  return ok.length === 1 && changes.length === 1;
}

/** Eric's answer on an intake card approves the approach: he picked one of Planner's approach options, or typed words that approve it. */
export function intakeApproved(card: Json): boolean {
  const a = card?.answer;
  if (!a || a.action === 'decline' || a.action === 'revise') return false;
  if (a.answer !== 'custom') {
    const ids = [a.answer].flat().map(String);
    if (ids.length !== 1) return false;
    const o = (Array.isArray(card.options) ? card.options : []).find((x: Json) => String(x?.id) === ids[0]);
    return !!o && !NON_APPROVAL_OPTION.test(String(o.id) + ' ' + String(o.label ?? ''));
  }
  const text = String(a.custom_text ?? a.answer_label ?? '').trim();
  return !!text && APPROVES.test(text) && !NEGATED_APPROVAL.test(text);
}

const boardDoc = (db: DatabaseSync): Json => {
  const row = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  try { return row ? JSON.parse(row.json) : {}; } catch { return {}; }
};

/** The ticket's newest intake card (on the board, else cleared and kept in ui_tombstones), or null. */
export function newestIntake(db: DatabaseSync, ticket: string): Json | null {
  const prefix = 'planner-' + ticket.toLowerCase() + '-intake';
  const mine = (c: Json) => INTAKE_ID.test(String(c?.id)) && String(c.id).toLowerCase().startsWith(prefix);
  const live: Json[] = (boardDoc(db).decisions ?? []).filter(mine);
  const cleared: Json[] = [];
  for (const r of db.prepare('SELECT json FROM ui_tombstones WHERE card_id LIKE ?').all(prefix + '%') as { json: string }[]) {
    try { const c = JSON.parse(r.json)?.card; if (c && mine(c) && !live.some((l) => l.id === c.id)) cleared.push(c); } catch { /* skip */ }
  }
  return [...live, ...cleared].sort((x, y) => String(y.created_at ?? '').localeCompare(String(x.created_at ?? '')))[0] ?? null;
}

export type RouteCheck = { route: false; why: string } | { route: true; ticket: string; intake: Json };

/**
 * Whether a Planner plan card goes straight to QA instead of Eric: only a generic plan card for a ticket whose newest intake card (live or
 * cleared) Eric answered with an approval, and only when the caller did not say the plan changed (o.changed: --changed / --force-card).
 * Returns {route: true, ticket, intake} or {route: false, why}. Reads the board database; writes nothing.
 *
 * @no-example reads the board document and ui_tombstones
 */
export function planAutoRouteCheck(db: DatabaseSync, d: Json, o: { changed?: boolean } = {}): RouteCheck {
  if (o.changed) return { route: false, why: '--changed / --force-card' };
  if (!isGenericPlanCard(d)) return { route: false, why: 'not a generic Planner plan card' };
  const ticket = planTicket(d.id)!;
  const intake = newestIntake(db, ticket);
  if (!intake) return { route: false, why: 'no intake card for ' + ticket };
  if (!intake.answer) return { route: false, why: intake.id + ' is not answered' };
  if (!intakeApproved(intake)) return { route: false, why: intake.id + ' was not approved' };
  return { route: true, ticket, intake };
}

const plain = (s: unknown) => String(s ?? '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
const answerWords = (a: Json) => plain(a?.custom_text ?? a?.answer_label ?? a?.answer ?? '');

function planNote(d: Json, ticket: string, intake: Json): string {
  const lines = [
    `Plan review for ${ticket}: Planner's plan card ${d.id} was not shown to Eric. He approved the approach on ${intake.id} ("${answerWords(intake.answer)}"), and nothing changed, so the plan goes straight to QA (Eric, Dec 21 2026).`,
    `Plan file: /workspace/plans/${ticket}/plan.md`,
    `Title: ${plain(d.title)}`,
    `Summary: ${plain(d.context)}`,
  ];
  for (const s of Array.isArray(d.details) ? d.details : []) {
    lines.push(`${plain(s?.label ?? 'Details')}:`);
    for (const it of Array.isArray(s?.items) ? s.items : []) lines.push(`- ${plain(it)}`);
  }
  if (d.recommendation?.reason) lines.push(`Planner recommends: ${plain(d.recommendation.reason)}`);
  if (d.video) lines.push(`Video: ${d.video}`);
  const note = lines.join('\n');
  return note.length <= 1500 ? note : note.slice(0, 1499) + '…';
}

export type RouteResult = { ticket: string; intake: string; auth_id: string; handoff_id: number; qa_wake: 'delivered' | 'failed' };

/**
 * Records approval, stores the plan note, wakes QA, logs one activity line. The card itself is never written to the board.
 * @no-example grants an authorization, writes a handoff note and wakes QA over its webhook
 */
export async function autoRoutePlanToQa(db: DatabaseSync, d: Json, c: Extract<RouteCheck, { route: true }>, o: { envFile?: string } = {}): Promise<RouteResult> {
  const at = new Date().toISOString();
  const a = c.intake.answer ?? {};
  const existing = authorizationsFor(db, { ticket: c.ticket }).find((r) => r.source_id === c.intake.id);
  const auth: AuthRow = existing ?? grantAuthorization(db, {
    sourceKind: 'plan', sourceId: String(c.intake.id), quote: answerWords(a), grantedAt: a.answered_at ?? at,
    scope: [c.intake.title, c.intake.question, `Eric chose: ${answerWords(a)}`, `Plan ${d.id} sent straight to QA under his intake approval`].filter(Boolean).join(' — '),
    ticket: c.ticket, workItem: `decision:${c.intake.id}`, createdBy: 'answer',
  });
  const note = saveHandoff(db, { item: `decision:${c.intake.id}`, bot: "Planner", note: planNote(d, c.ticket, c.intake), head_sha: null, at });
  const text = `${c.ticket}: review Planner's plan at /workspace/plans/${c.ticket}/plan.md. Eric approved the approach on ${c.intake.id} and nothing changed, so the plan went straight to QA without a second approval card. The plan card's text is in the handoff note on ${c.intake.id} (ab brief ${c.intake.id} --bot QA). After QA passes it, it goes to Engineer.`;
  const ok = await wakeBot({
    db, kind: 'act', bot: 'qa', task: 'plan-autoroute', at, refs: [`decision:${c.intake.id}`],
    items: [{ key: `decision:${c.intake.id}`, kind: 'plan_review', ref: `${c.ticket} plan review`, label: `${c.ticket} plan review`, link: `https://linear.app/rows/issue/${c.ticket}` }],
    payload: { event: 'plan.review', to_bot: 'QA', ticket: c.ticket, plan_card: d.id, intake_card: c.intake.id, plan_file: `/workspace/plans/${c.ticket}/plan.md`, text },
    send: makeBotSend(db, { envFile: o.envFile ?? join(ROOT, '.env') }),
    okLine: `plan-autoroute: woke QA to review the ${c.ticket} plan`, failLine: `plan-autoroute: QA's webhook did not accept the wake for ${c.ticket}`,
  });
  postNotice(db, { bot: 'Planner', text: `${c.ticket}: plan sent straight to QA. Eric approved the approach on ${c.intake.id}, so ${d.id} was not raised as a card.` + (ok ? '' : " QA's wake was not delivered."), itemKey: `ticket:${c.ticket}`, at, kind: 'bot.statement' });
  return { ticket: c.ticket, intake: String(c.intake.id), auth_id: auth.id, handoff_id: note.id, qa_wake: ok ? 'delivered' : 'failed' };
}
