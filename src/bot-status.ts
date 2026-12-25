import type { DatabaseSync } from 'node:sqlite';
import { botPosts } from './bot-posts.ts';
import { BOARD_BOTS, raisedByFromId, raisedByOf, type BoardBot } from '../ui/src/raisedBy.ts';
import { liveTitle, type BlockedItem, type HandedItem, type LiveRunInfo } from '../ui/src/liveWork.ts';
import { readFeed } from './feed.ts';
import { blockedItems, defaultEnv, handedItems, liveRunInfos, liveRuns, type LiveWorkEnv } from './live-work.ts';

// One in-flight line per board bot, worked out on each read from rows that already exist; nothing is stored.
// Working = the bot has an open wake_target (waiting, pending, woken) or its latest `ab reply --status` is `working`.
// Only the most recently woken open target is shown. Since = when that work began: a re-wake moves woken_at, so on the
// same item as a `working` reply the earlier of the two wins.
// Last wake = newest of wake_targets.woken_at and bot_wake_log.at. Last write = botPosts() (cards, notices), or a newer bot
// reply on a decision:<id> thread. Only decision threads are attributed (raised_by, else the id prefix); PR threads have
// no owner on record, so they are skipped. done, passed:* and waiting:* make a bot idle; no third state.
// A live Claude run (src/live-work.ts) overrides all of that: the bot is working, on the PRs its runs are fixing, since the earliest run started,
// even when its wake targets are already acted or closed. `live` lists those runs.
// `handed` lists the PRs handed to the bot (open wake or ledger dispatch) that no live run is on yet (src/live-work.ts handedItems): the
// companion "Handed to Engineer" pill. A PR is never in both lists.

export type BotCurrent = { title: string; link: string | null; kind: 'card' | 'pr'; since: string };
export type BotWrite = { kind: 'card' | 'notice' | 'reply'; id: string; title: string; at: string; link: string | null };
export type BotStatus = { bot: BoardBot; state: 'working' | 'idle'; current: BotCurrent | null; last_wake: string | null; last_write: BotWrite | null; live?: LiveRunInfo[]; handed?: HandedItem[]; blocked?: BlockedItem[] };

export type Json = Record<string, any>;
export type Entry = { bot: BoardBot; key: string; title: string; link: string; at: string; status?: string; progress?: string };

export const ms = (iso: unknown) => (typeof iso === 'string' && !Number.isNaN(Date.parse(iso)) ? Date.parse(iso) : 0);
export const later = (a: string | null | undefined, b: string | null | undefined) => (ms(a) >= ms(b) ? a : b) ?? null;

/** Bot thread replies on decision cards, each attributed to the card's bot. */
export function threadEntries(db: DatabaseSync): Entry[] {
  const raw = db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string } | undefined;
  let board: Json = {};
  try {
    board = JSON.parse(raw?.json ?? '{}') ?? {};
  } catch { /* no board yet */ }
  const details: Json = board.details ?? {};
  const cards = new Map<string, Json>((Array.isArray(board.decisions) ? board.decisions : []).map((d: Json) => [String(d.id), d]));
  const out: Entry[] = [];
  for (const [key, d] of Object.entries(details)) {
    if (!key.startsWith('decision:') || !Array.isArray(d?.thread)) continue;
    const id = key.slice('decision:'.length);
    const card = cards.get(id);
    const bot = (card ? raisedByOf(card, details) : undefined) ?? raisedByFromId(id);
    if (!bot) continue;
    for (const t of d.thread) {
      if (t?.from !== 'bot' || typeof t.at !== 'string') continue;
      out.push({ bot, key, title: String(card?.title ?? id), link: `#decision/${id}`, at: t.at, status: typeof t.status === 'string' ? t.status : undefined, progress: typeof t.progress === 'string' ? t.progress : undefined });
    }
  }
  return out;
}

/** Wake targets that still count as work in progress (the re-wake backstop has not closed them). */
export const openTargets = (db: DatabaseSync): Json[] =>
  db.prepare("SELECT key, bot, kind, item_key, label, link, woken_at, retries, state, wake_kind FROM wake_targets WHERE state IN ('waiting','pending','woken')").all() as Json[];

/** A later non-working status on the same item means the bot already signed off; the wake may not have closed yet. */
export const signedOff = (target: Json, lastStatus: Entry | undefined): boolean =>
  !!(lastStatus && lastStatus.status !== 'working' && lastStatus.key === target.item_key && ms(lastStatus.at) >= ms(target.woken_at));

