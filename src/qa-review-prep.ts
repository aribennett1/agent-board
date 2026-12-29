// The review-prep bundle in `ab brief <item> --bot QA` (Eric, Dec 23 2026: a reviewer starts from one read): what changed since QA's last
// reviewed head, the merge-tree check, live checks, approvals at head, open threads and the linked ticket. Read-only: git in the local
// rows-backend clone plus one GraphQL read and one body read of the PR.
import { execFileSync } from 'node:child_process';
import { prDataAsync } from '../bin/gh-enrich.mjs';
import { contextsOf, isPassed } from './ci-checks.ts';
import { qaRecordsOf } from './feed.ts';
import { ghRun } from './gh.ts';
import { DEFAULT_REPO_DIR } from './live-work.ts';
import { checkMergePass } from './merge-pass.ts';
import { ticketOfBranch } from './php-check-queue.ts';
import { gateOf } from './review-gate.ts';
import { latestQaReview, type HandoffNote } from './item-brief.ts';
import { workflowRun } from './workflow-log.ts';

type Json = Record<string, any>;
export type PrepPr = { repo_full: string; number: number; title: string | null; branch: string | null; base: string | null; head_sha: string | null };
export type PrepDeps = { read?: () => Promise<Json | null>; body?: () => Promise<string | null>; records?: () => { sha: string; verdict?: string | null; at?: string }[]; repoDir?: string; lastHead?: string | null;
  /** QA's handoff notes on the PR (item-brief qaHandoffs): a handoff counts as a review alongside the qa-records. */
  handoffs?: () => Pick<HandoffNote, 'bot' | 'note' | 'head_sha' | 'at'>[] };

