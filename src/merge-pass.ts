// QA auto-pass for merge-only pushes (Eric, Dec 23 2026: "Let's implement all of that"). When QA passed a head and everything after it
// is a merge of the PR's base (dev or the stack parent) whose tree equals `git merge-tree --write-tree p1 p2`, the pass is recorded at
// the new head through the same store as `ab qa-record --pass`, and QA is not woken. A hand-resolved merge is returned with the files
// and hunks that differ from the clean merge, for a delta-only review. Any doubt means no pass: the normal QA flow stays in charge.
import { execFileSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { recordActivity } from './activity.ts';
import { qaRecordsOf } from './feed.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';
import { parseQaShort, saveQaRecord, type QaRecord } from './qa-record.ts';
import { openTelemetryDb, telemetryDisabled } from './telemetry.ts';
import { workflowRun } from './workflow-log.ts';

export type MergePass =
  | { status: 'recorded' }
  | { status: 'passed'; from: string; merges: number }
  | { status: 'hand_resolved'; from: string; files: string[]; hunks: string }
  | { status: 'none'; step: string; reason: string };

export type MergePassInput = { repo: string; pr: number; base: string; head: string };
export type MergePassFn = (db: DatabaseSync | null, p: MergePassInput) => MergePass;
export type MergePassDeps = { repoDir?: string; records?: (repoFull: string, pr: number) => { sha: string; verdict?: string | null; at?: string }[]; save?: (r: QaRecord) => void; fetch?: () => void };

const MAX_MERGES = 20;
const HUNKS_MAX = 3000;
const BOT = 'board';

function git(dir: string, args: string[]): { ok: boolean; code: number; out: string } {
  try {
    return { ok: true, code: 0, out: execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }) };
  } catch (e: any) {
    return { ok: false, code: Number(e?.status ?? -1), out: typeof e?.stdout === 'string' ? e.stdout : '' };
  }
}

/** One merge commit against its clean merge (`git merge-tree --write-tree p1 p2`): the files that conflicted, the files whose committed content differs from the clean merge, and that diff. */
type MergeDiff = { conflicted: string[]; differs: string[]; hunks: string } | { error: 'merge_tree' | 'diff'; reason: string };
function mergeDiff(dir: string, sha: string, p1: string, p2: string): MergeDiff {
  const merged = git(dir, ['merge-tree', '--write-tree', '--name-only', '--no-messages', p1, p2]);
  const lines = merged.out.split('\n');
  const auto = lines[0]?.trim() ?? '';
  if (!(merged.ok || merged.code === 1) || !/^[0-9a-f]{40,64}$/.test(auto)) return { error: 'merge_tree', reason: `git merge-tree failed for ${sha.slice(0, 7)}` };
  const conflicted = merged.ok ? [] : lines.slice(1).map((l) => l.trim()).filter(Boolean);
  const tree = git(dir, ['rev-parse', sha + '^{tree}']).out.trim();
  if (merged.ok && auto === tree) return { conflicted, differs: [], hunks: '' };
  const names = git(dir, ['diff', '--name-only', auto, tree]);
  const diff = git(dir, ['diff', '--no-color', '--no-ext-diff', auto, tree]);
  if (!names.ok || !diff.ok) return { error: 'diff', reason: `git diff failed for ${sha.slice(0, 7)}` };
  return { conflicted, differs: names.out.split('\n').filter(Boolean), hunks: diff.out };
}

const cutHunks = (hunks: string) => (hunks.length > HUNKS_MAX ? hunks.slice(0, HUNKS_MAX) + '\n[cut: run git merge-tree --write-tree on the merge parents and diff it]' : hunks);

