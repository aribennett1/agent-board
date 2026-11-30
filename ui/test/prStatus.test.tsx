// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OthersPrs } from "../src/LiveLists";
import type { FeedPr } from "../src/liveLists";
import { othersStatus, qaChipLabel } from "../src/prStatus";

afterEach(cleanup);

const pr = (extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "app", number: 101, title: "Synthetic change", link: "https://github.com/example/app/pull/101", author: "alice", who: "Involves you",
  state: "ready", ci: "passing", unresolved_count: 0, mergeable: "MERGEABLE", my_review: { state: null }, other_requested: [], ...extra,
});
const asked = { who: "Your review requested" };

describe("othersStatus labels", () => {
  it("not reviewed, approved, changes requested, commented", () => {
    expect(othersStatus(pr()).label).toBe("Not reviewed yet");
    expect(othersStatus(pr()).tone).toBe("none");
    expect(othersStatus(pr({ my_review: { state: "APPROVED" } }))).toMatchObject({ label: "Approved by you", tone: "approved", blockers: [] });
    expect(othersStatus(pr({ my_review: { state: "CHANGES_REQUESTED" } }))).toMatchObject({ label: "You requested changes", tone: "changes" });
    expect(othersStatus(pr({ my_review: { state: "COMMENTED" } }))).toMatchObject({ label: "Commented, not approved", tone: "commented" });
  });
  it("a stale approval keeps the label, adds a note and needs approval again", () => {
    const s = othersStatus(pr({ my_review: { state: "APPROVED", stale: true } }));
    expect(s).toMatchObject({ label: "Approved by you", note: "new commits since", blockers: ["Needs your approval"] });
  });
});

describe("othersStatus blockers", () => {
  it("lists every real blocker in order; Author's turn replaces Needs your approval", () => {
    const s = othersStatus(pr({ ...asked, state: "draft", mergeable: "CONFLICTING", ci: "failing", checks: { passed: 1, failed: 2, pending: 0, failing: ["a", "b"] }, unresolved_count: 3, my_review: { state: "CHANGES_REQUESTED" }, other_requested: ["bob", "core-team"] }));
    expect(s.blockers).toEqual(["Draft PR", "Merge conflicts", "2 failing checks", "3 unresolved comments", "Author's turn", "Waiting on bob, core-team"]);
  });
  it("singular forms, running checks, and no Author's turn once commits landed", () => {
    expect(othersStatus(pr({ ci: "failing", checks: { passed: 0, failed: 1, pending: 0, failing: ["a"] }, unresolved_count: 1 })).blockers).toEqual(["1 failing check", "1 unresolved comment"]);
    expect(othersStatus(pr({ ci: "pending" })).blockers).toEqual(["Checks running"]);
    expect(othersStatus(pr({ my_review: { state: "CHANGES_REQUESTED", stale: true } })).blockers).toEqual(["Needs your approval"]);
  });
  it("ready to approve: only Needs your approval; involved but not asked: nothing blocking", () => {
    expect(othersStatus(pr(asked)).blockers).toEqual(["Needs your approval"]);
    expect(othersStatus(pr()).blockers).toEqual([]);
  });
});

describe("qaChipLabel", () => {
  it("shows only when QA draft needs attention", () => {
    expect(qaChipLabel({ done: false, pending: 2, waiting: 0 })).toBe("QA draft ready");
    expect(qaChipLabel({ done: false, pending: 0, waiting: 1 })).toBe("With QA");
    expect(qaChipLabel({ done: true, pending: 0, waiting: 0 })).toBeNull();
    expect(qaChipLabel({ done: false, pending: 0, waiting: 0 })).toBeNull();
    expect(qaChipLabel(undefined)).toBeNull();
  });
});

describe("Others' row", () => {
  const meta = { fetched_at: "2026-11-26T17:41:00.000Z", github: { ok: true }, linear: { ok: true, configured: true } };
  it("shows the status badge and Blocked by, without the old chips", () => {
    render(<OthersPrs items={[pr({ ...asked, ci: "failing", checks: { passed: 0, failed: 1, pending: 0, failing: ["a"] } })]} meta={meta as never} />);
    const row = document.querySelector<HTMLElement>('[data-pr="app/101"]')!;
    expect(within(row).getByText("Not reviewed yet")).toBeTruthy();
    expect(row.querySelector(".blocked-by")?.textContent).toBe("Blocked by: 1 failing check · Needs your approval");
    expect(within(row).queryByText("Ready to approve")).toBeNull();
    expect(row.querySelector(".state-chip")).toBeNull();
    expect(row.querySelector(".ci-chip")).toBeNull();
    expect(within(row).queryByText("Done")).toBeNull();
    expect(within(row).queryByText("Your review requested")).toBeNull();
  });
  it("shows Nothing blocking when approved and clear", () => {
    render(<OthersPrs items={[pr({ my_review: { state: "APPROVED" } })]} meta={meta as never} />);
    expect(document.querySelector(".blocked-by")?.textContent).toBe("Nothing blocking");
  });
});
