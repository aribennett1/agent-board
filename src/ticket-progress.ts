import type { TicketEvent } from './ticket-events.ts';

// The ticket's progress strip, built only from its ledger events (src/ticket-events.ts), never guessed. Pure: events and the glance row in, steps out.
// Each step collects `marks` (the events that show it started or moved, oldest first). A step is
//   done      it finished, and `at` is its first mark;
//   current   it started and has not finished, `elapsed_ms` is how long since its first mark;
//   pending   not reached yet;
//   unknown   a later step shows it was passed or implied, but there is no recorded event for it (or none that says it finished). Never filled in.

export type StepState = 'done' | 'current' | 'pending' | 'unknown';
export type Step = { key: string; label: string; state: StepState; at: string | null; elapsed_ms: number | null; marks: { label: string; at: string }[] };
export type Progress = { steps: Step[]; current: string | null };
type Row = { blockers?: string[]; stalled?: boolean; nudge?: { kind: string } | null };

export const WAKE_UNANSWERED_MS = 10 * 60_000;
export const QUIET_MS = 30 * 60_000;

const text = (e: TicketEvent) => String(e.detail.text ?? e.detail.title ?? '');
const SEND_TO_QA = (e: TicketEvent) => e.kind === 'eric.answered' && /approve/i.test(String(e.detail.card ?? '')) && /\bqa\b/i.test(text(e)) && !/\b(don'?t|do not|not)\b/i.test(text(e));
const QA_VERDICT = /\bqa\b[^.\n]*\b(approv|pass|signed off|clear)|\bapprov[^.\n]*\bqa\b/i;
/** What a bot did on the board (not a wake, a delivery receipt or something Eric did). */
const BOT_ACTION = new Set(['wake.acked', 'bot.reply', 'bot.notify', 'bot.acted', 'card.raised', 'plan.written', 'ticket.written', 'slack.drafted', 'slack.posted', 'detail.updated', 'card.cleared', 'card.superseded']);
const BOTS = new Set(['Planner', 'QA', 'Engineer', 'Grok Bot', 'dr eggbot']);

export function ticketProgress(events: TicketEvent[], row: Row = {}, now: Date = new Date()): Progress {
  const first = (p: (e: TicketEvent) => boolean) => events.find(p);
  const last = (p: (e: TicketEvent) => boolean) => [...events].reverse().find(p);
  const woke = (bot: string) => first((e) => e.kind === 'wake.sent' && e.bot === bot && e.detail.ok !== false);
  const botEvent = (bot: string) => first((e) => e.bot === bot && e.kind !== 'wake.sent' && e.kind !== 'nudge.requested' && e.kind !== 'answer.delivered');
  const answered = first((e) => e.kind === 'eric.answered');
  const sendQa = first(SEND_TO_QA);
  const qaStart = [sendQa, woke('QA'), first((e) => e.bot === 'QA')].filter((e): e is TicketEvent => !!e).sort((a, b) => a.at.localeCompare(b.at))[0];
  const verdict = first((e) => (e.bot === 'Planner' || e.bot === 'QA') && ['bot.notify', 'bot.reply', 'card.raised'].includes(e.kind) && QA_VERDICT.test(text(e)) && (!qaStart || e.at >= qaStart.at));
  const checks = last((e) => e.kind === 'checks.failed' || e.kind === 'checks.passed');
  const opened = first((e) => e.kind === 'pr.opened');
  const merged = first((e) => e.kind === 'pr.merged');
  const engineerBuilt = first((e) => (e.bot === 'Engineer' && e.kind === 'card.raised') || e.kind === 'pr.commit');
  const marks = (...m: [string, TicketEvent | undefined][]) => m.filter((x): x is [string, TicketEvent] => !!x[1]).map(([label, e]) => ({ label, at: e.at })).sort((a, b) => a.at.localeCompare(b.at));

  // done(later): whether the step finished, given whether a later step is already evidenced.
  const defs: { key: string; label: string; marks: { label: string; at: string }[]; done: (later: boolean) => boolean }[] = [
    { key: 'received', label: 'Planner received', done: () => true,
      marks: marks(['Sent to Planner', woke('Planner')], ['Planner active', first((e) => e.bot === 'Planner' || e.kind === 'plan.written' || e.kind === 'ticket.written')]) },
    { key: 'drafted', label: 'Plan drafted', done: () => true,
      marks: marks(['Plan written', first((e) => e.kind === 'plan.written')], ['Question raised', first((e) => e.kind === 'card.raised' && e.bot === 'Planner')]).slice(0, 1) },
    { key: 'decisions', label: "Eric's decisions", done: (later) => !!answered && (later || !row.blockers?.includes('Waiting on you')),
      marks: marks(['Question raised', first((e) => e.kind === 'card.raised' && e.bot === 'Planner')], ['Eric answered', answered], ['Answer delivered', first((e) => e.kind === 'answer.delivered')],
        ['Bot replied', first((e) => e.kind === 'bot.reply' && (!answered || e.at >= answered.at))]) },
    { key: 'qa', label: 'QA plan review', done: () => !!verdict,
      marks: marks(['Sent to QA', sendQa], ['QA woken', woke('QA')], ['QA received', first((e) => e.kind === 'wake.acked' && e.bot === 'QA') ?? first((e) => e.bot === 'QA' && e.kind !== 'wake.sent' && e.kind !== 'nudge.requested')],
        [verdict?.bot === 'QA' ? 'QA verdict' : 'QA verdict (reported by Planner)', verdict]) },
    { key: 'engineer', label: 'Engineer building', done: () => !!opened || !!merged,
      marks: marks(['Engineer woken', woke('Engineer')], ['Engineer received', first((e) => e.kind === 'wake.acked' && e.bot === 'Engineer') ?? botEvent('Engineer')], ['First card or commit', engineerBuilt]) },
    { key: 'pr', label: 'PR open', done: () => true, marks: marks(['PR opened', opened]) },
    { key: 'checks', label: 'Checks', done: () => checks?.kind === 'checks.passed', marks: marks([checks?.kind === 'checks.failed' ? 'Checks failed' : 'Checks passed', checks]) },
    { key: 'merged', label: 'Merged', done: () => !!merged, marks: marks(['PR merged', merged]) },
  ];
  const lastStarted = defs.reduce((n, d, i) => (d.marks.length ? i : n), -1);
  const steps: Step[] = defs.map((d, i) => {
    const at = d.marks[0]?.at ?? null;
    const state: StepState = i > lastStarted ? 'pending' : !d.marks.length ? 'unknown' : d.done(i < lastStarted) ? 'done' : i === lastStarted ? 'current' : 'unknown';
    return { key: d.key, label: d.label, state, at, elapsed_ms: state === 'current' && at ? Math.max(0, now.getTime() - Date.parse(at)) : null, marks: d.marks };
  });
  return { steps, current: steps.find((s) => s.state === 'current')?.key ?? null };
}

/** The Nudge button turns solid when the current step has run too long: a wake that no bot answered for 10 minutes, a bot-held ticket quiet for 30, or stalled. */
export function nudgeEmphasized(events: TicketEvent[], row: Row, now: Date): boolean {
  if (row.stalled) return true;
  const ago = (iso: string) => now.getTime() - Date.parse(iso);
  const lastWake = (bot: string) => [...events].reverse().find((e) => e.kind === 'wake.sent' && e.bot === bot && e.detail.ok !== false);
  for (const bot of BOTS) {
    const w = lastWake(bot);
    if (w && ago(w.at) > WAKE_UNANSWERED_MS && !events.some((e) => e.bot === bot && e.at > w.at && BOT_ACTION.has(e.kind))) return true;
  }
  const newest = events.at(-1);
  return !!row.nudge && row.nudge.kind === 'nudge' && !!newest && ago(newest.at) > QUIET_MS;
}
