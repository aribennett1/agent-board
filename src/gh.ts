import { execFile } from 'node:child_process';
import { subprocessEvent } from './telemetry-board.ts';

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 200);

type Exec = { stdout: string; stderr: string; err: (Error & { code?: unknown; killed?: boolean }) | null };

/** The one execFile wrapper: runs gh (stdin from `input` when given) and records the subprocess event. Never rejects. */
function execGh(args: string[], caller: string, subcommand: string, input?: string): Promise<Exec> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = execFile('gh', args, { timeout: 60_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      subprocessEvent({ category: 'gh', startedAt, code: err ? (typeof err.code === 'number' ? err.code : null) : 0, outBytes: typeof stdout === 'string' ? Buffer.byteLength(stdout) : null, meta: { caller, subcommand } });
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), err });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** Runs `gh <args>` and returns stdout. Read-only callers only; rejects with the first line of stderr. */
export async function ghRun(args: string[], caller: string, subcommand: string): Promise<string> {
  const r = await execGh(args, caller, subcommand);
  if (r.err) throw new Error(String(r.stderr || r.err.message).split('\n')[0].slice(0, 200));
  return r.stdout;
}

/** A failed gh api call: the HTTP status when gh reported one, and the clipped error text (gh's stderr plus the API's JSON message). */
export class GhApiError extends Error {
  status: number | null;
  timedOut: boolean;
  constructor(message: string, status: number | null, timedOut = false) {
    super(message);
    this.status = status;
    this.timedOut = timedOut;
  }
}

/**
 * Runs `gh <args>` for a call that may write to GitHub (the board's own Post, src/review-auto-post.ts). A JSON request body
 * goes in through stdin (`--input -`), so its text is never on argv. Resolves with stdout; rejects with a GhApiError.
 * Nothing here logs the arguments, the input or stdout.
 */
export async function ghWrite(args: string[], caller: string, subcommand: string, input?: string): Promise<string> {
  const r = await execGh(args, caller, subcommand, input);
  if (!r.err) return r.stdout;
  const text = `${r.stderr}\n${r.stdout}`.trim().replace(/\s+/g, ' ').slice(0, 300) || r.err.message;
  const status = /\bHTTP (\d{3})\b/.exec(r.stderr)?.[1];
  throw new GhApiError(text, status ? Number(status) : null, !!r.err.killed);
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
