import type { DatabaseSync } from 'node:sqlite';
import { BOARD_BOTS, raisedByOf, type BoardBot } from '../ui/src/raisedBy.ts';
import { waitPhrase } from '../ui/src/waitPhrase.ts';
import { isHomeQuestion } from './card-lifecycle.ts';
import { onEricsTurn } from './board-view.ts';
import { lastTaskNudges } from './board-nudge.ts';
import { lastNudges } from './planner-glance.ts';
import { latestStatus, ms, signedOff, threadEntries, type Entry, type Json } from './bot-status.ts';
import { etTime } from './bot-wake.ts';
import { maxRetries, retryMsOf, targetHandled } from './rewake.ts';
import type { WakeTargetRow } from './rewake.ts';
import { lastAbCallAt, runStateOf } from './bot-activity.ts';
import type { LiveWork } from '../ui/src/liveWork.ts';
import type { PhpCheckChip } from '../ui/src/phpCheck.ts';
import { watcherDown, watcherText, WATCHER_ROW_ID } from './watcher-down.ts';

// The pinned bot task table on Home: one row per task, worked out on each read from rows that already exist; nothing is stored.
// Sources: (1) open cards on Eric's turn, (2) My PRs (my_status), (3) open wake_targets and a bot's latest `working` reply,
// (4) a thread that just said done / passed:*, (5) Planner tab stages. One row per task (same link or same ref): the stronger
// state wins, stuck > you > ci > reviewer > working > done. "Where it's up to" is a reply's `--progress` line; on a PR row it falls back
// to Engineer's `ab pr-status` note, but only while the note is current: once the PR head moved past it or a newer `ab say` exists, the
// note is dropped and the newest say about the PR is shown instead (src/my-pr-inputs.ts noteExpiry / newestSay).

export type TaskState = 'you' | 'working' | 'ci' | 'reviewer' | 'stuck' | 'done';
export type TaskRow = {
  id: string; state: TaskState; bot: BoardBot; ref: string | null; title: string; link: string | null; draft?: boolean;
  progress: string | null; next: { who: string; label: string } | null; at: string | null;
  /** The newest Nudge sent about this row (In flight Nudge box, or the Planner tab's for a ticket row), set by taskTableOf. */
  nudged_at?: string | null;
  /** What the bot is doing on this PR right now (src/live-work.ts), copied from the My PRs row it belongs to. */
  live_work?: LiveWork;
  /** The php-check job running or queued for this row (src/php-check-queue.ts), added by boardFeed. */
  php_check?: PhpCheckChip;
  /** The PR-watcher-down row only: events waiting for the next Engineer wake. */
  unsent?: number | null;
};
export type TaskTableInput = {
  now: Date;
  decisions: Json[]; details: Json;
  /** Asks and SHA stamps/heads: same your-turn inputs Home and the QA list use (onEricsTurn, src/board-view.ts). */
  asks?: Json[];
  stamps?: Record<string, string>;
  heads?: Record<string, string>;
  mine: Json[]; planner: Json[];
  /** Open wake_targets plus recent gave-up ones. */
  targets: Json[];
  /** Unfinished wake_outbox rows. */
  outbox: Json[];
  entries: Entry[];
  /** Each bot's latest ab call (telemetry bot_turns); a bot left out (or undefined) means unknown. */
  lastCalls?: Partial<Record<BoardBot, string | null>>;
};

export const DONE_VISIBLE_MS = 60 * 60_000;
export const STUCK_GAVE_UP_MS = 24 * 3_600_000;

