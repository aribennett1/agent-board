// ab push-card: the one way a bot asks Eric to push a commit. Three steps that used to be three commands a bot could skip or reorder
// (Engineer put up push cards before its checks ran: refused as unstamped_commit three more times, #2036 and #2323, Dec 10 2026 2 PM ET):
//   0. build   ab build push on the prose, no write: a bad card is found in seconds, not after the checks
//   1. ci      eric-skills hooks/bin/ci in the worktree, with every skip variable removed (never PRE_PUSH_SKIP_RUNTIME)
//   2. stamp   ab stamp <group> <sha>, only after the checks passed
//   3. raise   ab build push --raise on the same sha
// It stops at the first failure with one structured error and the board untouched by anything after it. The commit is HEAD of the worktree, read
// once, and a worktree with uncommitted changes is refused (the checks must have seen exactly the commit the card names).
import { prGroupOf } from './card-builders.ts';
import { raiseError, type RaiseError } from './card-errors.ts';

export const PUSH_CARD_USAGE = 'usage: ab push-card --bot <name> --pr N [--repo R] [--worktree <path, default: the current directory>] [--base <ref>] [--priority p] [--id id] [--topic words] < prose.json';
export const SKIP_ENVS = ['PRE_PUSH_SKIP_SLOW', 'PRE_PUSH_SKIP_RUNTIME', 'PRE_PUSH_SKIP_TESTS'] as const;

export type Exec = (cmd: string, args: string[], o?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; show?: boolean }) => { status: number | null; stdout: string; stderr: string };
export type PushCardOpts = { bot: string; pr: number; repo?: string; worktree: string; base?: string; priority?: string; id?: string; topic?: string; prose: string };
export type PushCardStep = 'worktree' | 'build' | 'ci' | 'stamp' | 'raise';
export type PushCardResult =
  | { ok: true; sha: string; group: string; steps: PushCardStep[]; raised: unknown; raiseStderr: string }
  | { ok: false; exit: number; step: PushCardStep; errors: RaiseError[] };

/** The structured errors a child ab printed on stdout (its last JSON line), else one built from its stderr. */
function childErrors(code: string, out: { stdout: string; stderr: string }): RaiseError[] {
  const last = out.stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  try { const j = JSON.parse(last); if (Array.isArray(j?.errors) && j.errors.length) return j.errors; if (j?.error) return [j.error]; } catch { /* not JSON */ }
  return [raiseError(code, out.stderr.trim().split('\n').pop() ?? `${code} failed`)];
}

/** The card the raise step printed, or its raw text. */
const raisedOf = (stdout: string): unknown => { try { return JSON.parse(stdout.trim().split('\n').pop() ?? ''); } catch { return stdout.trim() || null; } };

/**
 * Runs the steps in order. `ab` is how to call this CLI again (node + bin/ab.mjs), `ci` the path of hooks/bin/ci. Nothing here knows git or the board:
 * `exec` does, so a test hands in a fake.
 */
export function runPushCard(o: PushCardOpts, exec: Exec, cfg: { ab: string[]; ci: string; env?: NodeJS.ProcessEnv }): PushCardResult {
  const fail = (step: PushCardStep, exit: number, errors: RaiseError[]): PushCardResult => ({ ok: false, exit, step, errors });
  const git = (...a: string[]) => exec('git', ['-C', o.worktree, ...a]);
  const head = git('rev-parse', 'HEAD');
  const sha = head.stdout.trim();
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return fail('worktree', 2, [raiseError('push_card_dirty', `push-card: cannot read HEAD in ${o.worktree}; pass --worktree <the checkout that holds the commit>`)]);
  const dirty = git('status', '--porcelain', '--untracked-files=no').stdout.trim();
  if (dirty) return fail('worktree', 2, [raiseError('push_card_dirty', `push-card: ${o.worktree} has uncommitted changes (${dirty.split('\n').length} file(s)); commit them first, so the checks run on exactly the commit the card names`)]);
  const group = prGroupOf(o.pr, o.repo);
  const [bin, ...base] = cfg.ab;
  const build = (raise: boolean) => exec(bin, [...base, 'build', 'push', '--bot', o.bot, '--pr', String(o.pr), '--sha', sha, ...(o.repo ? ['--repo', o.repo] : []), ...(o.priority ? ['--priority', o.priority] : []),
    ...(o.id ? ['--id', o.id] : []), ...(o.topic ? ['--topic', o.topic] : []), ...(raise ? ['--raise'] : [])], { input: o.prose, env: cfg.env });
  const steps: PushCardStep[] = [];

  const dry = build(false);
  if (dry.status !== 0) return fail('build', dry.status ?? 2, childErrors('usage_build', dry));
  steps.push('build');

  const env = { ...(cfg.env ?? process.env) };
  for (const k of SKIP_ENVS) delete env[k];
  const ci = exec(cfg.ci, o.base ? ['--base', o.base] : [], { cwd: o.worktree, env, show: true });
  if (ci.status !== 0) return fail('ci', 2, [raiseError('push_card_ci_failed', `push-card: hooks/bin/ci failed in ${o.worktree} (exit ${ci.status ?? 'none'}) for ${sha.slice(0, 9)}; its output is above. Nothing was stamped or raised`)]);
  steps.push('ci');

  const stamp = exec(bin, [...base, 'stamp', group, sha], { env: cfg.env });
  if (stamp.status !== 0) return fail('stamp', stamp.status ?? 2, [raiseError('push_card_stamp_failed', `push-card: ab stamp ${group} ${sha.slice(0, 9)} failed: ${stamp.stderr.trim().split('\n').pop() ?? 'no message'}. The checks passed; nothing was raised`)]);
  steps.push('stamp');

  const raise = build(true);
  if (raise.status !== 0) return fail('raise', raise.status ?? 2, childErrors('usage_build', raise));
  steps.push('raise');
  return { ok: true, sha, group, steps, raised: raisedOf(raise.stdout), raiseStderr: raise.stderr };
}
