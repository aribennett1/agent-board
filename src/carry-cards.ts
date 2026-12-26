// ab carry-cards: keep still-open Engineer review-comment cards (engineer-prc-<pr>-<comment id>) visible after a push that
// moves the PR's stamped SHA without settling them (a standing fix: flaky test, coverage, Pint, PHPStan, base merge).
//
// cardStale (ui/src/triage.ts) hides a card whose sha is not its group's stamp. carry-cards does not rewrite the card's sha (the
// commit the review comment was about stays on record); it records carried_sha = the new stamped SHA, and cardStale lets a
// non-push card through while carried_sha matches the stamp. The next stamp that moves past carried_sha hides it again, unless it
// is carried again. Only cards hidden ONLY because their stamp moved are carried: answered, superseded, cleared, parked-note and
// push cards are left alone.

type Json = Record<string, any>;

export const sameShaLoose = (a: unknown, b: unknown): boolean => {
  const x = String(a ?? '').replace(/[^a-fA-F0-9]/g, '').toLowerCase(), y = String(b ?? '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  if (x.length < 7 || y.length < 7) return x.length > 0 && x === y;
  return x.slice(0, Math.min(x.length, y.length)) === y.slice(0, Math.min(x.length, y.length));
};

const isPush = (d: Json) => /\bpush\b/i.test(`${d.title ?? ''} ${d.question ?? ''}`);

/** Stamp of the card's own group, else of the same PR under its other spellings (#N, rows-backend#N, N). */
export function stampFor(b: Json, d: Json, pr: number): { key: string; sha: string } | null {
  const stamps: Json = b.stamps ?? {};
  const keys = [d.group, `#${pr}`, `rows-backend#${pr}`, String(pr)].filter((k) => typeof k === 'string');
  for (const k of keys) if (typeof stamps[k] === 'string' && stamps[k]) return { key: k, sha: stamps[k] };
  return null;
}

/**
 * ab carry-cards for PR `pr` at the newly stamped `sha`: each open engineer-prc-<pr>-<comment> card hidden only because its group's stamp
 * moved to sha gets carried_from / carried_sha / carried_at set (mutates b unless dryRun). Answered, superseded, push, sha-less, already
 * carried and otherwise-closed cards are skipped with a reason. Returns {carried: [{id, from, to}], skipped: [{id, why}]}. Writes nothing
 * else: the caller stores b.
 *
 * @example
 * ```ts
 * import { carryCards } from './carry-cards.ts'
 * const b: any = { stamps: { '#12': 'bbbbbbb1' }, decisions: [{ id: 'engineer-prc-12-99', sha: 'aaaaaaa1', group: '#12' }, { id: 'engineer-prc-12-98', answer: {} }] }
 * const r = carryCards(b, 12, 'bbbbbbb1', () => true, true)
 * assert.deepEqual(r.carried, [{ id: 'engineer-prc-12-99', from: 'aaaaaaa1', to: 'bbbbbbb1' }])
 * assert.deepEqual(r.skipped, [{ id: 'engineer-prc-12-98', why: 'answered' }])
 * assert.equal(b.decisions[0].carried_sha, undefined)
 * ```
 */
export function carryCards(b: Json, pr: number, sha: string, isOpen: (d: Json) => boolean, dryRun = false) {
  const re = new RegExp(`^engineer-prc-${pr}-\\d+$`);
  const carried: Json[] = [], skipped: Json[] = [];
  for (const d of Array.isArray(b.decisions) ? b.decisions : []) {
    if (!d || !re.test(String(d.id))) continue;
    const skip = (why: string) => skipped.push({ id: d.id, why });
    if (d.answer) { skip('answered'); continue; }
    if (d.superseded_by) { skip('superseded by ' + d.superseded_by); continue; }
    if (isPush(d)) { skip('push card'); continue; }
    if (!d.sha) { skip('no sha: not hidden by a stamp'); continue; }
    const st = stampFor(b, d, pr);
    if (!st) { skip('no stamp for its group'); continue; }
    if (!sameShaLoose(st.sha, sha)) { skip(`stamp for ${st.key} is ${st.sha.slice(0, 9)}, not ${sha.slice(0, 9)}`); continue; }
    if (sameShaLoose(d.sha, st.sha)) { skip('already on the stamped sha'); continue; }
    if (d.carried_sha && sameShaLoose(d.carried_sha, st.sha)) { skip('already carried to the stamped sha'); continue; }
    if (!isOpen(d)) { skip('not open for another reason'); continue; }
    if (!dryRun) { d.carried_from = d.carried_sha ?? d.sha; d.carried_sha = st.sha; d.carried_at = new Date().toISOString(); }
    carried.push({ id: d.id, from: String(d.sha).slice(0, 9), to: st.sha.slice(0, 9) });
  }
  return { carried, skipped };
}