const one = (s: unknown, max: number) => { const t = String(s ?? '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };

function git(dir: string, args: string[]): string | null {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 20_000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

/** Diff stat of the PR's own files between QA's last reviewed head and this one. */
export function deltaStat(dir: string, base: string, last: string, head: string): string[] {
  const own = git(dir, ['diff', '--name-only', `origin/${base}...${head}`])?.split('\n').filter(Boolean);
  if (!own) return ['  unknown here: git diff --stat ' + last.slice(0, 9) + '..' + head.slice(0, 9)];
  const stat = own.length ? git(dir, ['diff', '--stat=100', last, head, '--', ...own]) : '';
  if (stat === null) return ['  unknown here: git diff --stat ' + last.slice(0, 9) + '..' + head.slice(0, 9)];
  if (!stat) return ['  none of the PR\'s own files differ'];
  const lines = stat.split('\n');
  return (lines.length > 21 ? [...lines.slice(0, 20), `(${lines.length - 21} more files)`, lines.at(-1)!] : lines).map((l) => '  ' + l.trim());
}

/**
 * The REVIEW PREP lines of QA's brief for one PR, from a live GitHub read: current head vs the feed's, QA's last reviewed head (its newest
 * qa-record or handoff, with the verdict stated at that head, src/item-brief.ts latestQaReview), the diff
 * stat of the PR's own files since then and the merge-only check, checks, mergeable / draft / review decision, the review-gate approvals,
 * open threads (location and author only, never comment text), and the ticket with the PR description. [] when the PR has no head or base.
 * deps replaces the GitHub reads, QA records and repo dir (tests). Logs a qa_review_prep workflow run.
 *
 * @no-example calls GitHub and git, and writes the workflow log
 */
export async function qaReviewPrep(pr: PrepPr, deps: PrepDeps = {}): Promise<string[]> {
  const head = pr.head_sha, base = pr.base;
  if (!head || !base) return [];
  const [owner, name] = pr.repo_full.includes('/') ? pr.repo_full.split('/') : ['ROWSHR', pr.repo_full];
  const full = `${owner}/${name}`;
  const dir = deps.repoDir ?? (process.env.ROWS_BACKEND_DIR || DEFAULT_REPO_DIR);
  const [live, body] = await Promise.all([
    (deps.read ?? (() => prDataAsync(name, pr.number, owner) as Promise<Json | null>))().catch(() => null),
    (deps.body ?? (() => ghRun(['pr', 'view', String(pr.number), '--repo', full, '--json', 'body', '--jq', '.body'], 'qa-review-prep', 'pr view')))().catch(() => null),
  ]);
  const now = String(live?.headRefOid ?? head);
  const records = (deps.records ?? (() => qaRecordsOf(full, pr.number)))().filter((r) => r.sha).sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  // QA's most recent review from its qa-records and its handoffs together (a teammate re-review is often only a handoff): its head, and the
  // verdict at that head only when one was stated there (#2780 on Dec 28 2026 showed 1406afaa5 after QA's PASS handoff at 2216bc152).
  const last = latestQaReview(records, deps.handoffs?.() ?? []);
  const lastHead = last?.head ?? deps.lastHead ?? null;
  const said = !last ? '' : last.verdict === null ? ' (handed off, no PASS/FAIL stated)' : last.source === 'qa-record' ? ' (' + (last.verdict === 'pass' ? 'approve' : 'request_changes') + ')' : ' (' + last.verdict.toUpperCase() + ' in handoff)';
  const out = ['REVIEW PREP (live read; head ' + now.slice(0, 9) + (now !== head ? ', newer than the feed\'s ' + head.slice(0, 9) : '') + ')'];
  out.push('Last reviewed head: ' + (lastHead ? lastHead.slice(0, 9) + said : 'none: first review, read the whole PR'));
  if (lastHead && !now.startsWith(lastHead)) {
    out.push('Delta since then (PR files only):', ...deltaStat(dir, base, lastHead, now));
    const m = checkMergePass({ repo: full, pr: pr.number, base, head: now }, { repoDir: dir, records: () => records });
    out.push('Merge check: ' + (m.status === 'passed' ? `only clean merges of ${base} since ${m.from.slice(0, 9)} (merge-tree matches)`
      : m.status === 'hand_resolved' ? `hand-resolved merge since ${m.from.slice(0, 9)}; review only ${m.files.join(', ')}` : m.status === 'recorded' ? 'QA already recorded at this head' : 'not merge-only: ' + m.reason));
    if (m.status === 'hand_resolved') out.push(...m.hunks.split('\n').slice(0, 40).map((l) => '  | ' + l));
  }
  if (!live) out.push('Live GitHub read failed: gh pr view ' + pr.number + ' --repo ' + full + ' --json statusCheckRollup,reviews,mergeable');
  else {
    const checks = contextsOf(live) as Json[];
    const bad = checks.filter((c) => !isPassed(c));
    out.push(`Checks: ${checks.length - bad.length}/${checks.length} passed` + (bad.length ? '; not passed: ' + bad.slice(0, 10).map((c) => `${c.name ?? c.context} (${String(c.conclusion || c.status || c.state).toLowerCase()})`).join(', ') : ''));
    out.push(`Mergeable: ${String(live.mergeable ?? 'unknown').toLowerCase()}${live.isDraft ? '; DRAFT' : ''}; review decision: ${String(live.reviewDecision ?? 'none').toLowerCase()}`);
    const gate = gateOf(live.comments?.nodes ?? []);
    if (gate) out.push('Approvals (review gate' + (gate.sha ? (now.startsWith(gate.sha) ? ', at this head' : ', STALE: evaluated at ' + gate.sha) : '') + '): ' + gate.items.map((i) => (i.ok ? '✓ ' : '✗ ') + i.text.replace(/`/g, '')).join('; '));
    else out.push('Approvals: no review-gate comment on the PR');
    const open = ((live.reviewThreads?.nodes ?? []) as Json[]).filter((t) => !t.isResolved);
    
    out.push(`Open threads: ${open.length}`);
    for (const t of open.slice(0, 10)) { const c = t.comments?.nodes?.[0]; // No comment text here: QA derives its own findings before reading Bugbot or reviewers (qa-clean-context-check).
    out.push(`  ${t.path}:${t.line ?? t.originalLine ?? '?'} ${c?.author?.login ?? 'unknown'} ${c?.url ?? ''}`.trimEnd()); }
    if (open.length > 10) out.push(`  (${open.length - 10} more)`);
  }
  const ticket = ticketOfBranch(pr.branch ?? '') ?? ticketOfBranch(pr.title ?? '') ?? ticketOfBranch((body ?? '').slice(0, 400).toUpperCase());
  out.push('Ticket: ' + (ticket ? ticket.toUpperCase() : 'none named on the branch or title') + (pr.title ? ` — ${one(pr.title, 120)}` : ''));
  if (body?.trim()) out.push('  PR description: ' + one(body, 700));
  if (ticket) out.push('  (the board has no Linear access: read the ticket text with the Linear tool if the description is not enough)');
  workflowRun({ name: 'qa_review_prep', outcome: live ? 'bundled' : 'partial', key: `${full}#${pr.number}@${now}`, repo: full, pr: pr.number, sha: now });
  return out;
}
