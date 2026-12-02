import type { FeedPr } from "./liveLists";

// What one of Eric's PRs is still missing before it can merge: the rows-backend Review gate's checklist (parsed by
// src/review-gate.ts) plus the two things the gate does not list but that also stop a merge (CI, merge conflicts), which the
// board already knows from the feed. One list, so every view of it (chips, matrix, card) agrees.

export type ReqKey = "changes" | "approvals" | "required" | "qa" | "bugbot" | "security" | "bot" | "ci" | "conflict" | "other";
export type ReqState = "ok" | "missing" | "wait";
/** Who has to act: "you" = Eric or his Engineer bot (fix, push, resolve); "reviewers" = a human must review; "bot" = Cally, Bugbot or Security. */
export type ReqOwner = "you" | "reviewers" | "bot" | "ci";
export type Req = {
  key: ReqKey;
  state: ReqState;
  owner: ReqOwner;
  /** One or two words for a cell or chip ("0/1", "2 asked", "Cally"). */
  short: string;
  /** What is missing, or what is met, in a plain sentence. */
  text: string;
  people?: string[];
  /** The gate comment was written for an older commit, so this gate-derived value may be out of date. */
  stale?: boolean;
};

const BOT_KEY = (name: string): ReqKey => (/bugbot/i.test(name) ? "bugbot" : /security/i.test(name) ? "security" : "other");
const BOT_SHORT: Record<string, string> = { bugbot: "Bugbot", security: "Security" };
const list = (xs: string[]) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** A draft has no gate yet, and a PR the gate has not reported on has only what the feed knows (changes, CI, merge); both leave the other columns empty. */
export function gateReqs(p: FeedPr): Req[] {
  if (p.state === "draft") return [];
  const g = p.gate;
  const stale = g?.stale || undefined;
  const out: Req[] = [];

  const changes = g?.items.find((i) => i.kind === "changes")?.who ?? (p.change_requests ?? []).map((c) => c.by);
  out.push(changes.length
    ? { key: "changes", state: "missing", owner: "you", short: `${changes.length} asked`, text: `Changes requested by ${list(changes)}`, people: changes, stale }
    : { key: "changes", state: "ok", owner: "you", short: "None", text: "No changes requested", stale });

  if (g) {
    const appr = g.items.find((i) => i.kind === "approvals");
    const need = appr?.need ?? g.need;
    const have = appr?.have ?? (p.approved_by ?? []).length;
    out.push(have >= need
      ? { key: "approvals", state: "ok", owner: "reviewers", short: `${have}/${need}`, text: `${have}/${need} human approvals on the current commit`, people: appr?.who, stale }
      : { key: "approvals", state: "missing", owner: "reviewers", short: `${have}/${need}`, text: `Needs ${need - have} more human approval${need - have > 1 ? "s" : ""}`, people: appr?.who, stale });
    if (g.including) {
      const req = g.items.find((i) => i.kind === "required");
      out.push(req && !req.ok
        ? { key: "required", state: "missing", owner: "reviewers", short: g.including, text: `Approval from ${g.including} (required for Tier ${g.tier})`, people: [g.including], stale }
        : { key: "required", state: "ok", owner: "reviewers", short: g.including, text: `${g.including} approved`, people: [g.including], stale });
    }
    for (const i of g.items) {
      if (i.kind === "qa") out.push(i.ok
        ? { key: "qa", state: "ok", owner: "bot", short: i.who![0], text: `${i.who![0]} approved the current commit`, stale }
        : { key: "qa", state: "missing", owner: "bot", short: i.who![0], text: `${i.who![0]} has not reviewed the latest push`, stale });
      else if (i.kind === "bot") {
        const key = BOT_KEY(i.who![0]);
        out.push({ key, state: i.ok ? "ok" : "missing", owner: "bot", short: BOT_SHORT[key] ?? i.who![0], text: i.ok ? `${i.who![0]} passed` : `${i.who![0]} has not passed`, stale });
      } else if (i.kind === "other") out.push({ key: "other", state: i.ok ? "ok" : "missing", owner: "you", short: "Other", text: i.text, stale });
    }
  }

  const c = p.checks;
  if (p.ci === "failing") out.push({ key: "ci", state: "missing", owner: "ci", short: `${c?.failed ?? 1} failing`, text: `${c?.failed ?? 1} failing check${(c?.failed ?? 1) > 1 ? "s" : ""}${c?.failing?.length ? `: ${c.failing.join(", ")}` : ""}` });
  else if (p.ci === "pending") out.push({ key: "ci", state: "wait", owner: "ci", short: `${c?.pending ?? ""} running`.trim(), text: `${c?.pending ?? "Some"} checks still running` });
  else out.push({ key: "ci", state: "ok", owner: "ci", short: "Pass", text: "Checks passed" });

  out.push(p.mergeable === "CONFLICTING"
    ? { key: "conflict", state: "missing", owner: "you", short: "Conflict", text: `Merge conflict with ${p.base || "the base branch"}` }
    : { key: "conflict", state: "ok", owner: "you", short: "Clean", text: "No merge conflicts" });
  return out;
}

/** The one requirement a column shows. The "other" column folds every line the gate listed that we do not know into one cell. */
export function reqFor(rs: Req[], key: ReqKey): Req | undefined {
  if (key !== "other") return rs.find((r) => r.key === key);
  const o = rs.filter((r) => r.key === "other");
  if (!o.length) return undefined;
  const bad = o.filter((r) => r.state !== "ok");
  return { key: "other", state: bad.length ? "missing" : "ok", owner: "you", short: bad.length ? String(bad.length) : "Ok", text: o.map((r) => r.text).join(" · "), stale: o[0].stale };
}

export const missing = (rs: Req[]) => rs.filter((r) => r.state !== "ok");
export const tierLabel = (p: FeedPr) => (p.gate ? `Tier ${p.gate.tier} · ${p.gate.need} approval${p.gate.need > 1 ? "s" : ""}` : p.state === "draft" ? "Draft" : "No gate yet");
/** Why the gate cells are dimmed: the comment names an older commit than the PR head. */
export const staleNote = (p: FeedPr) => (p.gate?.stale ? `The gate was evaluated at ${p.gate.sha}, but the PR head is ${(p.head_sha ?? "").slice(0, 7)}: it has not re-run since the last push.` : undefined);
