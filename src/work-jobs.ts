import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Background script runs for the work ledger (ops/pint-fix, dev-merge-loop.sh --merge-one, a conflict probe that never pushes a clean merge): they take minutes (clone setup, mini-CI, the
// box queue), so a pr-watch pass only starts one and reads its exit code on a later pass. One directory per run: out (stdout+stderr), rc.
export const WORK_JOBS_DIR = () => process.env.AB_WORK_JOBS_DIR || '/workspace/agent-board-data/work-jobs';
/** A run with no exit code after this long is treated as lost (box restarted mid-run). */
export const JOB_MAX_MS = 3 * 3_600_000;

export type Job = { dir: string; started_at: string; op: string; sha: string | null };
export type JobResult = { rc: number; out: string };
export type JobRunner = { start: (op: string, id: string, cmd: string, args: string[], at: string, sha: string | null) => Job | null; result: (job: Job, now: Date) => JobResult | 'running' | 'lost' };

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

export const defaultJobs: JobRunner = {
  start(op, id, cmd, args, at, sha) {
    const dir = join(WORK_JOBS_DIR(), `${slug(`${op}-${id}`)}-${Date.parse(at)}`);
    try {
      mkdirSync(dir, { recursive: true });
      const child = spawn('sh', ['-c', 'cd "$JOB_DIR" && "$@" >out 2>&1; echo $? >rc', 'work-job', cmd, ...args], { detached: true, stdio: 'ignore', env: { ...process.env, JOB_DIR: dir } });
      child.on('error', () => {});
      child.unref();
      return { dir, started_at: at, op, sha };
    } catch (e) {
      console.error(`work-jobs: could not start ${op} for ${id}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      return null;
    }
  },
  result(job, now) {
    const rc = join(job.dir, 'rc');
    if (existsSync(rc)) {
      const code = Number(readFileSync(rc, 'utf8').trim());
      let out = '';
      try { out = readFileSync(join(job.dir, 'out'), 'utf8').slice(-4000); } catch { /* none */ }
      return { rc: Number.isFinite(code) ? code : 1, out };
    }
    return now.getTime() - Date.parse(job.started_at) > JOB_MAX_MS ? 'lost' : 'running';
  },
};