/** Next / blocked on text while automatic must-act re-wakes are still left. */
export function autoNudgeLabel(retries: number, nextAt: Date, now: Date): string {
  const when = nextAt.getTime() <= now.getTime() ? 'next due now' : `next at ${etTime(nextAt).replace(/ ET$/, '')}`;
  return `auto-nudged ${retries}×, ${when}`;
}
/** In flight's line for a wake with no reply yet, from the bot's ab calls since the wake (src/bot-activity.ts). */
export function waitLine(last: string | null | undefined, wokenAt: string, now: Date): string {
  const s = runStateOf(last, wokenAt, now);
  if (s === 'not-started') return 'Run not started since the wake';
  if (s === 'busy') return `Busy, last ab call ${etTime(new Date(last!))}`;
  if (s === 'quiet') return 'Ran, but no reply on this yet';
  return 'No reply since the wake';
}
const WORKING_REPLY_MS = 24 * 3_600_000;
const STRENGTH: TaskState[] = ['stuck', 'you', 'ci', 'reviewer', 'working', 'done'];
const ORDER: TaskState[] = ['stuck', 'you', 'working', 'ci', 'reviewer', 'done'];
type Internal = TaskRow & { keys: string[] };

const botOf = (v: unknown): BoardBot | undefined => BOARD_BOTS.find((b) => b.toLowerCase() === String(v ?? '').trim().toLowerCase());
const newest = (...at: (string | null | undefined)[]): string | null => at.filter((a): a is string => ms(a) > 0).sort((a, b) => ms(b) - ms(a))[0] ?? null;
const clip = (t: string, n = 90) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
const ticketRef = (s: unknown) => /^(?:ticket:)?([A-Za-z]+-\d+)$/.exec(String(s ?? '').trim())?.[1]?.toUpperCase() ?? null;
const prRef = (link: unknown) => { const n = /\/pull\/(\d+)/.exec(String(link ?? ''))?.[1]; return n ? `#${n}` : null; };
const keysOf = (link: string | null, ref: string | null, ...more: string[]) => [...(link ? [`link:${link}`] : []), ...(ref ? [`ref:${ref}`] : []), ...more];

/** Cards In flight counts as waiting on Eric: the same rule Home and the QA list use. */
export function yourTurnCards(i: Pick<TaskTableInput, 'decisions' | 'asks' | 'stamps' | 'heads'>): Json[] {
  const b = { asks: i.asks ?? [], stamps: i.stamps, heads: i.heads };
  return (i.decisions ?? []).filter((d) => onEricsTurn(d, b))
    .filter((d) => isHomeQuestion(d) && d.section !== 'assistant');
}

/** A You row never carries an auto-nudge line. That line belongs on a wake follow-through row. */
export function youNext(next: TaskRow['next'] | undefined): TaskRow['next'] {
  if (next?.label?.startsWith('auto-nudged')) return { who: next.who || 'You', label: '' };
  return next ?? { who: 'You', label: '' };
}

/** A note counts as where the PR is up to only while nothing has overtaken it. */
const current = (n: Json | undefined): n is Json => !!n?.text && !n.expired;
/** The In flight line of a My PRs row: its current note, else the newest say about the PR, else a ready PR's own words. */
function prProgress(s: Json, state: TaskState): string | null {
  if (current(s.note)) return clip(String(s.note.text));
  if (s.say?.text) return clip(String(s.say.text));
  return state === 'done' ? 'Ready to merge' : null;
}

