// No-op review pushes (Eric, Dec 24 2026 5:21 PM ET: "Skip the no-op review-push wakes to QA"). 40 of 44 pr.review_push wakes to QA in a
// week ended with no review, card, draft or handoff change. Before review-push-watch wakes QA for a new head, this says whether QA would
// have nothing new to read there. It decides only from exact git trees in the local rows-backend clone and QA's own records:
// - qa_recorded:  QA already has a record at this exact head (another wake, e.g. pr-ready, reviewed it).
// - same_tree:    the new head's tree is the tree QA was last handed (prev): an amend, a reword or a re-push.
// - rebase_only:  the PR merged onto the current base tip gives the same tree at prev and at the new head (a rebase or a clean base merge).
// - qa_passed_tree: the same, against a head QA approved (an older pass at an equivalent tree).
// - non_code:     the PR's code merged onto the base tip differs from prev's only in files that are not app or test code (docs, markdown).
// Anything git can't say (unknown commit, conflicting merge, failed command) is null: QA is woken. Never throws.
import { execFileSync } from 'node:child_process';
import { qaRecordsOf } from './feed.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';

export type NoopReason = 'qa_recorded' | 'same_tree' | 'rebase_only' | 'qa_passed_tree' | 'non_code';
export type NoopInput = { repo: string; pr: number; base: string; prev: string | null; head: string };
export type NoopResult = { reason: NoopReason; from: string | null; files?: string[] } | null;
export type NoopFn = (p: NoopInput) => NoopResult;
export type NoopDeps = { repoDir?: string; records?: (repoFull: string, pr: number) => { sha: string; verdict?: string | null; at?: string }[]; fetch?: () => void };

const SHA = /^[0-9a-f]{7,40}$/i;
// Directories whose every file is app, config or test code for the Laravel app, whatever the extension (Markdown mail templates live in resources/).
const CODE_DIRS = /^(app|bootstrap|config|database|lang|public|resources|routes|storage|tests|src|lib|\.github\/workflows)\//;
const DOC_FILE = /\.(md|markdown|rst|adoc)$/i;
const DOC_DIR = /^(docs?|\.claude|\.cursor)\//;
const META_FILE = /^(LICENSE|CODEOWNERS|\.gitignore|\.gitattributes|\.editorconfig|\.github\/CODEOWNERS|\.github\/pull_request_template\.md)$/;

/** True only for a path that is surely not app or test code. Anything else, including an unknown extension, is code. */
export function isNonCodePath(path: string): boolean {
  if (!path || CODE_DIRS.test(path)) return false;
  return DOC_DIR.test(path) || DOC_FILE.test(path) || META_FILE.test(path);
}

function git(dir: string, args: string[]): { ok: boolean; code: number; out: string } {
  try {
    return { ok: true, code: 0, out: execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }) };
  } catch (e: any) {
    return { ok: false, code: Number(e?.status ?? -1), out: typeof e?.stdout === 'string' ? e.stdout : '' };
  }
}

/** Why waking QA for this push would be a no-op, or null when QA should be woken (the default whenever anything is unsure). */
export function noopReviewPush(p: NoopInput, deps: NoopDeps = {}): NoopResult {
  try {
    const dir = deps.repoDir ?? (process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR);
    if (!p.base || /[\s^~:]/.test(p.base) || p.base.startsWith('-') || !SHA.test(p.head) || (p.prev && !SHA.test(p.prev))) return null;
    const records = (deps.records ?? qaRecordsOf)(p.repo, p.pr).filter((r) => r.sha && SHA.test(r.sha));
    if (records.some((r) => p.head.toLowerCase().startsWith(r.sha.toLowerCase()))) return { reason: 'qa_recorded', from: p.head };

    const known = (rev: string) => git(dir, ['cat-file', '-e', rev + '^{commit}']).ok;
    const tipRef = `refs/remotes/origin/${p.base}`;
    if (!known(p.head) || !known(tipRef)) {
      if (deps.fetch) deps.fetch();
      else git(dir, ['fetch', '-q', '--no-tags', 'origin', `refs/pull/${p.pr}/head`, `+refs/heads/${p.base}:${tipRef}`]);
    }
    if (!known(p.head) || !known(tipRef)) return null;
    const treeOf = (rev: string) => { const r = git(dir, ['rev-parse', '--verify', '--quiet', rev + '^{tree}']); return r.ok ? r.out.trim() : null; };
    const headTree = treeOf(p.head);
    if (!headTree) return null;
    if (p.prev && known(p.prev) && treeOf(p.prev) === headTree) return { reason: 'same_tree', from: p.prev };

    // The PR as it would land now: merged onto the current base tip. A conflict (exit 1) or any other failure is no tree: unsure.
    const tip = git(dir, ['rev-parse', tipRef]).out.trim();
    const landed = new Map<string, string | null>();
    const landedTree = (sha: string): string | null => {
      if (landed.has(sha)) return landed.get(sha)!;
      let t: string | null = null;
      if (known(sha)) {
        const m = git(dir, ['merge-tree', '--write-tree', tip, sha]);
        const first = m.out.split('\n')[0]?.trim() ?? '';
        if (m.ok && /^[0-9a-f]{40,64}$/.test(first)) t = first;
      }
      landed.set(sha, t);
      return t;
    };
    const mine = landedTree(p.head);
    if (!mine) return null;
    if (p.prev && landedTree(p.prev) === mine) return { reason: 'rebase_only', from: p.prev };
    const passed = records.filter((r) => r.verdict === 'approve').sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
    for (const r of passed.slice(0, 10)) {
      const full = git(dir, ['rev-parse', '--verify', '--quiet', r.sha + '^{commit}']);
      if (full.ok && landedTree(full.out.trim()) === mine) return { reason: 'qa_passed_tree', from: full.out.trim() };
    }
    if (p.prev) {
      const before = landedTree(p.prev);
      if (!before) return null;
      const names = git(dir, ['diff', '--name-only', '--no-renames', before, mine]);
      const files = names.out.split('\n').map((l) => l.trim()).filter(Boolean);
      if (names.ok && files.length && files.every(isNonCodePath)) return { reason: 'non_code', from: p.prev, files };
    }
    return null;
  } catch {
    return null;
  }
}
