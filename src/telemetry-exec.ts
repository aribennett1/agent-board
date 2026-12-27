// Semantic execution records (docs/telemetry.md "Execution records"): pure helpers the shared wrappers use to describe
// a CLI call, a subprocess or a read without storing its content. Everything here is deterministic and content-free:
// argument shapes keep flag names and id-like values only (free text becomes <text:N>, JSON becomes <json:N>), output is
// kept as a sha256 for equality only, and context sections as name + byte count. No I/O except the optional DB lookup
// in previousSame, which callers wrap (telemetry never breaks a caller).
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** Board bot names and other short enums that are safe to keep as-is. */
const SAFE_WORDS = new Set(['Planner', 'QA', 'Engineer', 'dr eggbot', 'Grok Bot', 'high', 'medium', 'low', 'pending', 'posted', 'skipped', 'working', 'done']);
/** An id-like token: card ids, item keys (pr:repo/12), repo#N, ticket keys, SHAs, ISO times. No spaces, at most 100 chars. */
const ID_LIKE = /^(?=.*[-_:#/0-9])[A-Za-z0-9][A-Za-z0-9._:#/@+-]{0,99}$/;

/**
 * A safe structured view of argv (after the command): flags by name, id-like or enum values kept, everything else
 * replaced by its kind and length. Example: ['context','--bot','Engineer','--last','5'] -> ['--bot','Engineer','--last','5'].
 */
export function argsShape(argv: string[]): string[] {
  const out: string[] = [];
  for (const a of argv.slice(1, 21)) {
    if (typeof a !== 'string') continue;
    if (/^--?[A-Za-z][\w-]{0,40}$/.test(a)) out.push(a);
    else if (/^-?\d{1,12}(\.\d+)?$/.test(a) || SAFE_WORDS.has(a) || ID_LIKE.test(a)) out.push(a);
    else if (/^\s*[[{]/.test(a)) out.push(`<json:${Buffer.byteLength(a)}>`);
    else out.push(`<text:${Buffer.byteLength(a)}>`);
  }
  return out;
}

/** Flags present (names only, sorted, deduped): the "mode" of a read, e.g. ['--bot','--full','--no-mark']. */
export function flagSet(argv: string[]): string[] {
  return [...new Set(argv.slice(1).filter((a) => typeof a === 'string' && /^--?[A-Za-z][\w-]{0,40}$/.test(a)))].sort();
}

/**
 * Byte count per section of a text report whose sections start with an upper-case header line ("OPEN CARDS (3)").
 * Returns parallel arrays (telemetry meta keeps arrays of primitives only), at most 20 sections; the rest is '(other)'.
 * Lines before the first header count as '(header)'. Each line counts its UTF-8 bytes plus one for the newline.
 *
 * @example
 * ```ts
 * import { sectionBytes } from './telemetry-exec.ts'
 * assert.deepEqual(sectionBytes('ab context\nOPEN CARDS (1)\n• d1\nASKS:\n  none'), { names: ['(header)', 'OPEN CARDS', 'ASKS'], bytes: [11, 22, 13] })
 * ```
 */
export function sectionBytes(text: string): { names: string[]; bytes: number[] } {
  const names: string[] = ['(header)'];
  const bytes: number[] = [0];
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z][A-Z0-9 '&/,.-]{2,60}?)(?:\s*\(|:?\s*$)/.exec(line);
    if (m && !line.startsWith('•') && /[A-Z]{3}/.test(m[1])) {
      const name = m[1].trim();
      if (names.length < 20) { names.push(name); bytes.push(0); } else if (names[names.length - 1] !== '(other)') { names.push('(other)'); bytes.push(0); }
    }
    bytes[bytes.length - 1] += Buffer.byteLength(line) + 1;
  }
  return { names, bytes };
}

/**
 * Bytes of `ab context` card blocks (a `• id [... closed]` line and its indented lines), split open vs closed. A card is closed when its
 * bullet line has ", closed]"; a block ends at the next bullet or an upper-case section header. Any "• " line counts as a card, so the
 * "• " ask lines under ERIC'S LATEST MESSAGES are counted as open cards too.
 *
 * @example
 * ```ts
 * import { cardBlockBytes } from './telemetry-exec.ts'
 * assert.deepEqual(cardBlockBytes('OPEN\n• d1 [QA]\n  ask\n• d2 [QA, closed]\n  why\nASKS\n  none'), { open_cards: 1, open_card_bytes: 18, closed_cards: 1, closed_card_bytes: 26 })
 * ```
 */
export function cardBlockBytes(text: string): { open_cards: number; open_card_bytes: number; closed_cards: number; closed_card_bytes: number } {
  const r = { open_cards: 0, open_card_bytes: 0, closed_cards: 0, closed_card_bytes: 0 };
  let closed: boolean | null = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('• ')) { closed = /, closed\]/.test(line.slice(0, 200)); if (closed) r.closed_cards++; else r.open_cards++; }
    else if (line && !/^\s/.test(line) && /^[A-Z][A-Z' ]{2,}/.test(line)) closed = null;
    if (closed === null) continue;
    const n = Buffer.byteLength(line) + 1;
    if (closed) r.closed_card_bytes += n; else r.open_card_bytes += n;
  }
  return r;
}

/** Incremental sha256 of everything written to a stream (equality only). */
export function outputHasher() {
  const h = createHash('sha256');
  let n = 0;
  return {
    add(chunk: unknown) {
      try {
        if (typeof chunk === 'string') { h.update(chunk); n++; } else if (chunk instanceof Uint8Array) { h.update(chunk); n++; }
      } catch { /* hashing only */ }
    },
    digest: () => (n ? h.digest('hex').slice(0, 32) : null),
  };
}

/**
 * The latest earlier event with the same kind and args hash in the same scope (session, else bot), and whether its
 * output hash equals this one: the "did this read return anything new" signal. Null when there is no earlier one.
 */
export function previousSame(db: DatabaseSync, q: { source: string; kind: string; argsSha: string; session: string | null; bot: string | null; before: string }):
  { uid: string; at: string; out: string | null; board_rev: string | null } | null {
  const scope = q.session ? 'session_id = ?' : q.bot ? 'session_id IS NULL AND bot = ?' : null;
  if (!scope) return null;
  const r = db.prepare(`SELECT event_uid AS uid, occurred_at AS at, json_extract(meta, '$.out_sha256') AS out, json_extract(meta, '$.board_rev') AS board_rev
    FROM events WHERE source = ? AND kind = ? AND ${scope} AND occurred_at < ? AND json_extract(meta, '$.args_sha256') = ?
    ORDER BY occurred_at DESC LIMIT 1`).get(q.source, q.kind, q.session ?? q.bot, q.before, q.argsSha) as any;
  return r ?? null;
}

// ── refresh cycles ──────────────────────────────────────────────────────
/** One refresh cycle (feed refresh, pr-watch pass): every subprocess started inside it carries its id. */
const cycleStore = new AsyncLocalStorage<{ id: string; name: string }>();
export function withCycle<T>(name: string, id: string, fn: () => T): T {
  return cycleStore.run({ id, name }, fn);
}
export const currentCycle = (): { id: string; name: string } | null => cycleStore.getStore() ?? null;

// ── GitHub operations ───────────────────────────────────────────────────
/**
 * A normalized fingerprint of one gh invocation: the operation (graphql query text with whitespace collapsed and
 * literals kept out, or the REST path with numbers replaced by :n), and the target repo / PR when the args name them.
 * Variable values other than owner/repo/number are not kept.
 */
export function ghOperation(args: string[]): { op: string; op_sha: string; repo: string | null; pr: string | null } {
  const a = args.map(String);
  let op = a.slice(0, 2).join(' ');
  let repo: string | null = null;
  let pr: string | null = null;
  const vals = new Map<string, string>();
  for (let i = 0; i < a.length - 1; i++) {
    if (a[i] === '-f' || a[i] === '-F' || a[i] === '--field' || a[i] === '--raw-field') {
      const m = /^([\w]+)=([\s\S]*)$/.exec(a[i + 1]);
      if (m) vals.set(m[1], m[2]);
    }
    if (a[i] === '--repo' || a[i] === '-R') repo = a[i + 1].split('/').pop() ?? null;
  }
  if (a[0] === 'api' && a[1] === 'graphql') {
    const q = (vals.get('query') ?? '').replace(/\s+/g, ' ').trim();
    const name = /^(query|mutation)\s*(\w+)?/.exec(q);
    op = `graphql ${name?.[1] ?? 'query'}${name?.[2] ? ' ' + name[2] : ''} #${sha(q).slice(0, 12)}`;
    const r = vals.get('r') ?? vals.get('repo') ?? vals.get('name');
    if (r) repo = r;
    const n = vals.get('n') ?? vals.get('number') ?? vals.get('pr');
    if (n && /^\d+$/.test(n)) pr = n;
  } else if (a[0] === 'api') {
    const path = a.slice(1).find((x) => !x.startsWith('-') && /\//.test(x)) ?? '';
    const m = /repos\/[\w.-]+\/([\w.-]+)(?:\/(?:pulls|issues)\/(\d+))?/.exec(path);
    if (m) { repo = m[1]; if (m[2]) pr = m[2]; }
    op = `api ${path.replace(/\?.*$/, '').replace(/\/\d+(?=\/|$)/g, '/:n').replace(/repos\/[\w.-]+\/[\w.-]+/, 'repos/:o/:r')}`;
  } else if (a[0] === 'pr' && /^\d+$/.test(a[2] ?? '')) {
    pr = a[2];
    op = `pr ${a[1]} :n`;
  }
  return { op: op.slice(0, 120), op_sha: sha(op).slice(0, 16), repo, pr: repo && pr ? `${repo}#${pr}` : pr };
}
