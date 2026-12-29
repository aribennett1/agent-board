import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isPushCard, sameSha } from './ui-modules.ts';
import { isUndoPassCard, isYourTurn } from './card-lifecycle.ts';
import { cardCommentIds } from './comment-ids.ts';
import { settled } from './review-rows.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';

// Review, decision and reply cards stay visible when only merges moved the PR (Eric, Dec 14 2026: "Ship it" on "Keep cards visible when only
// merges moved the PR?"; GB-336). cardStale (ui/src/triage.ts) hides a card whose sha is not its group's stamp. mergeOnlyPlan decides which
// stamp-hidden open cards were passed only by merge-only commits (mergeOnlyMove); markMergeOnly lists them in board.merge_only on each read, and
// carryMergeOnly stores carried_from / carried_sha / carried_at on them (the fields `ab carry-cards` uses, src/carry-cards.ts) at ab stamp,
// ab gh-refresh and every feed refresh (src/merge-only-carry.ts), so cardStale keeps them visible. d.sha stays the commit the card was about.
//
// "Merge-only": every first-parent commit from the card's commit (carried_sha, else sha) to the stamp is a two-parent merge whose second parent is
// on origin/dev or origin/<the PR's base> (a stacked PR's parent), and each merge kept the PR's own diff: git merge-tree of its two parents gives
// exactly its tree (checked against the base actually merged, so a later dev commit or a conflict with today's dev tip does not matter), or the
// PR's own lines before (merge-base..first parent) equal those after (second parent..merge), or, like ownEditsSame, the first parent and the merge
// give the same own lines when each is merged onto the tip of the branch that was merged in (the #2035 case: the base made the same change the PR
// made, so the PR's diff against its merge-base loses those lines; #2035 at c91195d06 vs head 2b97b6d8f).

type Json = Record<string, any>;

const cache = new Map<string, string | null>();
const git = (repo: string, args: string[], okCodes: number[] = [0]): string | null => {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (e: any) { return okCodes.includes(e?.status) && typeof e?.stdout === 'string' ? e.stdout : null; }
};

// Resolved commits are cached too: a board read checks hundreds of stamp-stale cards, and each git start costs a few ms. A rev git does not
// know is not cached: it may be fetched later. A remote ref (refs/remotes/origin/<base>) moves on fetch, so it is never cached either.
const resolve = (repo: string, rev: string): string | null => {
  const key = 'rev|' + repo + '|' + rev;
  const hit = cache.get(key);
  if (hit) return hit;
  const v = git(repo, ['rev-parse', '--verify', '--quiet', rev + '^{commit}'])?.trim() || null;
  if (v && /^[0-9a-f]{7,64}$/i.test(rev)) cache.set(key, v);
  return v;
};

/** Sorted, trimmed added and removed lines of the PR's own edits at `sha`, with the current base tip merged in; null when unknown or conflicting. */
function ownLines(repo: string, baseTip: string, sha: string): string | null {
  const key = 'own|' + repo + '|' + baseTip + '|' + sha;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const commit = resolve(repo, sha);
  // An unknown commit (not fetched yet) is not kept: it may be fetched later.
  if (!commit) return null;
  let sig: string | null = null;
  const m = cleanMerge(repo, baseTip, commit);
  if (m === undefined) return null;
  if (m) {
    const diff = git(repo, ['diff', '--no-color', '--no-ext-diff', baseTip, m]);
    if (diff === null) return null;
    const own = diff.split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)).map((l) => l.replace(/\s+$/, '')).sort();
    sig = createHash('sha1').update(own.join('\n')).digest('hex');
  }
  cache.set(key, sig);
  return sig;
}

/** The tree git merge-tree writes for merging two commits; null on a conflict, undefined when git failed. */
function cleanMerge(repo: string, a: string, b: string): string | null | undefined {
  const merged = git(repo, ['merge-tree', '--write-tree', a, b], [0, 1]);
  if (merged === null) return undefined;
  const lines = merged.split('\n');
  const tree = lines[0]?.trim() ?? '';
  // A conflict lists the unmerged stages (mode oid 1/2/3 <path>): the merge is not clean, so it is not "only merges".
  const conflicted = lines.slice(1).some((l) => /^\d{6} [0-9a-f]+ [123]\t/.test(l));
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return undefined;
  return conflicted ? null : tree;
}

