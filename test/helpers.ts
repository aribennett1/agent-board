import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { open } from '../src/db.ts';
import { BATCH_MS, runWake, type Sender, type Wake } from '../src/board.ts';

export const T0 = Date.parse('2026-11-26T10:00:00.000Z');

/** Fresh in-memory DB, fake clock, recording sender. Nothing is ever sent. */
export function env(start = T0) {
  const db = open(':memory:');
  let t = start;
  const sent: Wake[] = [];
  let sendOk: (w: Wake) => boolean = () => true;
  const send: Sender = (w) => (sent.push(w), sendOk(w));
  const clock = { now: () => new Date(t) };
  const e = {
    db, clock, sent,
    run: { ...clock, send },
    advance: (ms: number) => void (t += ms),
    failSends: (when: (w: Wake) => boolean = () => true) => void (sendOk = (w) => !when(w)),
    /** let the batch window pass, then run the wake step */
    settle: () => (e.advance(BATCH_MS + 1000), runWake(db, e.run).map((w) => w.bot)),
    cards: (kind?: string) => db.prepare('SELECT * FROM cards WHERE kind LIKE ? ORDER BY id').all(kind ?? '%') as { kind: string; body: string; task_id: string }[],
    task: (id: string) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as { state: string; cycle: number },
    wakes: () => db.prepare('SELECT * FROM wakes ORDER BY id').all() as Record<string, any>[],
  };
  return e;
}

/**
 * The environment for a child that runs bin/ab.mjs (or any CLI that writes telemetry): the test's own env with telemetry off, so a
 * test never writes the live telemetry.db however it was started. A test of telemetry itself passes its own TELEMETRY_DB and
 * AB_TELEMETRY_DISABLE: undefined to turn it back on.
 */
// What an engineer-prc-* decision card must show beside its prose (src/raise-core.ts prcContextError): the reviewer's comment quoted, and a Today: / Proposed: pair.
export const PRC_SHOWS = '\n\n> The reviewer asked about this.\n\nToday: it returns early. Proposed: keep it.';
// CURSOR_REQUEST_ID / CURSOR_CONVERSATION_ID are dropped so a test's ab calls are never a bot run whose reads are remembered (src/context-reads.ts); pass them in extra to test that.
export const abEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...process.env, CURSOR_REQUEST_ID: undefined, CURSOR_CONVERSATION_ID: undefined, AB_TELEMETRY_DISABLE: '1', ...extra });

/** Clears the one-correction strike state next to a temp board DB, for a test that checks many separate refusals one by one
 *  (the bound itself is tested in test/card-bot-required.test.ts: a third failing try in a row is terminal, exit 4). */
export const clearStrikes = (dbPath: string): void => rmSync(join(dirname(dbPath), 'lint-strikes'), { recursive: true, force: true });
