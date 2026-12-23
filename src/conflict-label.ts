// "Merge Conflicts 😐" on a teammate PR QA tracks, the moment GitHub says it conflicts (Eric's Dec 1 rule: label only, no comment; never on
// his own or taken-over PRs, eric-skills lessons/qa/merge-conflict-label.md; automated Dec 23 2026). Adds that one label and removes nothing.
// The write is an ordinary board gh write, so the GitHub-writes pause switch holds it and src/github-held.ts replays it.
import { ghRun } from './gh.ts';
import { isHeldError } from './github-writes.ts';
import { AUTHOR, TAKEN_OVER_AUTHORS } from './pr-authors.ts';
import { workflowRun } from './workflow-log.ts';

export const CONFLICT_LABEL = 'Merge Conflicts 😐';
export type ConflictPr = { number: number; sha: string; author: string; mergeable: string | null; labels: string[] };
export type AddLabel = (repo: string, n: number, label: string) => Promise<unknown>;

const defaultAdd: AddLabel = (repo, n, label) => ghRun(['pr', 'edit', String(n), '--repo', repo, '--add-label', label], 'conflict-label', 'label');
const done = new Set<string>();

export const needsConflictLabel = (p: ConflictPr): boolean => p.mergeable === 'CONFLICTING' && !!p.author
  && ![AUTHOR, ...TAKEN_OVER_AUTHORS].some((a: string) => a.toLowerCase() === p.author.toLowerCase()) && !p.labels.includes(CONFLICT_LABEL);

/** Adds the label where it is owed. Returns the PR numbers written or held. */
export async function labelConflicts(repo: string, prs: ConflictPr[], add: AddLabel = defaultAdd): Promise<number[]> {
  const out: number[] = [];
  for (const p of prs.filter(needsConflictLabel)) {
    const key = `${repo}#${p.number}@${p.sha}`;
    if (done.has(key)) continue;
    let outcome = 'labeled';
    try { await add(repo, p.number, CONFLICT_LABEL); } catch (e) {
      if (!isHeldError(e)) { console.error(`conflict-label: #${p.number} not labeled, retrying next tick: ${String((e as Error)?.message ?? e).slice(0, 200)}`); continue; }
      outcome = 'held';
    }
    done.add(key);
    out.push(p.number);
    workflowRun({ name: 'conflict_label', outcome, key, repo, pr: p.number, sha: p.sha, avoidedWakes: 0 });
  }
  return out;
}