/** Pure check of one head against QA's records; records nothing. */
export function checkMergePass(p: MergePassInput, deps: MergePassDeps = {}): MergePass {
  const dir = deps.repoDir ?? (process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR);
  const none = (step: string, reason: string): MergePass => ({ status: 'none', step, reason });
  if (!p.base || /[\s^~:]/.test(p.base) || p.base.startsWith('-') || !/^[0-9a-f]{7,40}$/i.test(p.head)) return none('input', 'unknown base or head');
  const records = (deps.records ?? qaRecordsOf)(p.repo, p.pr).filter((r) => r.sha);
  if (!records.length) return none('records', 'QA has no record on this PR');
  const recordAt = (sha: string) => records.filter((r) => sha.startsWith(r.sha)).sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))[0];
  if (recordAt(p.head)) return { status: 'recorded' };

  let fetched = false;
  const fetch = () => {
    if (fetched) return false;
    fetched = true;
    if (deps.fetch) deps.fetch();
    else git(dir, ['fetch', '-q', '--no-tags', 'origin', `refs/pull/${p.pr}/head`, ...[...new Set([p.base, 'dev'])].map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`)]);
    return true;
  };
  const known = (rev: string) => git(dir, ['cat-file', '-e', rev + '^{commit}']).ok;
  if (!known(p.head)) fetch();
  if (!known(p.head)) return none('fetch', 'head commit is not in the local clone');
  const onBase = (sha: string) => [p.base, 'dev'].some((b) => git(dir, ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${b}`]).ok);

  let cur = p.head;
  let merges = 0;
  const files = new Set<string>();
  let hunks = '';
  while (merges < MAX_MERGES) {
    const line = git(dir, ['rev-list', '--parents', '-n', '1', cur]).out.trim().split(' ');
    if (line.length !== 3) return none('walk', `${cur.slice(0, 7)} is not a merge commit`);
    const [sha, p1, p2] = line;
    if (!onBase(p2) && !(fetch() && onBase(p2))) return none('walk', `${sha.slice(0, 7)} merges something other than ${p.base}`);
    const d = mergeDiff(dir, sha, p1, p2);
    if ('error' in d) return none(d.error, d.reason);
    for (const f of d.differs) files.add(f);
    hunks += d.hunks;
    merges++;
    cur = p1;
    const rec = recordAt(cur);
    if (!rec) continue;
    if (rec.verdict !== 'approve') return none('records', `QA did not pass ${cur.slice(0, 7)}`);
    if (files.size) return { status: 'hand_resolved', from: cur, files: [...files], hunks: cutHunks(hunks) };
    return { status: 'passed', from: cur, merges };
  }
  return none('walk', `more than ${MAX_MERGES} merges since QA's pass`);
}

// ---------- base-merge-only pushes, whatever QA's last verdict (card eggbot-bots-wasted-wakes-summaries-devmerge, Eric, Dec 30 2026 10:21 AM ET) ----------
// QA re-reviewed #1942 in full after each "Merge dev" (4670e1d, 8690be0, 6d68934: "FAIL, unchanged. The push is only a merge from dev"), because
// checkMergePass only helps when QA's earlier record is an approve. checkBaseMergePush decides from the commits prev..head alone (prev = the head QA
// was last handed): every first-parent step must be a two-parent merge whose other parent is on the base (dev or the stack parent), so no commit of
// the PR's own lands in between. Then each merge is compared with its clean merge:
// - identical for all: clean (QA is not woken);
// - differing only in a small set tied to the merge: light (merge_delta: just those files and hunks). Small set = at most LIGHT_EXTRA_MAX files
//   outside that merge's conflicted files. On the real merges: 6d68934 0 extra, 4670e1d 2, 8690be0 1, 02b332d 1, 46e3542 1, 9d5259f 3 (no
//   conflicts at all) -> light; #2846 ecdd113 (stack parent merge, 18 conflicted, 41 differing) 23 extra -> full: QA found a new c2 in those hand edits;
// - anything else, or any doubt (unknown commit, a non-merge, another branch merged, git failing): full, as before.

/** One commit as checkBaseMergePush reads it. `on_base`: the second parent is on the PR's base branch (or dev). */
export type MergeFacts = { sha: string; parents: string[]; on_base: boolean; conflicted: string[]; differs: string[]; hunks?: string };
export type BaseMergePush =
  | { status: 'clean'; from: string; merges: number }
  | { status: 'light'; from: string; merges: number; files: string[]; conflicted: string[]; extra: string[]; hunks: string }
  | { status: 'full'; step: string; reason: string };
