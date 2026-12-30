// Work claims from `ab brief` (cost audit Dec 29 2026, proposal 3: "claim a work item before spawning on it"). Every fresh run starts from
// `ab brief <item> --bot <B>` (156 of the 2,051 bot conversations on Dec 28-29 made it their first call), so the brief is where the board
// can see a second run of the same bot start the same item. The claim extends the session registry's active claim (src/session-registry.ts):
// it is a job `brief:<conversation>:<state>` on the role's task session for the canonical work item, released by `ab handoff` or after the
// routed-run TTL (AB_SESSION_RUN_TTL_MIN). It is kept out of task_sessions.active_jobs, so routing, rotation and checkpoints are unchanged.
//
// What it does: when another run of the same bot briefs the same item while a claim is live and the item's state (PR head, threads, cards
// and Eric's answers, failing checks, approvals: seenOf) is unchanged since that claim, telemetry records `work.claim`, and the brief says
// so when the two runs are known to be separate trees. A parent briefs an item to delegate it, and the subagent started from that brief
// usually briefs again, so lineage decides: a caller whose AB_PARENT_INVOCATION_ID names the claiming run is its delegate (already_mine);
// a main session, or a caller naming another parent, is a separate tree (held_by_other: the ACTIVE RUN line); a subagent with no parent id
// may be the delegate, so it only gets the telemetry outcome held_by_other_unconfirmed. Nothing is refused: another bot (independent QA)
// never sees another bot's claim, and any state change (a new head, an answer, a CI result) starts a new claim, so re-evaluation goes ahead.
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { claimSession, ensureSessionRegistry } from './session-registry.ts';

export type WorkClaim = { job_id: string; holder: string; run: string; state: string; added_at: string };
export type ClaimResult = { outcome: 'claimed' | 'held_by_other' | 'held_by_other_unconfirmed' | 'already_mine' | 'no_holder'; work_item: string; held_by: WorkClaim | null };

/**
 * The state version a claim is about: a short hash of what the brief showed (seenOf: head, threads, cards with answers, failing checks,
 * approvals, change requests). Same facts, same version.
 *
 * @example
 * ```ts
 * import { stateVersion } from './work-claim.ts'
 * const seen = { head: 'abc', threads: [], cards: ['c1'], failing: [], approved: [], changes: [] }
 * assert.equal(stateVersion(seen), stateVersion({ ...seen }))
 * assert.notEqual(stateVersion(seen), stateVersion({ ...seen, head: 'def' }))
 * assert.match(stateVersion(seen), /^[0-9a-f]{12}$/)
 * ```
 */
export function stateVersion(seen: unknown): string {
  return createHash('sha256').update(JSON.stringify(seen ?? null)).digest('hex').slice(0, 12);
}

const parse = (jobId: string, addedAt: string): WorkClaim | null => {
  const m = /^brief:([^|]+)\|([^|]*)\|([0-9a-f]{12})$/.exec(jobId);
  return m ? { job_id: jobId, holder: m[1], run: m[2], state: m[3], added_at: addedAt } : null;
};

/**
 * Record that conversation `holder` (run `run`, its parent run `parent` when it exported one) briefed `workItem` for `role` at state
 * `state`, and say whether another live claim already covers it. claimSession's row anchors the claim; one BEGIN IMMEDIATE transaction
 * first closes the role's brief claims on the item that ended (a handoff by the role on one of `keys` since the claim, or older than
 * `ttlMs`), then:
 *   - this conversation's own claim at this state, or a claim made by `parent` (this run is its delegate) -> already_mine;
 *   - another conversation's live claim at the same state -> held_by_other when the trees are known to differ (this caller is a main
 *     session, or names a parent that is not the claimant), else held_by_other_unconfirmed. Either way this run is not recorded;
 *   - otherwise this run's claim is recorded -> claimed (a claim at an older state does not block: the state changed).
 * No holder (not a bot runtime) records nothing.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { noteBriefClaim } from './work-claim.ts'
 * const db = new DatabaseSync(':memory:')
 * db.exec('CREATE TABLE handoff_notes (id INTEGER PRIMARY KEY, item TEXT, bot TEXT, note TEXT, head_sha TEXT, at TEXT)')
 * const c = (holder: string, run: string, state: string, at: string, parent?: string) => noteBriefClaim(db, { role: 'QA', workItem: 'widgets#7', keys: ['widgets#7'], holder, run, parent, state, at, ttlMs: 3600_000 })
 * assert.equal(c('sand-subagent-a', 'run-a', 'aaaaaaaaaaaa', '2026-12-29T20:00:00.000Z').outcome, 'claimed')
 * assert.equal(c('sand-subagent-k', 'run-k', 'aaaaaaaaaaaa', '2026-12-29T20:00:05.000Z', 'run-a').outcome, 'already_mine', 'the delegate of run-a')
 * const main = c('qa-main-uuid', 'run-m', 'aaaaaaaaaaaa', '2026-12-29T20:00:18.000Z')
 * assert.deepEqual([main.outcome, main.held_by?.holder], ['held_by_other', 'sand-subagent-a'])
 * assert.equal(c('sand-subagent-z', 'run-z', 'aaaaaaaaaaaa', '2026-12-29T20:01:00.000Z').outcome, 'held_by_other_unconfirmed', 'no parent id: may be the delegate')
 * assert.equal(c('sand-subagent-b', 'run-b', 'bbbbbbbbbbbb', '2026-12-29T20:05:00.000Z').outcome, 'claimed', 'the state changed: re-evaluation goes ahead')
 * db.prepare("INSERT INTO handoff_notes (item, bot, note, at) VALUES ('widgets#7', 'QA', 'done', '2026-12-29T20:10:00.000Z')").run()
 * assert.equal(c('qa-main-uuid', 'run-m2', 'bbbbbbbbbbbb', '2026-12-29T20:11:00.000Z').outcome, 'claimed', 'the handoff released the earlier claims')
 * assert.equal(c('sand-subagent-d', 'run-d', 'bbbbbbbbbbbb', '2026-12-29T21:12:00.000Z').outcome, 'claimed', 'past the TTL')
 * ```
 */
