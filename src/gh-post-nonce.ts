import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * How the board proves to the gh-guard shim (eric-skills hooks/bin/gh-guard) that a comment or review post is its own, the way
 * hooks/bin/push proves an approved push to git-guard: a one-use nonce FILE bound to the exact argv, named by ERIC_GH_POST_NONCE.
 * The variable alone proves nothing; the shim spends the file on use and strips the variable before the real gh runs.
 * The board posts only text Eric approved (src/message-approval.ts); this is what stops any other path (a bot's own `gh pr comment`).
 */
export const GH_NONCE_ENV = 'ERIC_GH_POST_NONCE';
export const GH_NONCE_TTL_MS = 120_000;
export const ghNonceDir = (): string => process.env.AB_GH_NONCE_DIR || '/workspace/agent-board-data/gh-post-nonce';

/** True for a call that can write (a body on stdin or an explicit POST/PATCH/PUT): only those get a nonce. */
export const mayWrite = (args: string[], input?: string): boolean => input !== undefined || args.some((a) => /^(POST|PATCH|PUT)$/i.test(a) || /^-X(POST|PATCH|PUT)$/i.test(a) || /^--method=(POST|PATCH|PUT)$/i.test(a));

/** Writes the nonce for exactly `args`; returns its id and a function that removes it if the shim never spent it. */
export function mintGhPostNonce(args: string[], caller: string, now = Date.now()): { id: string; release: () => void } {
  const dir = ghNonceDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomBytes(16).toString('hex');
  const path = join(dir, `${id}.json`);
  writeFileSync(path, JSON.stringify({ id, argv_sha256: createHash('sha256').update(args.join('\0')).digest('hex'), expires_at: new Date(now + GH_NONCE_TTL_MS).toISOString(), minted_by: `agent-board ${caller}` }), { mode: 0o600 });
  return { id, release: () => { try { unlinkSync(path); } catch { /* spent by the shim */ } } };
}