export function taskTable(i: TaskTableInput): TaskRow[] {
  const liveOf = (r: { ref: string | null; link: string | null }): LiveWork | undefined =>
    i.mine.find((p) => p?.live_work && ((r.link && p.link === r.link) || (r.ref && r.ref === `#${p.number}`)))?.live_work;
  const now = i.now.getTime();
  const yourTurn = yourTurnCards(i);
  // The newest `--progress` line per thread key.
  const progressOf = new Map<string, { text: string; at: string }>();
  for (const [key, d] of Object.entries<Json>(i.details ?? {})) {
    for (const t of Array.isArray(d?.thread) ? d.thread : []) {
      if (t?.from !== 'bot' || typeof t.progress !== 'string' || !t.progress.trim() || typeof t.at !== 'string') continue;
      if (ms(t.at) >= ms(progressOf.get(key)?.at)) progressOf.set(key, { text: t.progress.trim(), at: t.at });
    }
  }
  const progress = (...keys: string[]) => keys.map((k) => progressOf.get(k)).filter((p): p is { text: string; at: string } => !!p).sort((a, b) => ms(b.at) - ms(a.at))[0];
  const rows: Internal[] = [];
  const add = (r: Omit<Internal, 'progress' | 'at'> & { progress?: string | null; at?: (string | null | undefined)[] }, p?: { text: string; at: string }) =>
    rows.push({ ...r, progress: p?.text ?? r.progress ?? null, at: newest(p?.at, ...(r.at ?? [])) });

  // 1. Waiting on you: one row per bot. Same cards Home / the QA list would show as his turn.
  const groups = new Map<string, { bot: BoardBot; group: string; cards: Json[] }>();
  for (const d of yourTurn) {
    const bot = raisedByOf(d, i.details);
    if (!bot) continue;
    const group = String(d.group || `decision:${d.id}`);
    const g = groups.get(`${bot}|${group}`) ?? { bot, group, cards: [] };
    g.cards.push(d);
    groups.set(`${bot}|${group}`, g);
  }
  const refOf = (group: string) => ticketRef(group) ?? (/^pr:[^/]+\/(\d+)$/.exec(group)?.[1] ? `#${/(\d+)$/.exec(group)![1]}` : null);
  const cardAt = (c: Json) => c.updated_at ?? c.created_at;
  const youByBot = new Map<BoardBot, { group: string; cards: Json[] }[]>();
  for (const g of groups.values()) youByBot.set(g.bot, [...(youByBot.get(g.bot) ?? []), g]);
  for (const [bot, gs] of youByBot) {
    if (gs.length === 1 && gs[0].cards.length === 1) {
      const g = gs[0];
      const card = g.cards[0];
      const ref = refOf(g.group);
      const link = `#decision/${card.id}`;
      const p = progress(`decision:${card.id}`);
      add({
        id: `you:${bot}`, state: 'you', bot, ref, title: String(card.title ?? card.question ?? card.id), link,
        progress: p?.text ?? null, next: { who: 'You', label: '' },
        keys: keysOf(link, ref, `link:#decision/${card.id}`), at: [p?.at, cardAt(card)],
      });
      continue;
    }
    const cards = gs.flatMap((g) => g.cards).sort((a, b) => ms(b.created_at) - ms(a.created_at));
    const latest = cards[0];
    const p = progress(`decision:${latest.id}`);
    const titles = cards.slice(0, 2).map((c) => String(c.title ?? c.question ?? c.id)).join(' · ');
    const more = cards.length > 2 ? ` +${cards.length - 2} more` : '';
    const link = `#decision/${latest.id}`;
    add({
      id: `you:${bot}`, state: 'you', bot, ref: null, title: `${cards.length} cards waiting on you`, link,
      progress: p?.text ?? `${clip(titles)}${more}`, next: { who: 'You', label: '' },
      keys: [...new Set([...cards.map((c) => `link:#decision/${c.id}`), ...gs.flatMap((g) => keysOf(null, refOf(g.group)))])], at: [p?.at, cardAt(latest)],
    });
  }

  // 2. My PRs.
  const mineLinks = new Set<string>();
  for (const pr of i.mine) {
    const s = pr?.my_status;
    if (!s || typeof pr.link !== 'string') continue;
    mineLinks.add(pr.link);
    const first = (s.blockers ?? []).find((b: Json) => !b.contradicted && !b.held);
    const state: TaskState | null = first
      ? ({ eric: 'you', ci: 'ci', reviewers: 'reviewer', base: 'reviewer', product: 'reviewer', engineer: 'working', qa: 'working' } as Record<string, TaskState>)[first.who] ?? null
      : s.stage === 'ready' || s.stage === 'approved' ? 'done' : null;
    if (!state) continue;
    const ref = `#${pr.number}`;
    const p = progress(`mypr:${pr.repo}/${pr.number}`);
    add({
      id: `pr:${pr.repo_full ?? pr.repo}/${pr.number}`, state, bot: botOf(s.note?.bot) ?? 'Engineer', ref, title: String(pr.title ?? ref), link: pr.link,
      ...(pr.state === 'draft' ? { draft: true } : {}),
      progress: prProgress(s, state),
      next: first ? { who: waitPhrase(first, pr.other_requested ?? []), label: String(first.label ?? '') } : { who: 'Ready', label: '' },
      keys: keysOf(pr.link, null), at: [current(s.note) ? s.note.set_at : s.say?.at ?? s.note?.set_at ?? pr.updated_at],
    }, p);
  }

  // 3. Working (and stuck): open wake targets, a bot's latest `working` reply, a failed wake.
  const byBot = (bot: BoardBot) => i.entries.filter((e) => e.bot === bot);
  const openKeys = new Set<string>();
  for (const t of i.targets) {
    const bot = botOf(t.bot);
    if (!bot) continue;
    const open = t.state !== 'gave-up';
    if (signedOff(t, latestStatus(byBot(bot)))) continue;
    const retries = Number(t.retries ?? 0);
    // Red "You — Nudge or check" only once its wait is over and no automatic re-wake is left (none by default, src/rewake.ts maxRetries()).
    const stuck = open ? retries >= maxRetries() && now >= ms(t.woken_at) + retryMsOf(t.wake_kind) : now - ms(t.woken_at) <= STUCK_GAVE_UP_MS;
    const auto = open && retries < maxRetries();
    if (!stuck && !open) continue;
    if (open) openKeys.add(`${bot}|${t.item_key}`);
    const ref = ticketRef(t.item_key) ?? (t.kind === 'pr' ? prRef(t.link) : null);
    const link = typeof t.link === 'string' ? t.link : null;
    const wakeId = `wake:${t.key ?? `${bot}:${t.item_key}`}`;
    const nextAt = auto ? new Date(ms(t.woken_at) + retryMsOf(t.wake_kind)) : null;
    add({
      id: wakeId, state: stuck ? 'stuck' : 'working', bot, ref, title: String(t.label), link,
      progress: stuck || auto ? waitLine(i.lastCalls?.[bot], String(t.woken_at), i.now) : null,
      next: stuck ? { who: 'You', label: 'Nudge or check' } : auto && nextAt ? { who: '', label: autoNudgeLabel(retries, nextAt, i.now) } : null,
      // A unique wake key keeps this follow-through row visible next to the PR or ticket row, so the auto-nudge line and Nudge button are not merged away.
      keys: [wakeId, ...(String(t.item_key).startsWith('decision:') ? [`link:#decision/${String(t.item_key).slice(9)}`] : [])],
      at: [t.woken_at],
    }, progress(String(t.item_key)));
  }
  for (const bot of BOARD_BOTS) {
    const last = latestStatus(byBot(bot));
    if (last?.status !== 'working' || openKeys.has(`${bot}|${last.key}`) || now - ms(last.at) > WORKING_REPLY_MS) continue;
    add({ id: `reply:${last.key}`, state: 'working', bot, ref: null, title: last.title, link: last.link, progress: null, next: null, keys: keysOf(last.link, null), at: [last.at] }, progress(last.key));
  }
  for (const o of i.outbox) {
    const bot = botOf(o.bot);
    if (!bot || o.state !== 'failed' || o.completed_at || now - ms(o.updated_at) > STUCK_GAVE_UP_MS) continue;
    add({
      id: `outbox:${o.id}`, state: 'stuck', bot, ref: null, title: 'Wake not delivered', link: null,
      progress: o.last_error ? clip(String(o.last_error)) : null, next: { who: 'You', label: 'Check the webhook' }, keys: [`outbox:${o.id}`], at: [o.updated_at],
    });
  }

  // 4. Done: a decision thread whose latest status is done or passed:* in the last hour.
  const latestByKey = new Map<string, Entry>();
  for (const e of i.entries) if (e.status && ms(e.at) >= ms(latestByKey.get(e.key)?.at)) latestByKey.set(e.key, e);
  for (const e of latestByKey.values()) {
    if (!(e.status === 'done' || e.status?.startsWith('passed:')) || now - ms(e.at) > DONE_VISIBLE_MS) continue;
    add({ id: `done:${e.key}`, state: 'done', bot: e.bot, ref: null, title: e.title, link: e.link, progress: null, next: null, keys: keysOf(e.link, null), at: [e.at] }, progress(e.key));
  }

  // 5. Planner tab stages.
  for (const t of i.planner) {
    if (t?.received !== true || t.stage === 'Merged' || t.stage === 'Outside Planner') continue;
    if (t.pr?.link && mineLinks.has(t.pr.link)) continue;
    const state: TaskState | null = t.stalled ? 'stuck' : t.open_cards?.length ? 'you' : (t.blockers ?? []).includes('Waiting on product') ? 'reviewer' : null;
    if (!state) continue;
    const link = typeof t.link === 'string' ? t.link : null;
    add({
      id: `ticket:${t.id}`, state, bot: 'Planner', ref: t.id, title: String(t.name ?? t.id), link, progress: String(t.stage ?? ''),
      next: state === 'you' ? { who: 'You', label: '' } : state === 'reviewer' ? { who: 'Product', label: '' } : { who: 'You', label: clip(String(t.stalled_reason ?? 'Nudge or check')) },
      keys: keysOf(link, t.id), at: [t.last_bot_touch],
    }, progress(`ticket:${t.id}`));
  }

  // One row per task: rows sharing a link or ref merge, and the stronger state wins.
  const rank = (r: Internal) => STRENGTH.indexOf(r.state);
  const merged: Internal[] = [];
  for (const r of [...rows].sort((a, b) => rank(a) - rank(b))) {
    const hit = merged.find((m) => m.keys.some((k) => r.keys.includes(k)));
    if (!hit) merged.push(r);
    else {
      hit.keys.push(...r.keys);
      hit.ref ??= r.ref; hit.link ??= r.link; hit.progress ??= r.progress;
      hit.at = newest(hit.at, r.at);
    }
  }
  return merged
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || ms(b.at) - ms(a.at))
    .map(({ keys: _keys, ...r }) => {
      const live = liveOf(r);
      return { ...(r.state === 'you' ? { ...r, next: youNext(r.next) } : r), ...(live ? { live_work: live } : {}) };
    });
}

