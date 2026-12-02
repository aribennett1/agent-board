// @vitest-environment jsdom
// The My PRs review-gate matrix: one cell per thing the rows-backend Review gate (plus CI and merge) wants, from the gate comment the feed parsed.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import type { FeedPr } from "../src/liveLists";
import { gateReqs, reqFor } from "../src/gateItems";
import { parseReviewGate, withStale } from "../../src/review-gate";
import { readFileSync } from "node:fs";
import { join } from "node:path";

afterEach(cleanup);
const sample = (n: number) => readFileSync(join(process.cwd(), "..", "test/fixtures/review-gate", `rows-backend-${n}.md`), "utf8");
const status = { stage: "ready" as const, blockers: [{ who: "reviewers" as const, label: "Waiting on reviewers" }], stalled: null, unattended: null };
const pr = (n: number, extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "rows-backend", number: n, title: `Change ${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, author: "me", who: "Involves you",
  state: "ready", ci: "passing", checks: { passed: 14, failed: 0, pending: 0, failing: [] }, my_status: status, updated_at: new Date().toISOString(), head_sha: "c3ac645aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ...extra,
});
const ok = { fetched_at: "2026-12-02T17:00:00.000Z", github: { ok: true } };
const cell = (n: number, col: string) => document.querySelector<HTMLElement>(`[data-pr="rows-backend/${n}"] [data-col="${col}"]`)!;
const state = (n: number, col: string) => cell(n, col).querySelector("[data-state]")?.getAttribute("data-state") ?? "none";

describe("gate columns", () => {
  it("PR 2122 (tier 1, changes requested by two, 0/1, bots passed): red for changes and approvals, green for the bots, CI and merge", () => {
    const p = pr(2122, { state: "changes requested", gate: parseReviewGate(sample(2122))! });
    render(<MyPrs items={[p]} meta={ok} />);
    expect(cell(2122, "tier").textContent).toBe("Tier 1");
    expect(cell(2122, "changes").textContent).toBe("✕2 asked");
    expect(cell(2122, "changes").querySelector("[data-state]")?.getAttribute("title")).toBe("Changes requested by abucurows and alexmglover");
    expect(cell(2122, "approvals").textContent).toBe("✕0/1");
    expect(["qa", "bugbot", "security", "ci", "conflict"].map((c) => state(2122, c))).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(state(2122, "required")).toBe("none");
    expect(cell(2122, "required").textContent).toBe("·");
  });

  it("a tier 3 gate with a named approver and a merge conflict; a stale Cally review; a failing and a running check", () => {
    const t3 = pr(2104, { gate: parseReviewGate(sample(2104))!, mergeable: "CONFLICTING", base: "dev" });
    const stale = pr(2103, { gate: parseReviewGate(sample(2103))!, ci: "pending", checks: { passed: 9, failed: 0, pending: 5, failing: [] } });
    const failing = pr(2114, { gate: parseReviewGate(sample(2114))!, ci: "failing", checks: { passed: 12, failed: 2, pending: 0, failing: ["phpstan", "tests"] } });
    render(<MyPrs items={[t3, stale, failing]} meta={ok} />);
    expect(cell(2104, "tier").textContent).toBe("Tier 3");
    expect(cell(2104, "approvals").textContent).toBe("✕1/3");
    expect([state(2104, "required"), cell(2104, "required").textContent]).toEqual(["missing", "✕zedatrix"]);
    expect([state(2104, "conflict"), cell(2104, "conflict").textContent]).toEqual(["missing", "✕Conflict"]);
    expect([state(2103, "qa"), cell(2103, "qa").textContent]).toEqual(["missing", "✕Cally"]);
    expect([state(2103, "ci"), cell(2103, "ci").textContent]).toEqual(["wait", "…5 running"]);
    expect([state(2114, "ci"), cell(2114, "ci").textContent]).toEqual(["missing", "✕2 failing"]);
    expect(cell(2114, "ci").querySelector("[data-state]")?.getAttribute("title")).toBe("2 failing checks: phpstan, tests");
  });

  it("everything met: every gate cell is a tick", () => {
    render(<MyPrs items={[pr(2115, { state: "approved", approved_by: ["vladutdb"], gate: parseReviewGate(sample(2115))! })]} meta={ok} />);
    expect(["approvals", "changes", "qa", "bugbot", "security", "ci", "conflict"].map((c) => state(2115, c))).toEqual(Array(7).fill("ok"));
    expect(cell(2115, "approvals").textContent).toBe("✓1/1");
  });

  it("a line the board does not know shows in the Other column and in the expanded gate list", () => {
    const body = "<!-- review-gate -->\n### Review gate: Tier 2 — 2 human approvals\n\n**Waiting on:**\n- [ ] 0/2 human approvals on the current commit\n- [ ] Legal sign-off\n\n<sub>Evaluated at `c3ac645`.</sub>";
    render(<MyPrs items={[pr(77, { gate: parseReviewGate(body)! })]} meta={ok} />);
    expect([state(77, "other"), cell(77, "other").textContent]).toEqual(["missing", "✕1"]);
    expect(cell(77, "other").querySelector("[data-state]")?.getAttribute("title")).toBe("Legal sign-off");
  });

  it("a draft shows dashes in every gate column and says Draft; a PR the gate has not reported on has no tier but still shows CI and merge", () => {
    render(<MyPrs items={[pr(5, { state: "draft" }), pr(6)]} meta={ok} />);
    expect(["approvals", "required", "changes", "qa", "bugbot", "security", "other", "ci", "conflict"].map((c) => cell(5, c).textContent)).toEqual(Array(9).fill("·"));
    expect(cell(5, "tier").textContent).toBe("Draft");
    expect(cell(6, "tier").textContent).toBe("No gate yet");
    expect(cell(6, "approvals").textContent).toBe("·");
    expect([state(6, "ci"), state(6, "conflict"), state(6, "changes")]).toEqual(["ok", "ok", "ok"]);
  });

  it("a gate written for an older commit is faded and the tier says so; the expanded row explains", () => {
    const g = withStale(parseReviewGate(sample(2122))!, "ffffffffffffffffffffffffffffffffffffffff");
    expect(g.stale).toBe(true);
    render(<MyPrs items={[pr(2122, { gate: g, head_sha: "ffffffffffffffffffffffffffffffffffffffff" })]} meta={ok} />);
    expect(cell(2122, "tier").textContent).toBe("Tier 1 · old");
    expect(cell(2122, "approvals").querySelector(".gm-cell")?.className).toContain("stale");
    expect(cell(2122, "ci").querySelector(".gm-cell")?.className).not.toContain("stale");
    expect(cell(2122, "tier").querySelector(".gm-tier")?.getAttribute("title")).toContain("Tier 1 · 1 approval. The gate was evaluated at c3ac645");
  });
});

describe("gate model", () => {
  it("withStale compares the short evaluated sha with the full head and never flags a comment without one", () => {
    const g = parseReviewGate(sample(2122))!;
    expect(withStale(g, "c3ac645deadbeef").stale).toBeUndefined();
    expect(withStale(g, "abc1234deadbeef").stale).toBe(true);
    expect(withStale({ ...g, sha: undefined }, "abc").stale).toBeUndefined();
    expect(withStale(g, null).stale).toBeUndefined();
  });

  it("an unknown bot is an Other line, not a Bugbot cell; two unknown lines fold into one Other cell", () => {
    const body = "<!-- review-gate -->\n### Review gate: Tier 1 — 1 human approval\n\n**Waiting on:**\n- [ ] Bot review `Some New Bot` passed\n- [x] Legal sign-off\n\n<sub>Evaluated at `abc1234`.</sub>";
    const rs = gateReqs(pr(1, { gate: parseReviewGate(body)! }));
    expect(rs.filter((r) => r.key === "bugbot")).toHaveLength(0);
    expect(reqFor(rs, "other")).toMatchObject({ state: "missing", short: "1" });
  });
});
