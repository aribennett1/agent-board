// ab push-card (alias ab ready-push): get an authorized commit ready to push. No card is raised any more (spec sec. 5, Dec 10 2026):
// Eric's plan approval or decision already authorizes implementing, testing, committing and pushing within its scope, so a routine
// Push / Don't-push card is never asked. The steps, stopping at the first failure with one structured error:
//   0. worktree  HEAD is read once; uncommitted changes are refused (the checks must see exactly the commit that is pushed)
//   1. ci        eric-skills hooks/bin/ci in the worktree, with every skip variable removed (never PRE_PUSH_SKIP_RUNTIME)
//   2. stamp     ab stamp <group> <sha>, only after the checks passed (the board's record of the checked head)
//   3. auth      ab auth check --pr N: the active authorization that covers this PR (src/authorization.ts). None: no_authorization, exit 3
// On success it prints the authorization and the two commands that finish the push (write-approval --authorization, hooks/bin/push).
import { prGroupOf } from './card-builders.ts';
import { raiseError, type RaiseError } from './card-errors.ts';

export const PUSH_CARD_USAGE = 'usage: ab push-card --bot <name> --pr N [--repo R] [--worktree <path, default: the current directory>] [--base <ref>]  (no card is raised; prose on stdin is ignored)';
export const SKIP_ENVS = ['PRE_PUSH_SKIP_SLOW', 'PRE_PUSH_SKIP_RUNTIME', 'PRE_PUSH_SKIP_TESTS'] as const;

export type Exec = (cmd: string, args: string[], o?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; show?: boolean }) => { status: number | null; stdout: string; stderr: string };
export type PushCardOpts = { bot: string; pr: number; repo?: string; worktree: string; base?: string };
export type PushCardStep = 'worktree' | 'ci' | 'stamp' | 'auth';
export type PushCardResult =
  | { ok: true; sha: string; group: string; steps: PushCardStep[]; authorization: { id: string; scope: string; source_kind: string; source_id: string }; next: string[] }
  | { ok: false; exit: number; step: PushCardStep; errors: RaiseError[] };

const lastJson = (s: string): any => { try { return JSON.parse(s.trim().split('\n').filter(Boolean).pop() ?? ''); } catch { return null; } };

/**
 * Runs the steps in order (see the header) and stops at the first failure. `ab` is how to call this CLI again (node + bin/ab.mjs),
 * `ci` the path of hooks/bin/ci; `exec` does git and the board, so a test hands in a fake. Returns {ok: true, sha, group, steps,
 * authorization, next} where next is the write-approval and push commands to run, or {ok: false, exit, step, errors}: exit 2 for a
 * bad or dirty worktree or failed checks, ab stamp's exit status for a failed stamp, 3 when no authorization covers the PR.
 *
 * @no-example runs git, hooks/bin/ci and ab stamp through exec
 */
export function runPushCard(o: PushCardOpts, exec: Exec, cfg: { ab: string[]; ci: string; env?: NodeJS.ProcessEnv }): PushCardResult {
  const fail = (step: PushCardStep, exit: number, errors: RaiseError[]): PushCardResult => ({ ok: false, exit, step, errors });
  const git = (...a: string[]) => exec('git', ['-C', o.worktree, ...a]);
  const head = git('rev-parse', 'HEAD');
  const sha = head.stdout.trim();
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return fail('worktree', 2, [raiseError('push_card_dirty', `push-card: cannot read HEAD in ${o.worktree}; pass --worktree <the checkout that holds the commit>`)]);
  const dirty = git('status', '--porcelain', '--untracked-files=no').stdout.trim();
  if (dirty) return fail('worktree', 2, [raiseError('push_card_dirty', `push-card: ${o.worktree} has uncommitted changes (${dirty.split('\n').length} file(s)); commit them first, so the checks run on exactly the commit that is pushed`)]);
  const group = prGroupOf(o.pr, o.repo);
  const [bin, ...base] = cfg.ab;
  const steps: PushCardStep[] = [];

  const env = { ...(cfg.env ?? process.env) };
  for (const k of SKIP_ENVS) delete env[k];
  const ci = exec(cfg.ci, o.base ? ['--base', o.base] : [], { cwd: o.worktree, env, show: true });
  if (ci.status !== 0) return fail('ci', 2, [raiseError('push_card_ci_failed', `push-card: hooks/bin/ci failed in ${o.worktree} (exit ${ci.status ?? 'none'}) for ${sha.slice(0, 9)}; its output is above. Nothing was stamped`)]);
  steps.push('ci');

  const stamp = exec(bin, [...base, 'stamp', group, sha], { env: cfg.env });
  if (stamp.status !== 0) return fail('stamp', stamp.status ?? 2, [raiseError('push_card_stamp_failed', `push-card: ab stamp ${group} ${sha.slice(0, 9)} failed: ${stamp.stderr.trim().split('\n').pop() ?? 'no message'}. The checks passed`)]);
  steps.push('stamp');

  const auth = exec(bin, [...base, 'auth', 'check', '--pr', String(o.pr), ...(o.repo ? ['--repo', o.repo] : [])], { env: cfg.env });
  const a = lastJson(auth.stdout);
  if (auth.status !== 0 || !a?.authorization?.id) return fail('auth', 3, [raiseError('no_authorization', `push-card: no approved plan or decision covers ${group}. ${a?.hint ?? ''}`.trim())]);
  steps.push('auth');
  const id = String(a.authorization.id);
  return {
    ok: true, sha, group, steps, authorization: { id, scope: a.authorization.scope, source_kind: a.authorization.source_kind, source_id: a.authorization.source_id },
    // Both run in the worktree (write-approval and push act on its repo and HEAD).
    next: [`cd ${o.worktree} && /workspace/eric-skills/hooks/bin/write-approval --action push --sha ${sha} --pr ${o.pr} --authorization ${id}`, `cd ${o.worktree} && /workspace/eric-skills/hooks/bin/push -- origin HEAD`],
  };
}
