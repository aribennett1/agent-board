import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isPushCard, sameSha } from './ui-modules.ts';
import { isYourTurn } from './card-lifecycle.ts';
import { settled } from './review-rows.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';

// Review and decision cards stay visible when only merges moved the PR (Eric, Dec 14 2026: "Ship it" on "Keep cards visible when only
// merges moved the PR?"). cardStale (ui/src/triage.ts) hides a card whose sha is not its group's stamp. When the PR's own edits are the
// same at the card's sha and at the PR's current head, and the card still has something open for Eric, the server lists the card in
// board.merge_only and cardStale lets it through. Worked out on each read; nothing is stored.
//
// "The PR's own edits": each sha is merged onto the current tip of the PR's base (git merge-tree), and the added and removed lines of the
// diff from that tip are compared, trimmed and sorted. Diffing against the merge-base is not enough: when the base later makes the same
// change the PR made, the PR's diff against its merge-base loses those lines (#2035 at c91195d06 vs head 2b97b6d8f).

type Json = Record<string, any>;

const cache = new Map<string, string | null>();
const git = (repo: string, args: string[], okCodes: number[] = [0]): string | null => {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (e: any) { return okCodes.includes(e?.status) && typeof e?.stdout === 'string' ? e.stdout : null; }
};

// Resolved commits are cached too: a board read checks hundreds of stamp-stale cards, and each git start costs a few ms.
const resolve = (repo: string, rev: string): string | null => {
  const key = 'rev|' + repo + '|' + rev;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const v = git(repo, ['rev-parse', '--verify', '--quiet', rev + '^{commit}'])?.trim() || null;
  cache.set(key, v);
  return v;
};

/** Sorted, trimmed added and removed lines of the PR's own edits at `sha`, with the current base tip merged in; null when unknown or conflicting. */
function ownLines(repo: string, baseTip: string, sha: string): string | null {
  const key = 'own|' + repo + '|' + baseTip + '|' + sha;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let sig: string | null = null;
  const commit = resolve(repo, sha);
  if (commit) {
    const merged = git(repo, ['merge-tree', '--write-tree', baseTip, commit], [0, 1]);
    const lines = merged?.split('\n') ?? [];
    const tree = lines[0]?.trim() ?? '';
    // A conflict lists the unmerged stages (mode oid 1/2/3 <path>): the merge is not clean, so it is not "only merges".
    const conflicted = lines.slice(1).some((l) => /^\d{6} [0-9a-f]+ [123]\t/.test(l));
    if (/^[0-9a-f]{40,64}$/.test(tree) && !conflicted) {
      const diff = git(repo, ['diff', '--no-color', '--no-ext-diff', baseTip, tree]);
      if (diff !== null) {
        const own = diff.split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)).map((l) => l.replace(/\s+$/, '')).sort();
        sig = createHash('sha1').update(own.join('\n')).digest('hex');
      }
    }
  }
  cache.set(key, sig);
  return sig;
}

export const clearMergeOnlyCache = () => cache.clear();

/**
 * The PR's own edits are the same at oldSha and newSha (only merges of its base came in between), measured against the current tip of
 * origin/<base> like the cards above. False whenever git can't say (unknown commit, conflict, no repo): a result is only reused when sure.
 */
export function ownEditsSame(base: string, oldSha: string, newSha: string, repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): boolean {
  if (!base || !oldSha || !newSha || /[\s^~:]/.test(base)) return false;
  const tip = resolve(repo, 'refs/remotes/origin/' + base);
  if (!tip) return false;
  const a = ownLines(repo, tip, oldSha), b = ownLines(repo, tip, newSha);
  return a !== null && a === b;
}

/**
 * The PR's own edits at `sha` against the base it was built on: the added and removed lines of diff(merge-base(origin/<base>, sha), sha), each with its
 * file, trimmed and sorted. Unlike ownLines this never merges the current base tip in, so an old head that now conflicts with the tip still has a
 * signature. Null when git can't say.
 */
