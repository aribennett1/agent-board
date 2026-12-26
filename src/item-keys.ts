import { ID_RE } from './raise-core.ts';

// Shared item-key and `ab say --ref` parsing, used by the CLI and by docs/BOT-RULES.md (via src/bot-rules.ts).
// A wake names each item with one of these keys; bots paste that same key as `ab say --ref` or `ab reply`.

export const ITEM_KEY_KINDS = ['decision', 'ticket', 'pr', 'mypr', 'waiting', 'page', 'prc', 'chk', 'rev', 'attn', 'failure', 'resource', 'blk', 'claude', 'ci', 'boxq'] as const;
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
  // Whitespace is never allowed in a key (isItemKey): encode it, so no producer can mint a key its own proof `ab say --ref` refuses.
  return `${kind}:${rest.replace(/\s/g, percent)}`;
}

const percent = (c: string): string => encodeURIComponent(c).replace(/[!'()*]/g, (x) => '%' + x.charCodeAt(0).toString(16).toUpperCase());
/** Characters a pasted `ab say --ref <key>` cannot carry safely: whitespace, shell metacharacters, quotes, parentheses and the escape character itself. */
const UNSAFE_NAME_CHAR = /[\s%()'"`$&;|<>*?!\\#{}[\]^]/g;

/**
 * `chk:<repo>/<n>:<check name>`. A check name is free text from GitHub ("Flaky Test Check (Run 10)"): whitespace, parentheses, quotes and other shell characters
 * are percent-encoded so the key survives `isItemKey`, `parseSayRef` and an unquoted shell paste. Plain names ("test", "lint/phpstan") are unchanged.
 * Wake keys with a raw space (Dec 10 2026: "Flaky Test Check (Run 5)") crashed every pr-watch pass from Dec 12 2026 9:13 PM ET, when assertProvableKeys began refusing them.
 */
export const checkItemKey = (repo: string, num: number | string, name: string): string => itemKey('chk', `${repo}/${num}:${name.replace(UNSAFE_NAME_CHAR, percent)}`);

/** The check name inside a `chk:` key (decoded), or null for any other key. A key minted before encoding (raw spaces) comes back as written. */
export function checkNameFromKey(key: string): string | null {
  const m = /^chk:[^/]+\/\d+:(.+)$/.exec(key);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

export const isHttpRef = (v: string) => /^https?:\/\//.test(v) && !/\s/.test(v);

/**
 * True for a wake item key: `kind:rest` with a kind in ITEM_KEY_KINDS and no whitespace.
 *
 * @example
 * ```ts
 * import { isItemKey } from './item-keys.ts'
 * assert.equal(isItemKey('prc:rows-backend/12:345'), true)
 * assert.equal(isItemKey('nope:x'), false)
 * assert.equal(isItemKey('pr:a b'), false)
 * ```
 */
export function isItemKey(k: string): boolean {
  return typeof k === 'string' && !/\s/.test(k) && ITEM_KEY_RE.test(k);
}

/** The keys among `keys` that look like `kind:rest` but whose proof `ab say --ref <key>` would be refused. */
export const unprovableKeys = (keys: string[]): string[] => keys.filter((k) => /^[a-z_]+:/.test(k) && parseSayRef(k).kind === 'bad');

/** Why `ab say --ref <key>` refuses this key: the right fix differs (whitespace is encoded by itemKey(); an unknown kind goes in ITEM_KEY_KINDS). */
export function unprovableReason(key: string): string {
  const kind = key.slice(0, key.indexOf(':'));
  if (/\s/.test(key)) return `${key} contains whitespace; build it with itemKey() or checkItemKey(), which encode it`;
  if (!(ITEM_KEY_KINDS as readonly string[]).includes(kind)) return `${key} uses the unknown kind "${kind}"; add the kind to ITEM_KEY_KINDS`;
  return `${key} is not a valid item key; build it with itemKey()`;
}

/** Throws when a wake item's key is one its proof `ab say --ref <key>` would refuse, so no producer can hand a bot an unprovable item. */
export function assertProvableKeys(keys: string[]): void {
  const bad = unprovableKeys(keys);
  if (bad.length) throw new Error(`wake item key(s) would be refused by ab say --ref: ${bad.map(unprovableReason).join('; ')}`);
}

/**
 * The stored thread key for an `ab reply` / `ab read` / `ab plan` target.
 * A bare ABC-123 is a ticket; any other bare id is a decision. PR shorthand (`repo#N` or `#N`) is left to the caller.
 * Null when the string is empty, has spaces, or uses an unknown `kind:` prefix. A valid item key is returned as is.
 *
 * @example
 * ```ts
 * import { detailKeyOf } from './item-keys.ts'
 * assert.equal(detailKeyOf('ROWS-12'), 'ticket:ROWS-12')
 * assert.equal(detailKeyOf('qa-pr-12-ready'), 'decision:qa-pr-12-ready')
 * assert.equal(detailKeyOf('pr:rows-backend/12'), 'pr:rows-backend/12')
 * assert.equal(detailKeyOf('foo:bar'), null)
 * ```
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

/**
 * Classify `ab say --ref`: an http(s) URL, a card (a `decision:<card-id>` is stored as the bare card id so proof can match it; a bare
 * id matching ID_RE is a card too), any other item key, or bad.
 *
 * @example
 * ```ts
 * import { parseSayRef } from './item-keys.ts'
 * assert.deepEqual(parseSayRef('decision:qa-pr-12-ready'), { kind: 'card', id: 'qa-pr-12-ready', fromKey: true })
 * assert.deepEqual(parseSayRef('pr:rows-backend/12'), { kind: 'item', key: 'pr:rows-backend/12' })
 * assert.deepEqual(parseSayRef('rows-backend#12'), { kind: 'bad' })
 * ```
 */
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
