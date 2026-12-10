import { ID_RE } from './raise-core.ts';

// Shared item-key and `ab say --ref` parsing, used by the CLI and by docs/BOT-RULES.md (via src/bot-rules.ts).
// A wake names each item with one of these keys; bots paste that same key as `ab say --ref` or `ab reply`.

export const ITEM_KEY_KINDS = ['decision', 'ticket', 'pr', 'mypr', 'waiting', 'page', 'prc', 'chk', 'rev', 'attn', 'failure', 'resource', 'blk', 'claude', 'ci'] as const;
export type ItemKeyKind = (typeof ITEM_KEY_KINDS)[number];

/** `decision:<id>`, `pr:<repo>/<n>`, `prc:<repo>/<n>:<comment>`, `chk:<repo>/<n>:<name>`, and the other kinds in ITEM_KEY_KINDS. */
export const ITEM_KEY_RE = new RegExp(`^(${ITEM_KEY_KINDS.join('|')}):.+$`);

/**
 * Build a wake item key. Every producer goes through here so a key can never use a prefix `ab say --ref` refuses:
 * Scripts that call wakeBot directly are checked there too (assertProvableKeys): ops/claude-launch minted `claude:<launch_id>` and ops/ci-wait `ci:<repo>#<n>`,
 * neither in this list, so Engineer's proof `ab say --ref claude:…` was refused bad_ref (Dec 10 2026 5:46 PM ET; 55 claude and 17 ci wake targets could never close).
 * pr-watch minted `blk:` keys that were missing from ITEM_KEY_KINDS, so Engineer's proof `ab say --ref blk:…` was refused bad_ref (Dec 7 2026 9:22 PM ET).
 */
export function itemKey(kind: ItemKeyKind, rest: string): string {
  if (!(ITEM_KEY_KINDS as readonly string[]).includes(kind)) throw new Error(`itemKey: unknown kind ${kind}; add it to ITEM_KEY_KINDS`);
  return `${kind}:${rest}`;
}

export const isHttpRef = (v: string) => /^https?:\/\//.test(v) && !/\s/.test(v);

export function isItemKey(k: string): boolean {
  return typeof k === 'string' && !/\s/.test(k) && ITEM_KEY_RE.test(k);
}

/** Throws when a wake item's key is one its proof `ab say --ref <key>` would refuse, so no producer can hand a bot an unprovable item. */
export function assertProvableKeys(keys: string[]): void {
  const bad = keys.filter((k) => /^[a-z_]+:/.test(k) && parseSayRef(k).kind === 'bad');
  if (bad.length) throw new Error(`wake item key(s) ${bad.join(', ')} would be refused by ab say --ref; use itemKey() and add the kind to ITEM_KEY_KINDS`);
}

/**
 * The stored thread key for an `ab reply` / `ab read` / `ab plan` target.
 * A bare ABC-123 is a ticket; any other bare id is a decision. PR shorthand (`repo#N` or `#N`) is left to the caller.
 * Null when the string is empty, has spaces, or uses an unknown `kind:` prefix.
 */
export function detailKeyOf(k: string): string | null {
  if (typeof k !== 'string' || !k.trim() || /\s/.test(k)) return null;
  if (ITEM_KEY_RE.test(k)) return k;
  if (k.includes(':')) return null;
  return /^[A-Z][A-Z0-9]*-\d+$/.test(k) ? 'ticket:' + k : 'decision:' + k;
}

export type ParsedSayRef =
  | { kind: 'url'; stored: string }
  | { kind: 'card'; id: string; fromKey: boolean }
  | { kind: 'item'; key: string }
  | { kind: 'bad' };

/** Classify `ab say --ref`. A `decision:<card-id>` is stored as the bare card id so proof can match it. */
export function parseSayRef(raw: string): ParsedSayRef {
  if (typeof raw !== 'string' || !raw) return { kind: 'bad' };
  if (isHttpRef(raw)) return { kind: 'url', stored: raw };
  const decision = /^decision:(.+)$/.exec(raw);
  if (decision && ID_RE.test(decision[1]) && !/\s/.test(raw)) return { kind: 'card', id: decision[1], fromKey: true };
  if (isItemKey(raw)) return { kind: 'item', key: raw };
  if (ID_RE.test(raw)) return { kind: 'card', id: raw, fromKey: false };
  return { kind: 'bad' };
}

/** The command that proves a wake item was handled, using its exact key. */
export const proofCommand = (key: string): string => `ab say --ref ${key}`;
export const replyCommand = (key: string): string => `ab reply ${key} "..."`;