function baseLines(repo: string, base: string, sha: string): string | null {
  const commit = resolve(repo, sha);
  const tip = resolve(repo, 'refs/remotes/origin/' + base) ?? resolve(repo, base);
  if (!commit || !tip) return null;
  const key = 'baselines|' + repo + '|' + tip + '|' + commit;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let sig: string | null = null;
  const mb = git(repo, ['merge-base', tip, commit])?.trim();
  const diff = mb ? git(repo, ['diff', '--no-color', '--no-ext-diff', mb, commit]) : null;
  if (diff !== null) {
    let file = '';
    const own: string[] = [];
    for (const l of diff.split('\n')) {
      if (l.startsWith('diff --git ')) { file = l; continue; }
      if (/^(\+\+\+|---) /.test(l) || !/^[+-]/.test(l)) continue;
      own.push(file + '\t' + l.replace(/\s+$/, ''));
    }
    sig = createHash('sha1').update(own.sort().join('\n')).digest('hex');
  }
  cache.set(key, sig);
  return sig;
}

/**
 * The PR's own edits are the same at oldSha and newSha, each measured against the base commit it was built on (Eric, Dec 21 2026: no QA review of a
 * merge-only head, but only when the PR's own diff is truly unchanged). Catches a merge that dropped a base change: #1942's "Merge dev" 7a6e280d6a
 * deleted dev's HomeControllerTest query-budget test, so its own diff differs from edc33e6's. Holds where ownEditsSame can't tell: #2540 e37097c now
 * conflicts with the dev tip, so merging it onto the tip gave no signature, while its own diff equals 9455166's (a dev merge that kept both sides).
 * False whenever git can't say (unknown commit, no repo): unchanged only when sure.
 */
export function ownEditsSameOnBase(base: string, oldSha: string, newSha: string, repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): boolean {
  if (!base || !oldSha || !newSha || /[\s^~:]/.test(base)) return false;
  const a = baseLines(repo, base, oldSha), b = baseLines(repo, base, newSha);
  return a !== null && a === b;
}

/** The base branch the feed shows for a rows-backend PR, or null. */
export const feedBaseOf = (db: DatabaseSync, n: number): string | null => feedPrs(db).get(n)?.base ?? null;

