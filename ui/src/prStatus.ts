// Others' PR rows: the classifier lives in src/pr-status.ts (the server runs it and stores pr_status on the row);
// this file only turns that into what the row shows.
import { TIME_ZONE } from "./config";
import { DID, type DidTone, type PrStatus } from "../../src/pr-status";

export type { PrStatus };
export type ReviewBadge = { tone: DidTone; label: string; tag?: string };

const RETIME = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const stamp = (iso: string) => RETIME.format(new Date(iso)).replace(/[\u202f\u00a0]/g, " ");

/** "What we did": one badge, plus a "Re-requested <time>" tag when the author asked again after our last look. */
export function didBadge(s: PrStatus): ReviewBadge {
  return { ...DID[s.did], tag: s.rereq_at ? `Re-requested ${stamp(s.rereq_at)}` : undefined };
}

/** "Waiting on": the main item (first match in priority order) and the rest in small print. */
export const waitingOn = (s: PrStatus): { main: string; rest: string[] } => ({ main: s.waiting[0] ?? "Nothing", rest: s.waiting.slice(1) });

/** Text of the small QA chip, or null when there is nothing to say (no draft, Done, Nothing new). */
export function qaChipLabel(sum?: { done: boolean; pending: number; waiting: number }): string | null {
  if (!sum || sum.done) return null;
  if (sum.pending > 0) return "QA draft ready";
  return sum.waiting > 0 ? "With QA" : null;
}
