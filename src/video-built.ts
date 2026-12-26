// A video planner-video built without publishing (publish mode none) used to wake Planner at once, only to attach the file to a card.
// Planner usually attaches it anyway: the wake now counts as dealt with when a card or reply carries the same bytes (sha256), and is sent
// only when 30 minutes pass without that (docs/deterministic-workflows-plan.md, approved by Eric, Dec 23 2026 3:55 PM ET: "Sure").
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { makeBotSend, wakeBot, type WakeEntry } from './bot-wake.ts';
import type { DeliverOpts } from './deliver.ts';
import { workflowRun } from './workflow-log.ts';

export const WAIT_MS = 30 * 60_000;
const TASK = 'planner-video';
export type VideoBuilt = { ticket: string; video: string; spec_sha: string };

export function ensureVideoBuilds(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS video_builds (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, ticket TEXT NOT NULL, path TEXT NOT NULL, spec_sha TEXT NOT NULL, at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', done_at TEXT)");
}

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
export const repliesDir = (dbPath: string, env = process.env) => resolve(env.AGENT_BOARD_REPLIES_DIR || join(dirname(dbPath), 'replies'));

/**
 * Records a built planner video in video_builds (created when missing), keyed by the file's sha256: size, ticket, absolute path, spec sha
 * and time. Re-recording the same bytes refreshes at and spec_sha and sets the row back to pending unless it is already proven. Returns
 * the sha256. Throws when the video file cannot be read.
 *
 * @no-example reads the video file and writes video_builds
 */
export function recordVideoBuilt(db: DatabaseSync, v: VideoBuilt, at: string): { sha256: string } {
  ensureVideoBuilds(db);
  const video = resolve(v.video);
  const hash = sha256(video);
  db.prepare("INSERT INTO video_builds (sha256, size, ticket, path, spec_sha, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET at = excluded.at, spec_sha = excluded.spec_sha, state = CASE WHEN video_builds.state = 'proven' THEN 'proven' ELSE 'pending' END")
    .run(hash, statSync(video).size, v.ticket, video, v.spec_sha, at);
  return { sha256: hash };
}

/** True when an attached video (the replies dir holds only what a card or reply carries) has these bytes. */
export function attached(dir: string, size: number, hash: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((n) => n.endsWith('.mp4') && statSync(join(dir, n)).size === size && sha256(join(dir, n)) === hash);
}

export function wakeOf(row: { ticket: string; path: string; spec_sha: string }) {
  const summary = `${row.ticket}: built`;
  const item: WakeEntry = { key: `ticket:${row.ticket}`, kind: 'planner_video', ref: summary, link: null, state: `built:${row.spec_sha.slice(0, 12)}` };
  return { item, payload: { event: 'planner_video.result', to_bot: 'Planner' as const, outcome: 'built', ticket: row.ticket, summary, video: row.path, instruction: `The video for ${row.ticket} is built and validated: ${row.path}. Attach it with ab raise --video when you raise the card.` } };
}

/**
 * Proves attached builds, then retires every pending build of a ticket older than one of its proven builds: each render has new bytes, so an
 * earlier render never matches and used to be retried forever (ROWS-7420, Dec 23 2026). What is still pending after 30 minutes wakes Planner
 * through the real routing (to_bot Planner -> AB_WEBHOOK_URL_PLANNER); tests pass fetchImpl, never a send that skips routing.
 */
export async function sweepVideoBuilds(db: DatabaseSync, o: { dir: string; now: Date; envFile?: string; fetchImpl?: DeliverOpts['fetchImpl'] }): Promise<{ proven: number; superseded: number; woke: number }> {
  ensureVideoBuilds(db);
  const at = o.now.toISOString();
  const set = (hash: string, state: string) => db.prepare('UPDATE video_builds SET state = ?, done_at = ? WHERE sha256 = ?').run(state, at, hash);
  const pending = () => db.prepare("SELECT * FROM video_builds WHERE state = 'pending' ORDER BY at").all() as any[];
  const out = { proven: 0, superseded: 0, woke: 0 };
  for (const row of pending()) {
    if (!attached(o.dir, row.size, row.sha256)) continue;
    set(row.sha256, 'proven'); out.proven++;
    workflowRun({ name: 'video_built', outcome: 'proven', key: `video:${row.sha256}`, avoidedWakes: 1 });
  }
  const gone = db.prepare("UPDATE video_builds SET state = 'superseded', done_at = ? WHERE state = 'pending' AND EXISTS (SELECT 1 FROM video_builds p WHERE p.state = 'proven' AND p.ticket = video_builds.ticket AND p.at > video_builds.at) RETURNING sha256").all(at) as { sha256: string }[];
  for (const g of gone) workflowRun({ name: 'video_built', outcome: 'superseded', key: `video:${g.sha256}`, avoidedWakes: 1 });
  out.superseded = gone.length;
  const send = makeBotSend(db, { envFile: o.envFile, fetchImpl: o.fetchImpl });
  for (const row of pending()) {
    if (o.now.getTime() - Date.parse(row.at) < WAIT_MS) continue;
    const w = wakeOf(row);
    const ok = await wakeBot({ db, kind: 'act', items: [w.item], track: false, send, payload: w.payload, task: TASK, bot: 'Planner', at, refs: [w.item.key], okLine: `video-built: woke Planner for ${row.ticket} (no card after 30 min)`, failLine: `video-built: Planner's webhook did not accept the wake for ${row.ticket}; retried next pass` });
    if (ok) { set(row.sha256, 'woke'); out.woke++; workflowRun({ name: 'video_built', outcome: 'woke', key: `video:${row.sha256}`, needsBot: true, reason: 'no card carried the video after 30 minutes' }); }
  }
  return out;
}
