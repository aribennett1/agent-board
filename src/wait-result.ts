// Wait on PR CI or a local test command; wake the bot once with the result (Eric, Dec 10 2026 ecost-admin). Reuses pr-watch check gating.
import { createHash } from 'node:crypto';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { prDataAsync } from '../bin/gh-enrich.mjs';
import { checksRunning } from './pr-watch.ts';
import { wakeBot, makeBotSend, type WakeEntry } from './bot-wake.ts';
import type { BoardBot } from '../ui/src/raisedBy.ts';
import { writeCard } from './card-write.ts';
import { NOTICE_TAIL } from './bot-wake.ts';
import { waitEvent } from './telemetry-board.ts';

export const CI_WAIT_TASK = 'ci-wait';
export const TEST_WAIT_TASK = 'test-wait';
export const WAIT_POLL_MS = Number(process.env.AB_WAIT_POLL_MS) || 30_000;

type Json = Record<string, unknown>;

const h = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

export function ciFingerprint(data: Json): { ok: boolean; fingerprint: string; summary: string } {
  const nodes = (data as any)?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const failed: string[] = [];
  const pending = checksRunning(data as Json);
  for (const c of nodes) {
    if (c?.__typename === 'CheckRun') {
      const name = String(c.name ?? '');
      if (c.status !== 'COMPLETED') continue;
      if (c.conclusion === 'FAILURE' || c.conclusion === 'TIMED_OUT' || c.conclusion === 'CANCELLED') failed.push(`${name}:${c.conclusion}`);
    }
    if (c?.__typename === 'StatusContext' && c.state === 'FAILURE') failed.push(`${c.context}:FAILURE`);
  }
  failed.sort();
  if (pending) return { ok: false, fingerprint: h(['pending', failed]), summary: 'CI still running' };
  if (failed.length) return { ok: false, fingerprint: h(failed), summary: `CI failed: ${failed.slice(0, 5).join(', ')}` };
  return { ok: true, fingerprint: h(['success']), summary: 'CI passed' };
}

export function testFingerprint(r: SpawnSyncReturns<string>): { ok: boolean; fingerprint: string; summary: string } {
  const code = r.status ?? 1;
  const err = String(r.stderr ?? '').slice(-2048);
  const norm = err.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const fingerprint = h([code, norm]);
  return code === 0
    ? { ok: true, fingerprint: h(['success']), summary: 'Tests passed' }
    : { ok: false, fingerprint, summary: `Tests failed (exit ${code})` };
}

const repeatCardId = (bot: string, subject: string, sha: string | null, fp: string) =>
  `grok-repeat-fail-${h([bot, subject, sha, fp])}`;

/** After the first failure we wake; a second identical fingerprint raises one card instead of another wake. */
export function noteRepeatedFailure(db: DatabaseSync, bot: string, subject: string, sha: string | null, fingerprint: string, summary: string, now: Date): string | null {
  const key = h([bot, subject, sha, fingerprint]);
  const at = now.toISOString();
  const row = db.prepare('SELECT fail_count, card_id FROM wait_failure_seen WHERE key = ?').get(key) as { fail_count: number; card_id: string | null } | undefined;
  if (!row) {
    db.prepare('INSERT INTO wait_failure_seen (key, bot, subject, sha, fingerprint, fail_count, card_id, first_at, last_at) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)')
      .run(key, bot, subject, sha, fingerprint, at, at);
    db.prepare('UPDATE wait_failure_seen SET fail_count = 1, last_at = ? WHERE key = ?').run(at, key);
    return null;
  }
  if (row.card_id) {
    db.prepare('UPDATE wait_failure_seen SET last_at = ? WHERE key = ?').run(at, key);
    return row.card_id;
  }
  if (row.fail_count < 1) {
    db.prepare('UPDATE wait_failure_seen SET fail_count = fail_count + 1, last_at = ? WHERE key = ?').run(at, key);
    return null;
  }
  const id = repeatCardId(bot, subject, sha, fingerprint);
  const r = writeCard(db, {
    id,
    raised_by: 'Grok Bot',
    priority: 'high',
    group: subject.startsWith('ROWS-') ? subject : subject.includes('#') ? subject.replace('rows-backend#', '#') : subject,
    title: `${bot}: same failure twice (${summary.slice(0, 40)})`,
    context: `${bot} hit the same failing check or test twice on the same commit.\n\n${summary}\n\n${NOTICE_TAIL}`,
    question: `How should ${bot} proceed after this repeated failure?`,
    what_happens_after: 'Grok Bot routes your choice; Engineer is not woken again for the same fingerprint.',
    options: [{ id: 'retry', label: 'Let them retry once more' }, { id: 'stop', label: 'Stop and handle manually' }],
  }, now, { replace: true });
  if (!r.ok) return null;
  db.prepare('UPDATE wait_failure_seen SET card_id = ?, last_at = ? WHERE key = ?').run(id, at, key);
  return id;
}