/** Resolves many revisions with one git call and caches the results (null for one git does not know). */
function preResolve(repo: string, revs: string[]): void {
  const todo = [...new Set(revs)].filter((r) => r && !cache.has('rev|' + repo + '|' + r) && !/[\s^~:]/.test(r.replace(/^refs\/remotes\/origin\//, '')));
  if (!todo.length) return;
  let out: string | null = null;
  try {
    out = execFileSync('git', ['-C', repo, 'cat-file', '--batch-check'], { input: todo.map((r) => r + '^{commit}').join('\n') + '\n', encoding: 'utf8', timeout: 10_000, maxBuffer: 16 << 20, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return; }
  const lines = out.split('\n');
  todo.forEach((r, i) => {
    const m = /^([0-9a-f]{40,64}) commit /.exec(lines[i] ?? '');
    cache.set('rev|' + repo + '|' + r, m ? m[1] : null);
  });
}

const prNumber = (d: Json): number | null => {
  const g = /^#(\d+)$/.exec(String(d?.group ?? '')) ?? /^pr:[\w.-]+\/(\d+)$/.exec(String(d?.group ?? ''));
  if (g) return Number(g[1]);
  const m = /github\.com\/[^/]+\/rows-backend\/pull\/(\d+)/.exec(String(d?.glance?.pr?.link ?? d?.card_ref ?? ''));
  return m ? Number(m[1]) : null;
};

const norm = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
const threadOf = (c: Json): string | null => (c?.in_reply_to ? String(c.in_reply_to) : null) ?? /discussion_r(\d+)/.exec(String(c?.url ?? ''))?.[1] ?? null;

/** Threads and reply texts already posted (or skipped) on any card of the board. */
function sentReplies(b: Json): { threads: Set<string>; bodies: Set<string> } {
  const threads = new Set<string>(), bodies = new Set<string>();
  for (const d of Array.isArray(b.decisions) ? b.decisions : []) {
    for (const c of Array.isArray(d?.post_comments) ? d.post_comments : []) {
      if (!settled(c?.status) && !(d.posted && !c?.status)) continue;
      const t = threadOf(c); if (t) threads.add(t);
      if (norm(c?.body)) bodies.add(norm(c.body));
    }
  }
  return { threads, bodies };
}

/** The card still has something open for Eric: on his turn (not answered, settled, sent or parked), and a reply card still has a reply not yet posted. */
function stillOpen(d: Json, sent: { threads: Set<string>; bodies: Set<string> }): boolean {
  if (!isYourTurn(d)) return false;
  const pcs: Json[] = Array.isArray(d.post_comments) ? d.post_comments : [];
  if (!pcs.length) return true;
  return pcs.some((c) => {
    if (settled(c?.status)) return false;
    const t = threadOf(c);
    return !(t && sent.threads.has(t)) && !(norm(c?.body) && sent.bodies.has(norm(c.body)));
  });
}

type PrRef = { head: string; base: string };

function feedPrs(db: DatabaseSync): Map<number, PrRef> {
  const out = new Map<number, PrRef>();
  try {
    const row = db.prepare("SELECT json FROM ui_feed WHERE key = 'feed'").get() as { json: string } | undefined;
    const f = row ? JSON.parse(row.json) : {};
    for (const p of [...(f.mine ?? []), ...(f.others ?? [])]) {
      if (p?.repo === 'rows-backend' && Number.isInteger(p.number) && typeof p.head_sha === 'string' && typeof p.base === 'string') out.set(p.number, { head: p.head_sha, base: p.base });
    }
  } catch { /* no feed: nothing is merge-only */ }
  return out;
}

/**
 * Marks the board (in memory only) with merge_only: ids of stamp-stale review/decision cards whose PR's own edits are the same at the
 * card's sha and the PR head, and card_newer: ids of stamp-stale cards raised on a commit newer than the stamp (for the stale wording).
 * Reads the PR list from the ui_feed row in `db` (rows-backend PRs only) and runs git in `repo`. Returns `b`.
 * @no-example runs git against a local rows-backend checkout and reads the board DB's feed, covered by test/merge-only-cards.test.ts
 */
export function markMergeOnly(b: Json, db: DatabaseSync, repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): Json {
  delete b.merge_only; delete b.card_newer;
  const stamps: Record<string, string> = b.stamps ?? {};
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  const stale = decisions.filter((d) => d && typeof d.sha === 'string' && d.sha && d.group && stamps[d.group] && !sameSha(d.sha, stamps[d.group]) && !d.superseded_by);
  if (!stale.length) return b;
  preResolve(repo, [...stale.flatMap((d) => [String(d.sha), String(stamps[d.group])]), ...[...feedPrs(db).values()].flatMap((p) => [p.head, 'refs/remotes/origin/' + p.base, p.base])]);
  // Only cards that could still be shown get the wording check: an answered or posted card is closed for another reason.
  const newer = stale.filter((d) => isYourTurn(d)).filter((d) => {
    const card = resolve(repo, d.sha), stamp = resolve(repo, stamps[d.group]);
    if (!card || !stamp) return false;
    const k = 'anc|' + repo + '|' + stamp + '|' + card;
    let v = cache.get(k);
    if (v === undefined) {
      // Commits do not change, so yes and no are both kept; any other failure (bad object) is not cached.
      let code = 0;
      try { execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', stamp, card], { timeout: 10_000, stdio: ['ignore', 'ignore', 'ignore'] }); }
      catch (e: any) { code = typeof e?.status === 'number' ? e.status : -1; }
      if (code !== 0 && code !== 1) return false;
      v = code === 0 ? 'y' : 'n';
      cache.set(k, v);
    }
    return v === 'y';
  }).map((d) => String(d.id));
  if (newer.length) b.card_newer = newer;

  const prs = feedPrs(db);
  const sent = sentReplies(b);
  const mergeOnly: string[] = [];
  for (const d of stale) {
    if (isPushCard(d) || !stillOpen(d, sent)) continue;
    const n = prNumber(d);
    const pr = n === null ? undefined : prs.get(n);
    if (!pr) continue;
    const baseTip = resolve(repo, 'refs/remotes/origin/' + pr.base) ?? resolve(repo, pr.base);
    const head = resolve(repo, pr.head);
    if (!baseTip || !head) continue;
    const a = ownLines(repo, baseTip, d.sha), h = ownLines(repo, baseTip, head);
    if (a !== null && a === h) mergeOnly.push(String(d.id));
  }
  if (mergeOnly.length) b.merge_only = mergeOnly;
  return b;
}