export type BaseMergeInput = MergePassInput & { prev: string | null };
export type BaseMergeFn = (p: BaseMergeInput) => BaseMergePush;
/** A merge whose committed tree differs from its clean merge in more files than this outside its conflicts is real work: full re-review. */
export const LIGHT_EXTRA_MAX = 5;

/**
 * The decision over the commits prev..head, from per-commit facts (null = unknown commit). Pure.
 *
 * @example
 * ```ts
 * import { classifyBaseMergePush } from './merge-pass.ts'
 * const m1 = { sha: 'aaaaaaa1', parents: ['bbbbbbb0', 'ddddddd1'], on_base: true, conflicted: ['a.php'], differs: ['a.php', 'b.php'] }
 * const r = classifyBaseMergePush('bbbbbbb0', 'aaaaaaa1', (s) => (s === m1.sha ? m1 : null))
 * assert.equal(r.status, 'light')
 * assert.deepEqual(r.status === 'light' ? r.extra : null, ['b.php'])
 * assert.equal(classifyBaseMergePush('bbbbbbb0', 'ccccccc9', () => null).status, 'full')
 * ```
 */
export function classifyBaseMergePush(prev: string, head: string, facts: (sha: string) => MergeFacts | null): BaseMergePush {
  const full = (step: string, reason: string): BaseMergePush => ({ status: 'full', step, reason });
  const same = (a: string, b: string) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
  if (same(prev, head)) return full('input', 'no new commits');
  const files = new Set<string>(), conflicted = new Set<string>(), extra = new Set<string>();
  let hunks = '';
  let cur = head;
  for (let merges = 0; merges < MAX_MERGES; ) {
    const f = facts(cur);
    if (!f) return full('walk', `${cur.slice(0, 7)} is not a commit git knows`);
    if (f.parents.length !== 2) return full('walk', `${cur.slice(0, 7)} is not a merge commit: a commit of the PR's own`);
    if (!f.on_base) return full('walk', `${cur.slice(0, 7)} merges something other than the base`);
    const own = f.differs.filter((x) => !f.conflicted.includes(x));
    if (own.length > LIGHT_EXTRA_MAX) return full('hand_edits', `${cur.slice(0, 7)} differs from its clean merge in ${own.length} files outside its ${f.conflicted.length} conflicted ones`);
    for (const x of f.differs) files.add(x);
    for (const x of f.conflicted) if (f.differs.includes(x)) conflicted.add(x);
    for (const x of own) extra.add(x);
    hunks += f.hunks ?? '';
    merges++;
    cur = f.parents[0];
    if (same(cur, prev)) {
      if (!files.size) return { status: 'clean', from: prev, merges };
      return { status: 'light', from: prev, merges, files: [...files], conflicted: [...conflicted], extra: [...extra], hunks: cutHunks(hunks) };
    }
  }
  return full('walk', `more than ${MAX_MERGES} merges since ${prev.slice(0, 7)}, or ${prev.slice(0, 7)} is not on the first-parent line`);
}

/** Facts for one commit from the local clone: its parents, whether the second parent is on `base` (or dev), and its diff to the clean merge. */
function gitMergeFacts(dir: string, sha: string, onBase: (rev: string) => boolean): MergeFacts | null {
  const line = git(dir, ['rev-list', '--parents', '-n', '1', sha]);
  if (!line.ok) return null;
  const [self, ...parents] = line.out.trim().split(' ');
  if (!self) return null;
  if (parents.length !== 2) return { sha: self, parents, on_base: false, conflicted: [], differs: [] };
  if (!onBase(parents[1])) return { sha: self, parents, on_base: false, conflicted: [], differs: [] };
  const d = mergeDiff(dir, self, parents[0], parents[1]);
  if ('error' in d) return null;
  return { sha: self, parents, on_base: true, ...d };
}

/**
 * checkBaseMergePush: is the push prev..head only merges of the PR's base, and how far does each differ from its clean merge (classifyBaseMergePush).
 * Reads the local rows-backend clone (fetching the PR head and base once when a commit is missing). Never throws: any doubt is full.
 * @no-example reads a git clone; covered by test/dev-merge-rereview.test.ts on temp repos and the real #1942 / #2846 merges
 */