export function noteBriefClaim(db: DatabaseSync, c: { role: string; workItem: string; keys: string[]; holder: string | null; run?: string | null; parent?: string | null; state: string; at: string; ttlMs: number }): ClaimResult {
  if (!c.holder) return { outcome: 'no_holder', work_item: c.workItem, held_by: null };
  ensureSessionRegistry(db);
  const { session } = claimSession(db, { role: c.role, workItem: c.workItem, at: c.at });
  const keys = [...new Set([c.workItem, ...c.keys].filter(Boolean))];
  const hasNotes = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'handoff_notes'").get();
  db.exec('BEGIN IMMEDIATE');
  try {
    const live: WorkClaim[] = [];
    for (const r of db.prepare("SELECT job_id, added_at FROM task_session_jobs WHERE role = ? AND work_item = ? AND done_at IS NULL AND job_id LIKE 'brief:%'").all(c.role, c.workItem) as { job_id: string; added_at: string }[]) {
      const w = parse(r.job_id, r.added_at);
      const handed = hasNotes && !!db.prepare(`SELECT 1 FROM handoff_notes WHERE lower(bot) = lower(?) AND at >= ? AND item IN (${keys.map(() => '?').join(', ')}) LIMIT 1`).get(c.role, r.added_at, ...keys);
      if (!w || handed || Date.parse(c.at) - Date.parse(r.added_at) > c.ttlMs) db.prepare('UPDATE task_session_jobs SET done_at = ? WHERE job_id = ?').run(c.at, r.job_id);
      else live.push(w);
    }
    let out: ClaimResult;
    const same = live.filter((w) => w.state === c.state);
    const mine = same.some((w) => w.holder === c.holder || (!!c.parent && w.run === c.parent));
    const other = same.filter((w) => w.holder !== c.holder).sort((a, b) => a.added_at.localeCompare(b.added_at))[0];
    if (mine) out = { outcome: 'already_mine', work_item: c.workItem, held_by: null };
    else if (other) out = { outcome: !c.holder.startsWith('sand-subagent-') || !!c.parent ? 'held_by_other' : 'held_by_other_unconfirmed', work_item: c.workItem, held_by: other };
    else {
      db.prepare('INSERT OR IGNORE INTO task_session_jobs (job_id, role, work_item, session_id, added_at) VALUES (?, ?, ?, ?, ?)')
        .run(`brief:${c.holder.replace(/\|/g, '')}|${(c.run ?? '').replace(/\|/g, '')}|${c.state}`, c.role, c.workItem, session.id, c.at);
      out = { outcome: 'claimed', work_item: c.workItem, held_by: null };
    }
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    throw e;
  }
}

/**
 * The line `ab brief` prints first when another run holds the item at the same state; null otherwise. It names the holder's
 * conversation (last 8 characters) and when it briefed (ET), and what would make this run go ahead anyway.
 *
 * @example
 * ```ts
 * import { claimLine } from './work-claim.ts'
 * const r = { outcome: 'held_by_other' as const, work_item: 'widgets#7', held_by: { job_id: 'brief:sand-subagent-1234abcd|run-1|aaaaaaaaaaaa', holder: 'sand-subagent-1234abcd', run: 'run-1', state: 'aaaaaaaaaaaa', added_at: '2026-12-29T20:00:00.000Z' } }
 * assert.equal(claimLine(r, 'QA'), 'ACTIVE RUN: another QA run (conversation …1234abcd, briefed Dec 29 3:00 PM ET) is working widgets#7 and nothing the board records has changed since. Leave it to that run; its handoff will show in this brief. Go ahead only for something it cannot see (Eric asked you directly, or new work outside this item).')
 * assert.equal(claimLine({ outcome: 'claimed', work_item: 'widgets#7', held_by: null }, 'QA'), null)
 * assert.equal(claimLine({ ...r, outcome: 'held_by_other_unconfirmed' }, 'QA'), null, 'unconfirmed lineage: telemetry only')
 * ```
 */
export function claimLine(r: ClaimResult, role: string): string | null {
  if (r.outcome !== 'held_by_other' || !r.held_by) return null;
  const when = new Date(r.held_by.added_at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(',', '') + ' ET';
  return `ACTIVE RUN: another ${role} run (conversation …${r.held_by.holder.slice(-8)}, briefed ${when}) is working ${r.work_item} and nothing the board records has changed since. ` +
    'Leave it to that run; its handoff will show in this brief. Go ahead only for something it cannot see (Eric asked you directly, or new work outside this item).';
}
