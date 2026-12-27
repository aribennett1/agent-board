import { ghRun } from './gh.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ab plans: one deterministic map of every plan file to its PR(s) and the open board cards that name it.
//   ab plans [--plans-dir <dir>] [--repo ROWSHR/rows-backend] [--author aribennett1] [--prs-json <file>] [--table]
// Reads /workspace/plans/<ticket>/plan.md (AB_PLANS_DIR or --plans-dir overrides), takes the first "Status:" line and the first
// "Base:" / "Base branch:" line, joins gh pr list --state all by the ticket in the PR title or head branch, and lists open cards
// (on Eric's turn, ericsTurn) whose id, group or card_ref names the ticket or one of its PRs. Read-only.

type Json = Record<string, any>;
export type PlanCategory = 'approved_no_pr' | 'approved_closed_pr' | 'pending_or_blocked' | 'open_pr' | 'merged' | 'dropped';
export const PLAN_CATEGORIES: PlanCategory[] = ['approved_no_pr', 'approved_closed_pr', 'pending_or_blocked', 'open_pr', 'merged', 'dropped'];

export type PlanStatus = { raw: string; kind: 'approved' | 'dropped' | 'pending' | 'unknown'; word: string };
export type PrLite = { number: number; title: string; state: string; headRefName: string; baseRefName: string; isDraft?: boolean; url?: string };

