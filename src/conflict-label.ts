// "Merge Conflicts 😐" on a teammate PR QA tracks while GitHub says it conflicts (Eric's Dec 1 rule: label only, no comment; never on his own or
// taken-over PRs, eric-skills lessons/qa/merge-conflict-label.md; automated Dec 23 2026).
// EGG-DEC24-PM-2: the label kept coming back on #1963 while GitHub said MERGEABLE (QA removed it twice on Dec 24), because a single CONFLICTING poll
// labeled it, nothing ever took it off, and the "done" set lived in memory and reset on every restart. Now:
//   - the label goes on only after CONFLICT_POLLS CONFLICTING polls in a row (an UNKNOWN or MERGEABLE poll resets the streak);
//   - it comes off a teammate PR GitHub calls MERGEABLE (UNKNOWN is left alone: GitHub is still computing);
//   - the per-PR state lives in the board DB (conflict_label_state), so a restart neither forgets nor repeats.
// Both writes are ordinary board gh writes (ghRun, source conflict-label), so the GitHub-writes pause switch holds them and src/github-held.ts
// replays the exact args. A held or failed removal is also simply tried again on the next tick while the label is still there.
import type { DatabaseSync } from 'node:sqlite';
import { ghRun } from './gh.ts';
import { isHeldError } from './github-writes.ts';
import { AUTHOR, TAKEN_OVER_AUTHORS } from './pr-authors.ts';
import { workflowRun } from './workflow-log.ts';

export const CONFLICT_LABEL = 'Merge Conflicts 😐';
/** CONFLICTING polls in a row before the label goes on. */
export const CONFLICT_POLLS = 2;
export type ConflictPr = { number: number; sha: string; author: string; mergeable: string | null; labels: string[] };
export type AddLabel = (repo: string, n: number, label: string) => Promise<unknown>;
export type RemoveLabel = AddLabel;
export type LabelWriters = { add?: AddLabel; remove?: RemoveLabel };

const defaultAdd: AddLabel = (repo, n, label) => ghRun(['pr', 'edit', String(n), '--repo', repo, '--add-label', label], 'conflict-label', 'label');
const defaultRemove: RemoveLabel = (repo, n, label) => ghRun(['pr', 'edit', String(n), '--repo', repo, '--remove-label', label], 'conflict-label', 'unlabel');

/** streak: CONFLICTING polls in a row. labeled_sha: the head the label was put on (written or held) in this conflict episode; cleared by MERGEABLE. */
type State = { streak: number; labeled_sha: string | null };

export function migrateConflictLabel(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS conflict_label_state (repo TEXT NOT NULL, pr INTEGER NOT NULL, streak INTEGER NOT NULL DEFAULT 0, labeled_sha TEXT,
    updated_at TEXT NOT NULL, PRIMARY KEY (repo, pr))`);
}

// No board DB (a dry tool run): the state is kept for this process only.
const memory = new Map<string, State>();
const store = (db: DatabaseSync | null) => {
  if (!db) return {
    get: (repo: string, n: number): State => memory.get(repo + '#' + n) ?? { streak: 0, labeled_sha: null },
    set: (repo: string, n: number, s: State) => { memory.set(repo + '#' + n, s); },
  };
  migrateConflictLabel(db);
  return {
    get: (repo: string, n: number): State =>
      (db.prepare('SELECT streak, labeled_sha FROM conflict_label_state WHERE repo = ? AND pr = ?').get(repo, n) as State | undefined) ?? { streak: 0, labeled_sha: null },
    set: (repo: string, n: number, s: State) => {
      db.prepare(`INSERT INTO conflict_label_state (repo, pr, streak, labeled_sha, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repo, pr) DO UPDATE SET streak = excluded.streak, labeled_sha = excluded.labeled_sha, updated_at = excluded.updated_at`)
        .run(repo, n, s.streak, s.labeled_sha, new Date().toISOString());
    },
  };
};

/** A teammate PR: not Eric's own and not one he took over. Only these are ever labeled or unlabeled. */
export const isTeammatePr = (p: Pick<ConflictPr, 'author'>): boolean => !!p.author
  && ![AUTHOR, ...TAKEN_OVER_AUTHORS].some((a: string) => a.toLowerCase() === p.author.toLowerCase());
export const needsConflictLabel = (p: ConflictPr): boolean => p.mergeable === 'CONFLICTING' && isTeammatePr(p) && !p.labels.includes(CONFLICT_LABEL);
export const needsConflictUnlabel = (p: ConflictPr): boolean => p.mergeable === 'MERGEABLE' && isTeammatePr(p) && p.labels.includes(CONFLICT_LABEL);

const errLine = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 200);

/** One poll of the PRs: adds the label where it is owed, removes it where GitHub says MERGEABLE. Returns the PR numbers written or held. */
export async function labelConflicts(db: DatabaseSync | null, repo: string, prs: ConflictPr[], w: LabelWriters = {}): Promise<{ labeled: number[]; unlabeled: number[] }> {
  const add = w.add ?? defaultAdd, remove = w.remove ?? defaultRemove;
  const st = store(db);
  const out = { labeled: [] as number[], unlabeled: [] as number[] };
  for (const p of prs) {
    if (!isTeammatePr(p)) continue;
    const s = st.get(repo, p.number);
    if (p.mergeable !== 'CONFLICTING') {
      // UNKNOWN: GitHub is still computing; the streak restarts but the label stays as it is. MERGEABLE also ends the conflict episode.
      const next: State = { streak: 0, labeled_sha: p.mergeable === 'MERGEABLE' ? null : s.labeled_sha };
      if (next.streak !== s.streak || next.labeled_sha !== s.labeled_sha) st.set(repo, p.number, next);
      if (!needsConflictUnlabel(p)) continue;
      let outcome = 'unlabeled';
      try { await remove(repo, p.number, CONFLICT_LABEL); } catch (e) {
        if (!isHeldError(e)) { console.error(`conflict-label: #${p.number} not unlabeled, retrying next tick: ${errLine(e)}`); continue; }
        outcome = 'unlabel_held';
      }
      out.unlabeled.push(p.number);
      workflowRun({ name: 'conflict_label', outcome, key: `${repo}#${p.number}@${p.sha}:${new Date().toISOString()}`, repo, pr: p.number, sha: p.sha, avoidedWakes: 0 });
      continue;
    }
    const streak = s.streak + 1;
    // Labeled (or held) on this head already in this episode: a person who took it off meanwhile is not overruled, and a held add is not repeated.
    if (streak < CONFLICT_POLLS || !needsConflictLabel(p) || s.labeled_sha === p.sha) { st.set(repo, p.number, { ...s, streak }); continue; }
    let outcome = 'labeled';
    try { await add(repo, p.number, CONFLICT_LABEL); } catch (e) {
      if (!isHeldError(e)) { st.set(repo, p.number, { ...s, streak }); console.error(`conflict-label: #${p.number} not labeled, retrying next tick: ${errLine(e)}`); continue; }
      outcome = 'held';
    }
    st.set(repo, p.number, { streak, labeled_sha: p.sha });
    out.labeled.push(p.number);
    workflowRun({ name: 'conflict_label', outcome, key: `${repo}#${p.number}@${p.sha}:${new Date().toISOString()}`, repo, pr: p.number, sha: p.sha, avoidedWakes: 0 });
  }
  return out;
}