/** Reads the rows taskTable needs: `board` is the live board (decisions already include the derived ones). */
/** Plain words for what the board's script is waiting on for an item it owns. */
export function scriptWaitText(w: { kind: string; waiting_on: string | null; detail: string | null }): string {
  let d: Json = {};
  try { d = w.detail ? JSON.parse(w.detail) : {}; } catch { d = {}; }
  const check = d.check ? `"${d.check}"` : 'a check';
  const on = String(w.waiting_on ?? '');
  if (on === 'duplicate_failure') return `the same failure on another check of this head (${String(d.duplicate_of ?? 'its first copy')}), which is worked once for both`;
  if (on === 'known_failure') return `nothing: ${check} fails the same way without this PR (a cached diagnosis, ab ci-diagnosis --list)`;
  if (on === 'infra_escalation') return `the cancelled or infra-failed check ${check} is still red on GitHub; the board reran it once already`;
  if (on === 'ci_running') return w.kind === 'infra_check' || w.kind === 'failed_check' ? `CI to finish before the board reruns ${check}` : 'CI to finish before the board merges the base branch';
  if (on === 'merge_queued') return "the board's merge of the base branch, queued";
  if (on === 'behind_throttle') return "the board's merge of the base branch, waiting its turn";
  if (on === 'merge_no_conflict') return 'GitHub to stop showing a conflict: the base merges in cleanly (nothing merged or pushed)';
  if (on.startsWith('prereq:')) return 'the board to mark it ready once its checks, reviews and QA pass';
  return `the board's script${on ? ` (${on.replace(/_/g, ' ')})` : ''}`;
}

