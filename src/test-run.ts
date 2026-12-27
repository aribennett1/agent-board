import { resolve } from 'node:path';

/**
 * A test run: npm test (NODE_ENV=test, scripts/test.sh), node --test (NODE_TEST_CONTEXT, inherited by spawned CLI children) or vitest.
 * Dec 17 2026: cancelled-ci-runs.test.ts left out its grokSend stub, so escalateInfra fell back to Grok Bot's real webhook from the repo .env
 * and every npm test woke the real Grok Bot about rows-backend#61 "test" (run 888). Eric, 2:18 PM ET, card eggbot-bots-test-wake-isolation:
 * "Yes, isolate tests and drop non-feed infra events".
 *
 * @example
 * ```ts
 * import { isTestRun } from './test-run.ts'
 * assert.equal(isTestRun({ NODE_ENV: 'test' }), true)
 * assert.equal(isTestRun({ NODE_TEST_CONTEXT: 'child-v8' }), true)
 * assert.equal(isTestRun({}), false)
 * ```
 */
export const isTestRun = (env: NodeJS.ProcessEnv = process.env): boolean => env.NODE_ENV === 'test' || !!(env.NODE_TEST_CONTEXT || env.VITEST);

/** The live board DB; a test run never opens it (src/db.ts open). */
export const LIVE_BOARD_DB_PATH = '/workspace/agent-board-data/board.db';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const isLoopback = (url: string): boolean => { try { return LOOPBACK.has(new URL(url).hostname); } catch { return false; } };

/**
 * The default fetch for a wake webhook. Under a test run a POST to anything but a loopback stub server is a no-op that answers 200 without
 * touching the network, so no test can wake a real bot. A test that injects its own fetchImpl, or stands up a 127.0.0.1 server, still sees
 * real delivery. Outside a test run this is plain fetch.
 */
export function wakeFetch<F extends (url: string, init: any) => Promise<{ ok: boolean; status: number }>>(f: F = fetch as unknown as F, env: NodeJS.ProcessEnv = process.env): F {
  if (!isTestRun(env)) return f;
  return (async (url: string, init: any) => (isLoopback(url) ? f(url, init) : { ok: true, status: 200 })) as unknown as F;
}

/** Under a test run, opening the live board DB is a bug: tests use :memory: or a temp file. */
export function assertNotLiveDb(path: string, env: NodeJS.ProcessEnv = process.env): void {
  if (path && path !== ':memory:' && isTestRun(env) && resolve(path) === LIVE_BOARD_DB_PATH) {
    throw new Error('test run tried to open the live board DB ' + LIVE_BOARD_DB_PATH + '; use :memory: or a temp dir');
  }
}
