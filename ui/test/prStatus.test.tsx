// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OthersPrs } from "../src/LiveLists";
import type { FeedPr } from "../src/liveLists";
import { didBadge, qaChipLabel, waitingOn, type PrStatus } from "../src/prStatus";

afterEach(cleanup);

const status = (extra: Partial<PrStatus> = {}): PrStatus => ({ did: "commented", rereq_at: null, waiting: ["Author to reply or push"], ...extra });
const pr = (extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "app", number: 101, title: "Synthetic change", link: "https://github.com/example/app/pull/101", author: "alice", who: "Your review requested",
  state: "ready", ci: "passing", unresolved_count: 0, mergeable: "MERGEABLE", pr_status: status(), ...extra,
});

describe("didBadge", () => {
  it("maps each kind to its design label and color", () => {
    expect(didBadge(status({ did: "approved" }))).toMatchObject({ label: "Approved", tone: "green" });
    expect(didBadge(status({ did: "qa_draft" }))).toMatchObject({ label: "QA draft waiting for you", tone: "purple" });
    expect(didBadge(status({ did: "approval_dismissed" }))).toMatchObject({ label: "Approval dismissed by author", tone: "red" });
    expect(didBadge(status({ did: "not_started" }))).toMatchObject({ label: "Requested, not started", tone: "gray" });
  });
  it("adds a Re-requested tag in Eastern time only when the author re-requested", () => {
    expect(didBadge(status()).tag).toBeUndefined();
    expect(didBadge(status({ rereq_at: "2026-11-30T20:51:00Z" })).tag).toBe("Re-requested Nov 30, 3:51 PM");
  });
});

describe("waitingOn", () => {
  it("the first item is the main one and the rest are small print", () => {
    expect(waitingOn(status({ waiting: ["Merge conflicts", "Checks failing", "Draft"] }))).toEqual({ main: "Merge conflicts", rest: ["Checks failing", "Draft"] });
    expect(waitingOn(status({ waiting: [] }))).toEqual({ main: "Nothing", rest: [] });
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
  it("shows what we did and what it waits on, without the old chips", () => {
    render(<OthersPrs items={[pr({ pr_status: status({ did: "qa_draft", rereq_at: "2026-11-30T20:51:00Z", waiting: ["You (QA draft)", "Merge conflicts"] }) })]} meta={meta as never} />);
    const row = document.querySelector<HTMLElement>('[data-pr="app/101"]')!;
    expect(row.querySelector('[data-testid="review-status"]')?.textContent).toBe("QA draft waiting for youRe-requested Nov 30, 3:51 PM");
    expect(row.querySelector(".waiting-on")?.textContent).toBe("Waiting on: You (QA draft) \u00b7 Merge conflicts");
    expect(row.querySelector(".waiting-main")?.textContent).toBe("You (QA draft)");
    expect(row.querySelector(".waiting-rest")?.textContent).toBe(" \u00b7 Merge conflicts");
    expect(row.querySelector(".blocked-by")).toBeNull();
    expect(row.querySelector(".state-chip")).toBeNull();
    expect(row.querySelector(".ci-chip")).toBeNull();
    expect(within(row).queryByText("Your review requested")).toBeNull();
  });
  it("shows no status line when the server sent none (detail fetch failed)", () => {
    render(<OthersPrs items={[pr({ pr_status: undefined })]} meta={meta as never} />);
    expect(document.querySelector(".waiting-on")).toBeNull();
    expect(document.querySelector('[data-testid="review-status"]')).toBeNull();
  });
});
