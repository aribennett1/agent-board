// One telemetry line per run of a deterministic workflow (docs/deterministic-workflows.md in eric-skills' plan, Eric Dec 23 2026):
// what ran, how it ended, how many bot wakes it saved, and whether a bot was still needed. The event_uid makes a repeated poll of the
// same head count once. Report: sql/reports/53-deterministic-workflows.sql.
import { emit } from './telemetry.ts';

export type WorkflowRun = { name: string; outcome: string; key: string; repo?: string; pr?: number; sha?: string; avoidedWakes?: number; needsBot?: boolean; step?: string; reason?: string };

export function workflowRun(r: WorkflowRun): void {
  try {
    emit({ event_uid: `workflow:${r.name}:${r.key}:${r.outcome}`, source: 'board_mutation', kind: `workflow.${r.name}`, outcome: r.outcome, workflow: r.name,
      repo: r.repo ?? null, pr: r.pr ?? null, sha: r.sha ?? null, metrics: { avoided_wakes: r.avoidedWakes ?? 0, needed_bot: r.needsBot ? 1 : 0 },
      meta: r.step || r.reason ? { step: r.step ?? null, reason: r.reason?.slice(0, 200) ?? null } : null });
  } catch { /* telemetry never blocks a workflow */ }
}
