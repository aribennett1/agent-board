import type { Board, Decision, Tier } from "./data/types";
import { isUndoPassCard, isYourTurn } from "./cardLifecycle";

export const TIERS: Tier[] = ["blocking", "quick", "decision", "fyi"];

export const TIER_LABEL: Record<Tier, string> = {
  blocking: "Blocking",
  quick: "Quick taps",
  decision: "Decisions",
  fyi: "FYI",
};

export function effectiveTier(d: Pick<Decision, "tier">): Tier {
  return d.tier && TIERS.includes(d.tier) ? d.tier : "decision";
}

export function sameSha(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const x = a.replace(/[^a-fA-F0-9]/g, "").toLowerCase();
  const y = b.replace(/[^a-fA-F0-9]/g, "").toLowerCase();
  if (x.length < 7 || y.length < 7) return x.length > 0 && x === y;
  const n = Math.min(x.length, y.length);
  return x.slice(0, n) === y.slice(0, n);
}

export type StaleContext = {
  stamps?: Record<string, string>;
  heads?: Record<string, string>;
  /** Server-computed (src/merge-only-cards.ts markMergeOnly): stamp-stale open cards passed only by merge-only commits since their carried_sha or sha (the same rule the stored carry uses), one per comment. */
  merge_only?: string[];
  /** Server-computed: stamp-stale cards raised on a commit newer than the stamp. */
  card_newer?: string[];
  /** Server-computed (src/base-gate.ts markBaseGated): open QA review-comment cards held because their teammate PR targets this base, not dev. */
  base_gated?: Record<string, string>;
};

/**
 * The inputs cardStale reads from a board: its stamps and heads, plus the server's read-time marks (merge_only and card_newer from
 * src/merge-only-cards.ts, base_gated from src/base-gate.ts). Absent marks stay undefined.
 *
 * @example
 * ```ts
 * import { cardStale, staleContext } from '../../src/ui-modules.ts'
 * const ctx = staleContext({ stamps: {}, heads: {}, base_gated: { 'qa-pr-12-drafts': 'feature/x' } })
 * assert.deepEqual(ctx.base_gated, { 'qa-pr-12-drafts': 'feature/x' })
 * assert.equal(ctx.merge_only, undefined)
 * assert.deepEqual(cardStale({ id: 'qa-pr-12-drafts' }, ctx), { stale: true, reason: 'base_not_dev: the PR targets feature/x, not dev' })
 * assert.deepEqual(cardStale({ id: 'qa-pr-13-drafts' }, ctx), { stale: false })
 * ```
 */
export function staleContext(board: Pick<Board, "stamps" | "heads"> & { merge_only?: string[]; card_newer?: string[]; base_gated?: Record<string, string> }): StaleContext {
  return { stamps: board.stamps, heads: board.heads, merge_only: board.merge_only, card_newer: board.card_newer, base_gated: board.base_gated };
}

export function isPushCard(d: Pick<Decision, "title" | "question" | "sha"> & { id?: string; raised_by?: string | null; kind?: string | null }): boolean {
  // A QA or review card (ready, drafts, ...) asks Eric to look over a PR, never to push; its title carries the PR's title (#2520 "device push
  // token endpoints"; qa-pr-2562-drafts, Dec 24 2026). Mirrors src/raise-core.ts isPushCard.
  if (d.raised_by === "QA" || /^qa-/i.test(String(d.id ?? "")) || d.kind === "review") return false;
  return /\bpush\b/i.test(`${d.title ?? ""} ${d.question ?? ""}`);
}

export function cardStale(d: Decision, ctx: StaleContext = {}): { stale: boolean; reason?: string } {
  if (d.superseded_by) return { stale: true, reason: d.stale_reason || `Superseded by ${d.superseded_by}` };
  // A QA review-comment card for a teammate PR that does not target dev is held off Home until it does (Eric, Dec 29 2026; src/base-gate.ts).
  const gatedBase = ctx.base_gated?.[d.id];
  if (gatedBase) return { stale: true, reason: `base_not_dev: the PR targets ${gatedBase}, not dev` };
  // An undo-pass card names a commit that cannot be stamped until Eric says yes, so the older stamp or PR head never hides it.
  // It goes stale only when ab stamp / ab heads records a different sha (superseded_by "sha-changed", above).
  if (isUndoPassCard(d)) return { stale: false };
  const key = d.group;
  if (d.sha && key && ctx.stamps?.[key] && !sameSha(d.sha, ctx.stamps[key])) {
    // Only merges moved the PR since the card was raised, and the card still has something open for Eric: it stays visible.
    if (ctx.merge_only?.includes(d.id) && !isPushCard(d)) return { stale: false };
    // Carried by `ab carry-cards` after a push that moved the stamp without settling the card (src/carry-cards.ts), or by the merge-only
    // carry at ab stamp / feed refresh / ab gh-refresh (src/merge-only-cards.ts carryMergeOnly): visible while
    // carried_sha is the current stamp. A later stamp that moves past it hides the card again.
    if (d.carried_sha && sameSha(d.carried_sha, ctx.stamps[key]) && !isPushCard(d)) return { stale: false };
    const stamp = ctx.stamps[key].slice(0, 9);
    // "Moved to" is wrong when the card was raised on a newer commit than the stamp (#2035 at c91195d06, stamped 0e7a3fcb7).
    if (ctx.card_newer?.includes(d.id)) return { stale: true, reason: `Card is on ${d.sha.slice(0, 9)}, newer than the stamped ${stamp}` };
    return { stale: true, reason: `Stamped SHA moved to ${stamp}` };
  }
  if (d.sha && key && ctx.heads?.[key] && !sameSha(d.sha, ctx.heads[key]) && isPushCard(d)) {
    return { stale: true, reason: `PR head is now ${ctx.heads[key].slice(0, 9)}, not the stamped ${d.sha.slice(0, 9)}` };
  }
  return { stale: false };
}