/** A bot's newest status-carrying reply. */
export const latestStatus = (entries: Entry[]): Entry | undefined => entries.filter((e) => e.status).sort((a, b) => ms(b.at) - ms(a.at))[0];

/** "Fixing #2328 Pay period start time (35m)", or "Fixing 3 PRs: #2328 (35m), #2104 (2m), ROWS-6810 (no PR, 1h)" when several runs are live: each run carries its own elapsed time (liveTitle). */
export function liveCurrent(live: LiveRunInfo[], now: number = Date.now()): BotCurrent {
  const since = live.map((r) => r.since).sort((a, b) => ms(a) - ms(b))[0];
  return { title: liveTitle(live, now), link: live.find((r) => r.link)?.link ?? null, kind: 'pr', since };
}

/** `myPrs`: Eric's PRs with their my_status (src/my-pr-inputs.ts withMyStatus); a handed PR's reason reads the blockers there (src/handed-reason.ts). Absent: the reason reads the board's tables only. */
export function botStatus(db: DatabaseSync, env: LiveWorkEnv = defaultEnv(), myPrs: readonly Json[] = []): BotStatus[] {
  const feed = readFeed(db);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const prs = ((feed?.mine ?? []) as Json[]).map((p) => ({ repo: str(p.repo), repo_full: str(p.repo_full), number: Number(p.number), title: str(p.title), link: str(p.link), branch: str(p.branch) ?? null }));
  const raw = liveRuns(env);
  const runs = liveRunInfos(raw, prs);
  // Closed or merged PRs leave feed.mine; only filter on it when the feed has a list of Eric's PRs.
  const openPrs = Array.isArray(feed?.mine) ? prs : null;
  const entries = threadEntries(db);
  const posts = new Map(botPosts(db).map((p) => [p.bot, p]));
  const open = openTargets(db);
  const allBlocked = blockedItems(env, raw, db);
  const woken = db.prepare('SELECT bot, MAX(woken_at) AS at FROM wake_targets GROUP BY bot').all() as Json[];
  const logged = db.prepare('SELECT bot, MAX(at) AS at FROM bot_wake_log GROUP BY bot').all() as Json[];

  return BOARD_BOTS.map((bot) => {
    const mine = entries.filter((e) => e.bot === bot);
    const lastStatus = latestStatus(mine);
    const target = open.filter((t) => t.bot === bot).sort((a, b) => ms(b.woken_at) - ms(a.woken_at))[0];
    const working = lastStatus?.status === 'working' ? lastStatus : undefined;
    const done = !!target && signedOff(target, lastStatus);

    let current: BotCurrent | null = null;
    if (target && !done && (!working || ms(target.woken_at) >= ms(working.at) || target.item_key === working.key)) {
      const same = working && target.item_key === working.key;
      // Earliest open wake on this item, in case a re-wake replaced an older row.
      const since = open.filter((t) => t.bot === bot && t.item_key === target.item_key).map((t) => t.woken_at).sort((a, b) => ms(a) - ms(b))[0];
      current = { title: target.label, link: target.link ?? null, kind: target.kind === 'pr' ? 'pr' : 'card', since: same && ms(working.at) < ms(since) ? working.at : since };
    } else if (working) {
      current = { title: working.title, link: working.link, kind: 'card', since: working.at };
    }

    const wakes = [woken, logged].map((rows) => rows.find((r) => r.bot === bot)?.at as string | undefined);
    const post = posts.get(bot);
    const reply = mine.sort((a, b) => ms(b.at) - ms(a.at))[0];
    const last_write: BotWrite | null = reply && (!post || ms(reply.at) > ms(post.at))
      ? { kind: 'reply', id: reply.key, title: reply.title, at: reply.at, link: reply.link }
      : post ? { kind: post.kind, id: post.id, title: post.title, at: post.at, link: post.link } : null;
    const live = runs.filter((r) => r.bot.toLowerCase() === bot.toLowerCase());
    if (live.length) current = liveCurrent(live, env.now.getTime());
    const handed = handedItems(db, bot, raw, openPrs, env, (repoFull, n) => myPrs.find((p) => p.number === n && (!repoFull || p.repo_full === repoFull))?.my_status?.blockers ?? []);
    const blocked = allBlocked.filter((b) => b.bot.toLowerCase() === bot.toLowerCase());
    return { bot, state: current ? 'working' : 'idle', current, last_wake: later(wakes[0], wakes[1]), last_write, ...(live.length ? { live } : {}), ...(handed.length ? { handed } : {}), ...(blocked.length ? { blocked } : {}) };
  });
}