/** Sorted, trimmed added and removed lines of diff(from, to), each with its file, as a hash; null when git can't say (not cached then). */
function diffSig(repo: string, from: string, to: string): string | null {
  const key = 'sig|' + repo + '|' + from + '|' + to;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const diff = git(repo, ['diff', '--no-color', '--no-ext-diff', from, to]);
  if (diff === null) return null;
  let file = '';
  const own: string[] = [];
  for (const l of diff.split('\n')) {
    if (l.startsWith('diff --git ')) { file = l; continue; }
    if (/^(\+\+\+|---) /.test(l) || !/^[+-]/.test(l)) continue;
    own.push(file + '\t' + l.replace(/\s+$/, ''));
  }
  const sig = createHash('sha1').update(own.sort().join('\n')).digest('hex');
  cache.set(key, sig);
  return sig;
}

/** a is an ancestor of b (both full shas); null when git can't say. Commits never change, so yes and no are both kept. */
function isAncestor(repo: string, a: string, b: string): boolean | null {
  const k = 'anc|' + repo + '|' + a + '|' + b;
  const v = cache.get(k);
  if (v !== undefined) return v === 'y';
  let code = 0;
  try { execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', a, b], { timeout: 10_000, stdio: ['ignore', 'ignore', 'ignore'] }); }
  catch (e: any) { code = typeof e?.status === 'number' ? e.status : -1; }
  if (code !== 0 && code !== 1) return null;
  cache.set(k, code === 0 ? 'y' : 'n');
  return code === 0;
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
  const mb = mergeBase(repo, tip, commit);
  return mb ? diffSig(repo, mb, commit) : null;
}

const mergeBase = (repo: string, a: string, b: string): string | null => {
  const k = 'mb|' + repo + '|' + a + '|' + b;
  const hit = cache.get(k);
  if (hit) return hit;
  const v = git(repo, ['merge-base', a, b])?.trim() || null;
  if (v) cache.set(k, v);
  return v;
};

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
    // Same rule as resolve: only commits git knows, named by sha.
    if (m && /^[0-9a-f]{7,64}$/i.test(r)) cache.set('rev|' + repo + '|' + r, m[1]);
  });
}