export function isActionable(d: Decision, ctx: StaleContext = {}, appAnswered: Record<string, unknown> = {}): boolean {
  // The shared card lifecycle: answered, settled (every finding of a review card settled, src/board-view.ts), his note
  // parked with the bot, or answered / noted in this browser on the card as it is now (a re-raise after a note shows it).
  const local = Object.prototype.hasOwnProperty.call(appAnswered, d.id) ? (appAnswered[d.id] ?? true) : undefined;
  if (!isYourTurn(d, local)) return false;
  if (cardStale(d, ctx).stale) return false;
  return true;
}

export function sortTriage<T extends Decision>(cards: readonly T[]): T[] {
  const rank = (t: Tier) => TIERS.indexOf(t);
  return [...cards].sort((a, b) => {
    const tr = rank(effectiveTier(a)) - rank(effectiveTier(b));
    if (tr) return tr;
    const u = (b.unblocks ?? 0) - (a.unblocks ?? 0);
    if (u) return u;
    return (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0);
  });
}

export function groupKey(d: Decision): string {
  if (d.group) return d.group;
  if (d.glance?.pr) return `pr:${d.glance.pr.repo ?? "app"}/${d.glance.pr.number}`;
  if (d.glance?.ticket?.id) return `ticket:${d.glance.ticket.id}`;
  return `decision:${d.id}`;
}

export type TicketGroup<T extends Decision = Decision> = {
  key: string;
  title: string;
  ticketId?: string;
  ticketSummary?: string;
  cards: T[];
  actionable: T[];
  stale: T[];
  bestTier: Tier;
  maxUnblocks: number;
  oldest: string | undefined;
};

export function groupByTicket<T extends Decision>(
  cards: readonly T[],
  ctx: StaleContext = {},
  appAnswered: Record<string, unknown> = {},
): TicketGroup<T>[] {
  const map = new Map<string, T[]>();
  for (const d of cards) {
    const k = groupKey(d);
    const arr = map.get(k) ?? [];
    arr.push(d);
    map.set(k, arr);
  }
  const groups: TicketGroup<T>[] = [];
  for (const [key, list] of map) {
    const sorted = sortTriage(list);
    const actionable = sorted.filter((d) => isActionable(d, ctx, appAnswered) && d.section !== "assistant");
    const stale = sorted.filter((d) => cardStale(d, ctx).stale);
    const first = sorted[0];
    // Groups with nothing to answer (all stale, or only FYI left unanswered) should not jump the queue.
    const forRank = actionable;
    const bestTier = forRank.reduce<Tier>((best, d) => {
      const t = effectiveTier(d);
      return TIERS.indexOf(t) < TIERS.indexOf(best) ? t : best;
    }, "fyi");
    groups.push({
      key,
      title: first?.glance?.pr
        ? `#${first.glance.pr.number}`
        : (first?.glance?.ticket?.id ?? first?.title ?? key),
      ticketId: first?.glance?.ticket?.id,
      ticketSummary: first?.glance?.ticket?.summary,
      cards: sorted,
      actionable,
      stale,
      bestTier,
      maxUnblocks: forRank.reduce((n, d) => Math.max(n, d.unblocks ?? 0), 0),
      oldest: (forRank.length ? forRank : sorted).map((d) => d.created_at).filter(Boolean).sort()[0],
    });
  }
  groups.sort((a, b) => {
    const aOpen = a.actionable.length > 0;
    const bOpen = b.actionable.length > 0;
    if (aOpen !== bOpen) return aOpen ? -1 : 1;
    const tr = TIERS.indexOf(a.bestTier) - TIERS.indexOf(b.bestTier);
    if (tr) return tr;
    const u = b.maxUnblocks - a.maxUnblocks;
    if (u) return u;
    return (Date.parse(a.oldest ?? "") || 0) - (Date.parse(b.oldest ?? "") || 0);
  });
  return groups;
}

export function nextFiveMinutes<T extends Decision>(
  cards: readonly T[],
  ctx: StaleContext = {},
  appAnswered: Record<string, unknown> = {},
  n = 5,
): T[] {
  return sortTriage(
    cards.filter((d) => isActionable(d, ctx, appAnswered) && effectiveTier(d) === "quick" && d.section !== "assistant"),
  ).slice(0, n);
}