const clean = (s: string) => s.replace(/[*_`#]/g, '').trim();

/** The first "Status:" line in the file (list markers and bold allowed). */
export function parseStatus(text: string): PlanStatus {
  for (const line of text.split('\n')) {
    const m = /^\s*(?:[-*]\s+)?(?:\*\*|__)?\s*status\s*(?:\*\*|__)?\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const raw = m[1].trim();
    const word = (clean(raw).split(/[\s(,.:;]+/).find(Boolean) ?? '').toLowerCase();
    const kind = word === 'approved' ? 'approved'
      : ['dropped', 'cleared', 'done', 'cancelled', 'canceled', 'superseded', 'closed'].includes(word) ? 'dropped'
      : word ? 'pending' : 'unknown';
    return { raw, kind, word };
  }
  return { raw: '', kind: 'unknown', word: '' };
}

/** The first "Base:" or "Base branch:" line, cleaned of list markers and bold. */
export function parseBase(text: string): string | null {
  for (const line of text.split('\n')) {
    const m = /^\s*(?:[-*]\s+)?(?:\*\*|__)?\s*base(?:\s+branch)?\s*(?:\*\*|__)?\s*:\s*(?:\*\*)?\s*(.*)$/i.exec(line);
    if (m && m[1].trim()) return clean(m[1]).replace(/\*\*/g, '').slice(0, 200);
  }
  return null;
}

export function readPlans(dir: string): { ticket: string; file: string; status: PlanStatus; base: string | null }[] {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const m = /^(ROWS-\d+)$/.exec(name);
    if (!m) continue;
    const file = join(dir, name, 'plan.md');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    out.push({ ticket: m[1], file, status: parseStatus(text), base: parseBase(text) });
  }
  return out;
}

const mentionsTicket = (pr: PrLite, ticket: string) => {
  const re = new RegExp(ticket.replace('-', '[-_ ]?') + '(?!\\d)', 'i');
  return re.test(pr.title ?? '') || re.test(pr.headRefName ?? '');
};

export function categorize(kind: PlanStatus['kind'], prs: PrLite[]): PlanCategory {
  const states = prs.map((p) => String(p.state).toUpperCase());
  if (states.includes('OPEN')) return 'open_pr';
  if (states.includes('MERGED')) return 'merged';
  if (kind === 'dropped') return 'dropped';
  if (kind === 'approved') return states.includes('CLOSED') ? 'approved_closed_pr' : 'approved_no_pr';
  return 'pending_or_blocked';
}

/**
 * Every PR (any state, up to 1000) `author` opened in `repo`, via `gh pr list` through src/gh.ts: number, title, state, branches, draft, url.
 *
 * @no-example calls GitHub through gh
 */
export async function fetchPrs(repo: string, author: string): Promise<PrLite[]> {
  // Through src/gh.ts, like every other gh read (silent-exit naming, transient retry, telemetry).
  const out = await ghRun(['pr', 'list', '--repo', repo, '--author', author, '--state', 'all', '--limit', '1000',
    '--json', 'number,title,state,headRefName,baseRefName,isDraft,url'], 'ab plans', 'pr list', 64 << 20);
  return JSON.parse(out);
}


/**
 * `ab plans`: every plan file under plansDir with its status, the PRs whose title or branch names its ticket, the open cards that name the
 * ticket or one of those PRs, and a category (categorize). Returns per-plan rows plus counts and tickets by category. Reads the plan files;
 * writes nothing.
 *
 * @no-example reads plan files from plansDir
 */
export function buildPlansReport(o: { plansDir: string; prs: PrLite[]; openCards: { id: string; group?: string; card_ref?: string | null }[] }) {
  const plans = readPlans(o.plansDir).map((p) => {
    const prs = o.prs.filter((pr) => mentionsTicket(pr, p.ticket)).sort((a, b) => a.number - b.number);
    const nums = prs.map((pr) => String(pr.number));
    const ticketRe = new RegExp(p.ticket.replace('-', '[-_ ]?') + '(?!\\d)', 'i');
    const cards = o.openCards.filter((c) => {
      const hay = [c.id, c.group ?? '', c.card_ref ?? ''].join(' ');
      if (ticketRe.test(hay)) return true;
      // PR numbers only where a card names its PR (group #N / repo#N / pr:repo/N, id ...-prc-N-... / ...-pr-N-...), never a digit run inside a sha.
      return nums.some((n) => new RegExp('^(?:[a-z0-9_.-]+)?#?' + n + '$', 'i').test(String(c.group ?? '').trim())
        || new RegExp('^pr:[^/]+/' + n + '$', 'i').test(String(c.group ?? '').trim())
        || new RegExp('-(?:prc|pr)-' + n + '(?:-|$)').test(String(c.id)));
    }).map((c) => c.id);
    return {
      ticket: p.ticket, file: p.file, status: p.status.raw, status_kind: p.status.kind, base: p.base,
      category: categorize(p.status.kind, prs),
      prs: prs.map((pr) => ({ number: pr.number, state: String(pr.state).toUpperCase(), draft: !!pr.isDraft, base: pr.baseRefName, branch: pr.headRefName, url: pr.url ?? null })),
      open_cards: cards,
    };
  });
  const counts = Object.fromEntries(PLAN_CATEGORIES.map((c) => [c, plans.filter((p) => p.category === c).length]));
  const by_category = Object.fromEntries(PLAN_CATEGORIES.map((c) => [c, plans.filter((p) => p.category === c).map((p) => p.ticket)]));
  return { ok: true, plans_dir: o.plansDir, count: plans.length, counts, by_category, plans };
}

/**
 * A buildPlansReport result as an aligned text table (ticket, category, status, prs, open cards, base; cells cut to 60 chars) and a
 * line of counts per category. Pure.
 *
 * @example
 * ```ts
 * import { plansTable } from './plans-report.ts'
 * const r = { plans: [{ ticket: 'ROWS-1', category: 'open_pr', status_kind: 'approved', prs: [{ number: 12, state: 'OPEN', draft: true }], open_cards: [], base: 'dev' }],
 *   counts: { approved_no_pr: 0, approved_closed_pr: 0, pending_or_blocked: 0, open_pr: 1, merged: 0, dropped: 0 } }
 * const lines = plansTable(r).split('\n')
 * assert.match(lines[0], /^ticket\s+category\s+status\s+prs\s+open cards\s+base$/)
 * assert.match(lines[1], /^ROWS-1\s+open_pr\s+approved\s+#12 open draft\s+-\s+dev$/)
 * assert.match(lines[3], /^approved_no_pr: 0 .* open_pr: 1 /)
 * ```
 */
export function plansTable(r: ReturnType<typeof buildPlansReport>): string {
  const rows = r.plans.map((p) => [p.ticket, p.category, p.status_kind, p.prs.map((x) => '#' + x.number + ' ' + x.state.toLowerCase() + (x.draft ? ' draft' : '')).join(', ') || '-',
    p.open_cards.join(', ') || '-', p.base ?? '-'].map((s) => String(s).slice(0, 60)));
  const head = ['ticket', 'category', 'status', 'prs', 'open cards', 'base'];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((x) => x[i].length)));
  const line = (x: string[]) => x.map((s, i) => s.padEnd(w[i])).join('  ').trimEnd();
  return [line(head), ...rows.map(line), '', PLAN_CATEGORIES.map((c) => c + ': ' + r.counts[c]).join('  ')].join('\n');
}