export function taskTableOf(db: DatabaseSync, board: Json, glance: Json, now: Date): TaskRow[] {
  const cols = 'key, bot, kind, item_key, pr, label, link, ask_ids, woken_at, retries, state, wake_kind, comment_id';
  const gaveUp = db.prepare(`SELECT ${cols} FROM wake_targets WHERE state = 'gave-up' AND woken_at > ?`).all(new Date(now.getTime() - STUCK_GAVE_UP_MS).toISOString()) as Json[];
  const open = db.prepare(`SELECT ${cols} FROM wake_targets WHERE state IN ('waiting','pending','woken')`).all() as Json[];
  const outbox = db.prepare("SELECT id, bot, state, last_error, updated_at, completed_at FROM wake_outbox WHERE completed_at IS NULL AND state = 'failed'").all() as Json[];
  const targets = [...open, ...gaveUp].filter((t) => !targetHandled(db, board, t as WakeTargetRow));
  const rows = taskTable({
    now, decisions: board.decisions ?? [], details: board.details ?? {},
    asks: board.asks ?? [], stamps: board.stamps, heads: board.heads,
    mine: glance.mine ?? [], planner: glance.planner ?? [], targets, outbox, entries: threadEntries(db),
    lastCalls: Object.fromEntries(BOARD_BOTS.map((b) => [b, lastAbCallAt(b)]).filter(([, at]) => at !== undefined)),
  });
  const byRow = lastTaskNudges(db), byTicket = lastNudges(db);
  const down = watcherDown(db, now);
  const watcher: TaskRow[] = down ? [{ id: WATCHER_ROW_ID, state: 'stuck', bot: 'Engineer', ref: null, title: 'PR watcher down', link: null, progress: watcherText(down, now.getTime()), next: { who: 'You', label: 'Restart or fix pr-watch' }, at: down.since, unsent: down.unsent }] : [];
  // An open item the board's script owns (or one waiting on infra_escalation) keeps its PR in In flight, even when My PRs lists no blocker for it
  // (rows-backend#2122 dropped out entirely while ci:rows-backend/2122:test sat with the script, Dec 15 2026).
  const shown = new Set(rows.map((r) => r.ref).filter((x): x is string => !!x));
  const script: TaskRow[] = [];
  const asDone = new Map(rows.filter((r) => r.state === 'done' && r.ref).map((r) => [r.ref!, r]));
  for (const r of asDone.values()) shown.delete(r.ref!); // a "Ready to merge" row hides that the script still holds the PR
  const mineOf = (n: string) => (glance.mine ?? []).find((p: Json) => String(p?.number) === n);
  let items: Json[] = [];
  try { items = db.prepare("SELECT id, kind, pr, owner, waiting_on, detail, first_seen_at FROM work_items WHERE state <> 'resolved' AND (owner = 'script' OR waiting_on = 'infra_escalation') ORDER BY first_seen_at").all() as Json[]; } catch { items = []; }
  for (const w of items) {
    const m = /^([\w.-]+)#(\d+)$/.exec(String(w.pr ?? ''));
    if (!m) continue;
    const ref = `#${m[2]}`;
    if (shown.has(ref)) continue;
    shown.add(ref);
    const p = mineOf(m[2]);
    const link = typeof p?.link === 'string' ? p.link : `https://github.com/ROWSHR/${m[1]}/pull/${m[2]}`;
    const done = asDone.get(ref);
    if (done) { rows.splice(rows.indexOf(done), 1); asDone.delete(ref); }
    script.push({ id: `script:${w.id}`, state: 'working', bot: 'Engineer', ref, title: String(p?.title ?? ref), link, progress: `The board is handling it: waiting on ${scriptWaitText(w as any)}`, next: { who: 'Board', label: 'no bot needed yet' }, at: w.first_seen_at ?? null });
  }
  return [...watcher, ...rows, ...script].map((r) => {
    const at = [byRow.get(`id:${r.id}`), r.ref ? byRow.get(`ref:${r.bot}|${r.ref}`) : undefined, r.id.startsWith('ticket:') ? byTicket.get(`${r.ref}|${r.bot}`) : undefined].filter((x): x is string => !!x).sort().pop();
    return at ? { ...r, nudged_at: at } : r;
  });
}