export type WaitWakeOpts = {
  db: DatabaseSync;
  bot: BoardBot;
  task: string;
  subject: string;
  sha: string | null;
  ok: boolean;
  fingerprint: string;
  summary: string;
  at?: string;
  send?: (p: Record<string, unknown>) => Promise<boolean>;
};

/** One wake with the wait result, unless this failure fingerprint already raised a repeat card. */
export async function wakeForWaitResult(o: WaitWakeOpts): Promise<{ woke: boolean; repeat_card?: string }> {
  const at = o.at ?? new Date().toISOString();
  const now = new Date(at);
  if (!o.ok) {
    const card = noteRepeatedFailure(o.db, o.bot, o.subject, o.sha, o.fingerprint, o.summary, now);
    if (card) {
      waitEvent('wait.repeat_card', { bot: o.bot, task: o.task, subject: o.subject, sha: o.sha, fingerprint: o.fingerprint, card_id: card, at });
      return { woke: false, repeat_card: card };
    }
  }
  const itemKey = `wait:${o.task}:${o.subject}`;
  const items: WakeEntry[] = [{ key: itemKey, kind: 'wait', ref: o.summary, link: null, sha: o.sha }];
  const send = o.send ?? makeBotSend(o.db);
  const woke = await wakeBot({
    db: o.db, send, task: o.task, bot: o.bot, at, kind: 'act', track: false, items,
    okLine: `${o.task}: woke ${o.bot}: ${o.summary}`,
    failLine: `${o.task}: could not wake ${o.bot}`,
    refs: [o.subject, o.ok ? 'ok' : 'fail'],
    payload: {
      event: 'wait.result', to_bot: o.bot, task: o.task, subject: o.subject, sha: o.sha, ok: o.ok, summary: o.summary, fingerprint: o.fingerprint,
      instruction: `${o.summary}\n\nReport with ab say --ref ${itemKey} or ab reply on your open card.`,
    },
  });
  waitEvent('wait.finished', { bot: o.bot, task: o.task, subject: o.subject, sha: o.sha, ok: o.ok, fingerprint: o.fingerprint, woke, at });
  return { woke };
}

export type CiWaitOpts = {
  db: DatabaseSync;
  bot: BoardBot;
  repo: string;
  pr: number;
  sha?: string | null;
  maxMs?: number;
  pollMs?: number;
  fetchPr?: typeof prDataAsync;
  now?: () => number;
  send?: (p: Record<string, unknown>) => Promise<boolean>;
};

/** Poll GitHub until checks finish; wake once (or raise a repeat-failure card). */
export async function waitCi(o: CiWaitOpts): Promise<{ ok: boolean; summary: string }> {
  const subject = `${o.repo}#${o.pr}`;
  const deadline = (o.now?.() ?? Date.now()) + (o.maxMs ?? 2 * 3_600_000);
  const fetchPr = o.fetchPr ?? prDataAsync;
  let last: { ok: boolean; fingerprint: string; summary: string } | null = null;
  while ((o.now?.() ?? Date.now()) < deadline) {
    const data = await fetchPr(o.repo, o.pr);
    const head = String((data as any)?.headRefOid ?? o.sha ?? '');
    const cur = ciFingerprint(data as Json);
    last = cur;
    if (!cur.summary.startsWith('CI still')) {
      await wakeForWaitResult({
        db: o.db, bot: o.bot, task: CI_WAIT_TASK, subject, sha: (head || o.sha) ?? null, ok: cur.ok, fingerprint: cur.fingerprint, summary: cur.summary, send: o.send,
      });
      return { ok: cur.ok, summary: cur.summary };
    }
    await new Promise((r) => setTimeout(r, o.pollMs ?? WAIT_POLL_MS));
  }
  const summary = last?.summary ?? 'CI wait timed out';
  await wakeForWaitResult({
    db: o.db, bot: o.bot, task: CI_WAIT_TASK, subject, sha: o.sha ?? null, ok: false, fingerprint: h(['timeout']), summary, send: o.send,
  });
  return { ok: false, summary };
}

export type TestWaitOpts = {
  db: DatabaseSync;
  bot: BoardBot;
  cmd: string[];
  worktree?: string;
  sha?: string | null;
  subject?: string;
  send?: (p: Record<string, unknown>) => Promise<boolean>;
};

export async function waitTest(o: TestWaitOpts): Promise<{ ok: boolean; summary: string }> {
  const subject = o.subject ?? h([o.cmd.join(' ')]).slice(0, 12);
  const r = spawnSync(o.cmd[0], o.cmd.slice(1), { cwd: o.worktree, encoding: 'utf8', env: process.env });
  const cur = testFingerprint(r);
  await wakeForWaitResult({
    db: o.db, bot: o.bot, task: TEST_WAIT_TASK, subject, sha: o.sha ?? null, ok: cur.ok, fingerprint: cur.fingerprint, summary: cur.summary, send: o.send,
  });
  return { ok: cur.ok, summary: cur.summary };
}