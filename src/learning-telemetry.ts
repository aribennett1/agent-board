// Learning evidence (spec step 5), deterministic, from files that already exist; run by the collector loop.
// - lesson commits: `git log --raw` of eric-skills lessons/ -> learning/lesson.added|changed|removed|renamed with the
//   file's blob hash (event_uid lesson:<commit>:<path>, so re-reads dedup); incremental from the last seen commit.
// - repeated misses: rows of lessons/repeated-misses.md -> learning/lesson.miss (uid = hash of the row) with the
//   occurrence number per lesson id (recurring = occurrence > 1), retrieved/followed as written there.
// Not available (no boundary): lesson retrieval (bots read files directly) and replay-fixtures results (stdout only).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashOf, normalizeBot, prOf, type TelemetryEvent } from './telemetry.ts';

export const SKILLS_DIR = process.env.ERIC_SKILLS_DIR || '/workspace/eric-skills';

const KIND: Record<string, string> = { A: 'added', M: 'changed', D: 'removed', R: 'renamed', C: 'copied', T: 'changed' };

/** Parse `git log --raw --no-abbrev --format=C%x09%H%x09%cI%x09%ae` output into events (pure; tested). */
export function parseLessonLog(text: string): TelemetryEvent[] {
  const out: TelemetryEvent[] = [];
  let commit = '', at = '';
  for (const line of text.split('\n')) {
    if (line.startsWith('C\t')) {
      const [, h, d] = line.split('\t');
      commit = h; at = new Date(d).toISOString();
      continue;
    }
    const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([AMDRCT])\d*\t([^\t]+)(?:\t(.+))?$/.exec(line);
    if (!m || !commit) continue;
    const [, oldBlob, newBlob, st, p1, p2] = m;
    const path = p2 ?? p1;
    if (!path.startsWith('lessons/') || !path.endsWith('.md')) continue;
    const role = path.split('/')[1] ?? null;
    out.push({
      source: 'learning', kind: `lesson.${KIND[st] ?? 'changed'}`, event_uid: `lesson:${commit}:${path}`, occurred_at: at, outcome: KIND[st] ?? 'changed',
      repo: 'eric-skills', sha: commit, work_category: 'skills_dev', attribution: 'exact', value_kind: 'measured',
      meta: { path, lesson_id: path.split('/').pop()!.replace(/\.md$/, ''), role, blob: /^0+$/.test(newBlob) ? null : newBlob, prev_blob: /^0+$/.test(oldBlob) ? null : oldBlob, renamed_from: p2 ? p1 : null },
    });
  }
  return out;
}

export function lessonCommitEvents(since: string | null, dir = SKILLS_DIR): { events: TelemetryEvent[]; head: string | null } {
  const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim() || null;
  if (!head || head === since) return { events: [], head };
  const range = since ? [`${since}..HEAD`] : [];
  const r = spawnSync('git', ['-C', dir, 'log', '--raw', '--no-abbrev', '-M', '--format=C%x09%H%x09%cI', ...range, '--', 'lessons/'], { encoding: 'utf8', timeout: 30_000, maxBuffer: 32 << 20 });
  if (r.status !== 0) {
    // `since` no longer reachable (history rewritten): fall back to the full log; uids dedup
    if (since) return lessonCommitEvents(null, dir);
    return { events: [], head: since };
  }
  return { events: parseLessonLog(r.stdout), head };
}

/** Rows of the "Defects that got past an existing lesson" table in lessons/repeated-misses.md (pure; tested). */
export function parseRepeatedMisses(md: string): TelemetryEvent[] {
  const out: TelemetryEvent[] = [];
  const seen = new Map<string, number>();
  let inTable = false;
  for (const line of md.split('\n')) {
    if (/^##\s/.test(line)) inTable = /past an existing lesson/i.test(line);
    if (!inTable || !/^\|\s*\d{4}-\d\d-\d\d\s*\|/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    const [date, lesson, bot, prUrl, retrieved, followed] = cells;
    if (!lesson) continue;
    const n = (seen.get(lesson) ?? 0) + 1;
    seen.set(lesson, n);
    const pr = prOf(prUrl);
    out.push({
      source: 'learning', kind: 'lesson.miss', event_uid: `miss:${hashOf(line.trim()).slice(0, 32)}`, occurred_at: `${date}T00:00:00.000Z`,
      outcome: n > 1 ? 'recurring' : 'first', bot: normalizeBot(bot), pr, repo: pr?.split('#')[0] ?? null, attribution: 'exact', value_kind: 'measured',
      work_category: 'skills_dev',
      metrics: { occurrence: n },
      meta: { lesson_id: lesson, fingerprint: hashOf(lesson).slice(0, 16), retrieved: retrieved?.toLowerCase() ?? null, followed: followed?.toLowerCase() ?? null },
    });
  }
  return out;
}

export function repeatedMissEvents(dir = SKILLS_DIR): TelemetryEvent[] {
  try {
    return parseRepeatedMisses(readFileSync(join(dir, 'lessons', 'repeated-misses.md'), 'utf8'));
  } catch {
    return [];
  }
}
