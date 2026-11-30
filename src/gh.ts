import { execFile } from 'node:child_process';
import { subprocessEvent } from './telemetry-board.ts';

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 200);

/** Runs `gh <args>` and returns stdout. Read-only callers only; rejects with the first line of stderr. */
export function ghRun(args: string[], caller: string, subcommand: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    execFile('gh', args, { timeout: 60_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      subprocessEvent({ category: 'gh', startedAt, code: err ? (typeof err.code === 'number' ? err.code : null) : 0, outBytes: typeof stdout === 'string' ? Buffer.byteLength(stdout) : null, meta: { caller, subcommand } });
      if (err) return reject(new Error(String(stderr || err.message).split('\n')[0].slice(0, 200)));
      resolve(stdout);
    });
  });
}

/** Runs `tick` now and every everyMs; overlapping runs are skipped and a failed run is logged. Returns a stop function. */
export function startPoller(name: string, tick: () => Promise<unknown>, everyMs: number): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch (e) {
      console.error(`${name} pass failed: ${errText(e)}`);
    } finally {
      running = false;
    }
  };
  const t = setInterval(run, everyMs);
  t.unref?.();
  void run();
  return () => clearInterval(t);
}
