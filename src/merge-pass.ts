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
    const merged = git(dir, ['merge-tree', '--write-tree', p1, p2]);
    const auto = merged.out.split('\n')[0]?.trim() ?? '';
    if (!(merged.ok || merged.code === 1) || !/^[0-9a-f]{40,64}$/.test(auto)) return none('merge_tree', `git merge-tree failed for ${sha.slice(0, 7)}`);
    const tree = git(dir, ['rev-parse', sha + '^{tree}']).out.trim();
    if (!merged.ok || auto !== tree) {
      const names = git(dir, ['diff', '--name-only', auto, tree]);
      const diff = git(dir, ['diff', '--no-color', '--no-ext-diff', auto, tree]);
      if (!names.ok || !diff.ok) return none('diff', `git diff failed for ${sha.slice(0, 7)}`);
      for (const f of names.out.split('\n').filter(Boolean)) files.add(f);
      hunks += diff.out;
    }
    merges++;
    cur = p1;
    const rec = recordAt(cur);
    if (!rec) continue;
    if (rec.verdict !== 'approve') return none('records', `QA did not pass ${cur.slice(0, 7)}`);
    if (files.size) return { status: 'hand_resolved', from: cur, files: [...files], hunks: hunks.length > HUNKS_MAX ? hunks.slice(0, HUNKS_MAX) + '\n[cut: run git merge-tree --write-tree on the merge parents and diff it]' : hunks };
    return { status: 'passed', from: cur, merges };
  }
  return none('walk', `more than ${MAX_MERGES} merges since QA's pass`);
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