const prNumber = (d: Json): number | null => {
  const grp = String(d?.group ?? '');
  const g = /^#(\d+)$/.exec(grp) ?? /^(?:[\w.-]+\/)?rows-backend#(\d+)$/i.exec(grp) ?? /^pr:rows-backend\/(\d+)$/i.exec(grp);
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

const tipOf = (repo: string, branch: string): string | null => resolve(repo, 'refs/remotes/origin/' + branch) ?? resolve(repo, branch);

/**
 * One first-parent merge m (parents p1, p2) kept the PR's own diff: see the header for the three ways it can show that. `tip` is the tip of the
 * branch p2 came from (dev or the stack parent): the #2035 check merges p1 and m onto that branch, not onto the PR's base, so a dev merge into a
 * stacked PR that dropped a dev change still shows as a change.
 */
function mergeKeptOwn(repo: string, tip: string, m: string, p1: string, p2: string): boolean {
  const clean = cleanMerge(repo, p1, p2);
  if (clean && clean === git(repo, ['rev-parse', '--verify', '--quiet', m + '^{tree}'])?.trim()) return true;
  const mb = mergeBase(repo, p1, p2);
  const before = mb ? diffSig(repo, mb, p1) : null, after = diffSig(repo, p2, m);
  if (before !== null && before === after) return true;
  const a = ownLines(repo, tip, p1), z = ownLines(repo, tip, m);
  return a !== null && a === z;
}

/**
 * True when only merge-only commits lead from `from` to `to`: every first-parent commit after `from` up to `to` is a two-parent merge of
 * origin/dev or origin/<base> (a stacked PR's parent branch) that kept the PR's own diff (see the header). Same commit: true. Any own commit
 * on the way, a merge that dropped base changes or changed the PR's own lines, an unknown commit or a git failure: false. Abbreviated shas work.
 *
 * @example
 * ```ts
 * import { mkdtempSync, writeFileSync } from 'node:fs'
 * import { tmpdir } from 'node:os'
 * import { join } from 'node:path'
 * import { execFileSync } from 'node:child_process'
 * import { mergeOnlyMove } from './merge-only-cards.ts'
 * const dir = mkdtempSync(join(tmpdir(), 'mom-'))
 * const g = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=T', ...a], { encoding: 'utf8' }).trim()
 * const put = (f: string, t: string) => { writeFileSync(join(dir, f), t); g('add', '-A'); g('commit', '-q', '-m', f); return g('rev-parse', 'HEAD') }
 * g('init', '-q', '-b', 'dev'); put('a.txt', 'a\n')
 * g('checkout', '-q', '-b', 'pr'); const card = put('pr.txt', 'pr\n')
 * g('checkout', '-q', 'dev'); put('d.txt', 'd\n'); g('update-ref', 'refs/remotes/origin/dev', 'HEAD')
 * g('checkout', '-q', 'pr'); g('merge', '-q', '--no-edit', 'dev'); const merged = g('rev-parse', 'HEAD')
 * const own = put('pr.txt', 'pr\nmore\n')
 * assert.equal(mergeOnlyMove('dev', card.slice(0, 9), merged, dir), true)
 * assert.equal(mergeOnlyMove('dev', card, own, dir), false)
 * assert.equal(mergeOnlyMove('dev', card, 'f'.repeat(40), dir), false)
 * ```
 */
export function mergeOnlyMove(base: string, from: string, to: string, repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): boolean {
  if (!base || !from || !to || /[\s^~:]/.test(base)) return false;
  const a = resolve(repo, from), z = resolve(repo, to);
  if (!a || !z) return false;
  if (a === z) return true;
  const tips = [...new Set(['dev', base])].map((x) => tipOf(repo, x)).filter((x): x is string => !!x);
  if (!tips.length) return false;
  const key = 'move|' + repo + '|' + base + '|' + a + '|' + z + '|' + tips.join(',');
  const hit = cache.get(key);
  if (hit !== undefined) return hit === 'y';
  const out = git(repo, ['rev-list', '--first-parent', '--parents', a + '..' + z]);
  if (out === null) return false;
  const rows = out.trim().split('\n').filter(Boolean).map((l) => l.trim().split(' '));
  let ok = rows.length > 0 && rows[rows.length - 1][1] === a;
  for (const r of ok ? rows : []) {
    // Two parents, the second on dev or the base branch: a merge of the base, not an own commit or someone else's branch.
    const tip = r.length === 3 ? tips.find((t) => isAncestor(repo, r[2], t) === true) : undefined;
    if (!tip || !mergeKeptOwn(repo, tip, r[0], r[1], r[2])) { ok = false; break; }
  }
  cache.set(key, ok ? 'y' : 'n');
  return ok;
}

export type MergeOnlyCarry = { id: string; sha: string; prev: string | null; to: string };
export type MergeOnlyPlan = { carry: MergeOnlyCarry[]; duplicates: { id: string; by: string }[] };

/**
 * Which open cards are hidden only because merge-only commits moved their PR's stamp (`carry`: id, its sha and carried_sha as read, and the stamp to
 * carry to), and which of those were skipped because another open card on the same PR covers the same comment (`duplicates`, with the covering id).
 * A card counts when its group has a stamp it is not on (nor carried to), it is open for Eric (not answered, settled, parked, posted, superseded or
 * a statement; a reply card still has an unsent reply), it is not a push or undo-pass card, and mergeOnlyMove holds from its carried_sha (else sha)
 * to the stamp, or from the stamp to it when it was raised on a newer commit than a lagging stamp. Of several hidden cards about one comment only the
 * newest (then lowest id) counts. The PR's base comes from the feed, else dev. Reads `b`, the feed in `db` and git in `repo`; changes nothing.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { mergeOnlyPlan } from './merge-only-cards.ts'
 * const b = { stamps: { '#12': 'b'.repeat(40) }, decisions: [{ id: 'engineer-prc-12-5-reply', raised_by: 'Engineer', question: 'Post?', options: [], group: '#12', sha: 'a'.repeat(40) }] }
 * assert.deepEqual(mergeOnlyPlan(b, open(':memory:'), '/nonexistent'), { carry: [], duplicates: [] })
 * ```
 */
export function mergeOnlyPlan(b: Json, db: DatabaseSync, repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): MergeOnlyPlan {
  const plan: MergeOnlyPlan = { carry: [], duplicates: [] };
  const stamps: Record<string, string> = b.stamps ?? {};
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  const stampOf = (d: Json): string | null => (typeof d.group === 'string' && typeof stamps[d.group] === 'string' && stamps[d.group]) || null;
  const hidden = (d: Json) => {
    const s = stampOf(d);
    return !!s && typeof d.sha === 'string' && !!d.sha && !sameSha(d.sha, s) && !(d.carried_sha && sameSha(d.carried_sha, s));
  };
  const sent = sentReplies(b);
  const open = decisions.filter((d) => d && !d.superseded_by && stillOpen(d, sent));
  const cands = open.filter((d) => hidden(d) && !isPushCard(d) && !isUndoPassCard(d) && prNumber(d) !== null);
  if (!cands.length) return plan;
  const prs = feedPrs(db);
  preResolve(repo, cands.flatMap((d) => [String(d.sha), String(d.carried_sha ?? ''), String(stampOf(d))]));
  const moved = cands.filter((d) => {
    const base = prs.get(prNumber(d)!)?.base || 'dev', from = String(d.carried_sha || d.sha), to = stampOf(d)!;
    return mergeOnlyMove(base, from, to, repo) || mergeOnlyMove(base, to, from, repo);
  });
  if (!moved.length) return plan;
  // One open card per comment: a visible card (or an earlier pick) covers the comment; a closed or superseded card never does.
  const keysOf = (d: Json) => { const n = prNumber(d) ?? cardPrRefNumber(d); return n === null ? [] : cardCommentIds(d).map((c) => n + ':' + c); };
  const taken = new Map<string, string>();
  for (const d of open) if (!hidden(d)) for (const k of keysOf(d)) if (!taken.has(k)) taken.set(k, String(d.id));
  moved.sort((x, y) => String(y.created_at ?? '').localeCompare(String(x.created_at ?? '')) || String(x.id).localeCompare(String(y.id)));
  for (const d of moved) {
    const keys = keysOf(d);
    const by = keys.map((k) => taken.get(k)).find((x) => x && x !== d.id);
    if (by) { plan.duplicates.push({ id: String(d.id), by }); continue; }
    for (const k of keys) taken.set(k, String(d.id));
    plan.carry.push({ id: String(d.id), sha: String(d.sha), prev: d.carried_sha ?? null, to: stampOf(d)! });
  }
  return plan;
}

const cardPrRefNumber = (d: Json): number | null => { const m = /^engineer-prc-(\d+)-/.exec(String(d?.id ?? '')); return m ? Number(m[1]) : null; };

/**
 * Applies a mergeOnlyPlan to `b` (which may be a fresher load than the plan was made from): each planned card that is still the same (same sha and
 * carried_sha, its group still stamped at the planned sha, still open) gets carried_from = its carried_sha or sha, carried_sha = the stamp, carried_at
 * = now; d.sha is kept. A card changed in between is left alone. Returns what changed as [{id, from, to}] (empty: nothing to save).
 *
 * @example
 * ```ts
 * import { applyMergeOnlyPlan } from './merge-only-cards.ts'
 * const d: any = { id: 'c1', question: 'Post?', options: [], group: '#12', sha: 'aaaaaaa1' }
 * const b = { stamps: { '#12': 'bbbbbbb1' }, decisions: [d] }
 * const plan = { carry: [{ id: 'c1', sha: 'aaaaaaa1', prev: null, to: 'bbbbbbb1' }], duplicates: [] }
 * assert.deepEqual(applyMergeOnlyPlan(b, plan, new Date('2026-12-29T00:00:00Z')), [{ id: 'c1', from: 'aaaaaaa1', to: 'bbbbbbb1' }])
 * assert.equal(d.sha, 'aaaaaaa1'); assert.equal(d.carried_sha, 'bbbbbbb1'); assert.equal(d.carried_from, 'aaaaaaa1')
 * assert.deepEqual(applyMergeOnlyPlan(b, plan, new Date()), [])
 * ```
 */
export function applyMergeOnlyPlan(b: Json, plan: MergeOnlyPlan, now: Date): { id: string; from: string; to: string }[] {
  const byId = new Map<string, Json>((Array.isArray(b.decisions) ? b.decisions : []).filter(Boolean).map((d: Json) => [String(d.id), d]));
  const done: { id: string; from: string; to: string }[] = [];
  for (const c of plan.carry) {
    const d = byId.get(c.id);
    if (!d || d.sha !== c.sha || (d.carried_sha ?? null) !== c.prev || b.stamps?.[d.group] !== c.to || d.superseded_by || !isYourTurn(d)) continue;
    d.carried_from = d.carried_sha ?? d.sha;
    d.carried_sha = c.to;
    d.carried_at = now.toISOString();
    done.push({ id: c.id, from: d.carried_from, to: c.to });
  }
  return done;
}

/**
 * Plans and applies the merge-only carry on a board the caller holds and saves (ab stamp, ab gh-refresh): mergeOnlyPlan then applyMergeOnlyPlan.
 * Returns {carried, duplicates}; the caller saves `b` when carried is not empty and logs both.
 *
 * @example
 * ```ts
 * import { open } from './db.ts'
 * import { carryMergeOnly } from './merge-only-cards.ts'
 * const b = { stamps: {}, decisions: [] }
 * assert.deepEqual(carryMergeOnly(b, open(':memory:'), new Date(), '/nonexistent'), { carried: [], duplicates: [] })
 * ```
 */
export function carryMergeOnly(b: Json, db: DatabaseSync, now: Date = new Date(), repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR) {
  const plan = mergeOnlyPlan(b, db, repo);
  return { carried: plan.carry.length ? applyMergeOnlyPlan(b, plan, now) : [], duplicates: plan.duplicates };
}

/**
 * Marks the board (in memory only) with merge_only: ids of stamp-hidden open cards that mergeOnlyPlan would carry (the same rules as the stored
 * carry, including one card per comment), and card_newer: ids of stamp-stale cards raised on a commit newer than the stamp (for the stale wording).
 * Reads the PR bases from the ui_feed row in `db` (rows-backend PRs only) and runs git in `repo`. Returns `b`.
 * @no-example runs git against a local rows-backend checkout and reads the board DB's feed, covered by test/merge-only-cards.test.ts
 */
export function markMergeOnly(b: Json, db: DatabaseSync, repo: string = process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR): Json {
  delete b.merge_only; delete b.card_newer;
  const stamps: Record<string, string> = b.stamps ?? {};
  const decisions: Json[] = Array.isArray(b.decisions) ? b.decisions : [];
  const stale = decisions.filter((d) => d && typeof d.sha === 'string' && d.sha && d.group && stamps[d.group] && !sameSha(d.sha, stamps[d.group]) && !d.superseded_by);
  if (!stale.length) return b;
  // Only cards that could still be shown get the wording check: an answered or posted card is closed for another reason.
  const open = stale.filter((d) => isYourTurn(d));
  preResolve(repo, open.flatMap((d) => [String(d.sha), String(stamps[d.group])]));
  const newer = open.filter((d) => {
    const card = resolve(repo, d.sha), stamp = resolve(repo, stamps[d.group]);
    return !!card && !!stamp && isAncestor(repo, stamp, card) === true;
  }).map((d) => String(d.id));
  if (newer.length) b.card_newer = newer;
  const mergeOnly = mergeOnlyPlan(b, db, repo).carry.map((c) => c.id);
  if (mergeOnly.length) b.merge_only = mergeOnly;
  return b;
}