export function checkBaseMergePush(p: BaseMergeInput, deps: Pick<MergePassDeps, 'repoDir' | 'fetch'> & { facts?: (sha: string) => MergeFacts | null } = {}): BaseMergePush {
  try {
    const full = (step: string, reason: string): BaseMergePush => ({ status: 'full', step, reason });
    if (!p.prev || !/^[0-9a-f]{7,40}$/i.test(p.prev)) return full('input', 'no earlier head to compare with');
    if (!p.base || /[\s^~:]/.test(p.base) || p.base.startsWith('-') || !/^[0-9a-f]{7,40}$/i.test(p.head)) return full('input', 'unknown base or head');
    if (deps.facts) return classifyBaseMergePush(p.prev, p.head, deps.facts);
    const dir = deps.repoDir ?? (process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR);
    let fetched = false;
    const fetch = () => {
      if (fetched) return false;
      fetched = true;
      if (deps.fetch) deps.fetch();
      else git(dir, ['fetch', '-q', '--no-tags', 'origin', `refs/pull/${p.pr}/head`, ...[...new Set([p.base, 'dev'])].map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`)]);
      return true;
    };
    const known = (rev: string) => git(dir, ['cat-file', '-e', rev + '^{commit}']).ok;
    if (!known(p.head) || !known(p.prev)) fetch();
    if (!known(p.head) || !known(p.prev)) return full('fetch', 'head or earlier head is not in the local clone');
    const onBaseNow = (sha: string) => [p.base, 'dev'].some((b) => git(dir, ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${b}`]).ok);
    const onBase = (sha: string) => onBaseNow(sha) || (fetch() && onBaseNow(sha));
    return classifyBaseMergePush(p.prev, p.head, (sha) => gitMergeFacts(dir, sha, onBase));
  } catch (e: any) {
    return { status: 'full', step: 'error', reason: String(e?.message ?? e).split('\n')[0].slice(0, 200) };
  }
}

/** checkMergePass, and on `passed` the record itself, one activity row and the workflow telemetry. Never throws. */
export function autoPassMergeOnly(db: DatabaseSync | null, p: MergePassInput, deps: MergePassDeps = {}): MergePass {
  try {
    if (!/(^|\/)rows-backend$/.test(p.repo) || (!deps.save && telemetryDisabled())) return { status: 'none', step: 'scope', reason: 'not tracked here' };
    const r = checkMergePass(p, deps);
    const run = { name: 'qa_merge_pass', key: `${p.repo}#${p.pr}@${p.head}`, repo: p.repo, pr: p.pr, sha: p.head };
    if (r.status === 'hand_resolved') workflowRun({ ...run, outcome: 'hand_resolved', needsBot: true, step: 'compare', reason: r.files.join(', ') });
    if (r.status !== 'passed') return r;
    const rec = parseQaShort(`${p.repo.includes('/') ? p.repo : 'ROWSHR/' + p.repo}#${p.pr}`, p.head, true, `automatic merge-only pass: only clean merges of ${p.base.slice(0, 60)} since ${r.from.slice(0, 7)}`);
    if (!rec.ok) return { status: 'none', step: 'record', reason: rec.error };
    if (deps.save) deps.save(rec.value);
    else {
      const t = openTelemetryDb();
      try { saveQaRecord(t, rec.value, BOT); } finally { t.close(); }
    }
    workflowRun({ ...run, outcome: 'passed', avoidedWakes: 1 });
    if (db) recordActivity(db, { bot: BOT, kind: 'qa_auto_pass', category: 'qa_review', itemKey: `rows-backend#${p.pr}`, source: 'script',
      text: `QA pass recorded at ${p.head.slice(0, 7)}: only clean merges of ${p.base} since the passed ${r.from.slice(0, 7)}. QA not woken.` });
    return r;
  } catch (e: any) {
    return { status: 'none', step: 'error', reason: String(e?.message ?? e).split('\n')[0].slice(0, 200) };
  }
}
