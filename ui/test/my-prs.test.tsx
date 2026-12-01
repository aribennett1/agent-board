// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { counts, groupMine, type FeedPr, type FeedThread } from "../src/liveLists";
import { waitPhrase } from "../src/MyPrRow";
import type { MyPrStatus } from "../../src/my-pr-status";

afterEach(cleanup);

const status = (extra: Partial<MyPrStatus> = {}): MyPrStatus => ({ stage: "ready", blockers: [{ who: "reviewers", label: "Waiting on reviewers" }], stalled: null, unattended: null, ...extra });
const pr = (n: number, my_status: MyPrStatus, extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "widgets", number: n, title: `Change ${n}`, link: `https://github.com/acme/widgets/pull/${n}`, author: "me", who: "Involves you",
  state: "ready", ci: "passing", my_status, updated_at: new Date().toISOString(), ...extra,
});
const ok = { fetched_at: "2026-11-30T17:00:00.000Z", github: { ok: true } };

const reviewers = pr(1, status());
const ci = pr(2, status({ blockers: [{ who: "ci", label: "contract-tests failing" }, { who: "engineer", label: "3 review comments to deal with" }, { who: "base", label: "Stacked on #2014 (not merged)", link: "https://github.com/acme/widgets/pull/2014" }] }), { ci: "failing" });
const eric = pr(3, status({ stage: "draft", blockers: [{ who: "eric", label: "Answer: Push the fix?", link: "#decision/push-ok" }, { who: "ci", label: "lint failing" }, { who: "product", label: "Waiting on a Slack reply", link: "https://acme.slack.com/p1" }, { who: "engineer", label: "Merge conflicts with the base branch" }] }), { state: "draft" });

describe("My PRs: who is it waiting on", () => {
  it("groups waiting on you first, then everything that needs someone, then reviewers only", () => {
    expect(groupMine([reviewers, ci, eric]).map((g) => [g.title, g.items.map((p) => p.number)])).toEqual([["Waiting on you", [3]], ["Needs someone", [2]], ["Waiting on reviewers", [1]]]);
  });

  it("the tab count is waiting on you plus needs someone, not the reviewers-only ones", () => {
    expect(counts({ tickets: [], mine: [reviewers, ci, eric], others: [] })).toMatchObject({ mine: 3, mineNeeds: 2, mineEric: 1 });
  });

  it("a PR waiting on you is highlighted and links its card; blockers are an ordered list, no chips, stepper or counts", () => {
    render(<MyPrs items={[reviewers, ci, eric]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/3"]')!;
    expect(row.className).toContain("wait-row-eric");
    expect(row.closest("section")?.getAttribute("aria-label")).toBe("Waiting on you");
    const list = Array.from(row.querySelectorAll(".mypr-block ol li"));
    expect(list.map((li) => li.textContent)).toEqual(["Answer: Push the fix?", "lint failing", "Waiting on a Slack reply", "Merge conflicts with the base branch"]);
    expect(within(row).getByRole("link", { name: "Answer: Push the fix?" }).getAttribute("href")).toBe("#decision/push-ok");
    expect(within(row).getByRole("link", { name: "Waiting on a Slack reply" }).getAttribute("href")).toBe("https://acme.slack.com/p1");
    expect(row.querySelector(".stage-strip, .wait-chip, .wait-note, .ci-chip, .diff")).toBeNull();
    expect(row.textContent).not.toMatch(/comments\b.*files|\d+ files|\d+ reviews|note may be out of date|Engineer:/);
    expect(row.querySelector(".mypr-wait")?.textContent).toBe("You");
  });

  it("columns: state, labels, approved by, changes requested, comments, waiting on", () => {
    const p = pr(20, status({ blockers: [{ who: "reviewers", label: "Ready, reviewers asked: al, bo" }] }), {
      labels: [{ name: "backend", color: "0e8a16" }], approved_by: ["cy", "di"], other_requested: ["al", "bo"],
      change_requests: [{ by: "ann", gist: "Rename the thing", url: "https://github.com/r/1" }, { by: "ed", gist: "" }],
      threads: [], approved: undefined,
    } as Partial<FeedPr>);
    render(<MyPrs items={[p]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/20"]')!;
    const col = (k: string) => row.querySelector<HTMLElement>(`[data-col="${k}"]`)!;
    expect(col("state").textContent).toBe("Ready for review");
    expect(col("labels").textContent).toBe("backend");
    expect(col("approved").textContent).toBe("cy, di");
    expect(col("changes").textContent).toBe("ann: Rename the thing" + "ed");
    expect(within(col("changes")).getByRole("link", { name: "ann" }).getAttribute("href")).toBe("https://github.com/r/1");
    expect(col("waiting").textContent).toBe("Reviewers: al, bo");
    expect(within(row).getByRole("link", { name: "Change 20" }).getAttribute("href")).toContain("/pull/20");
  });

  it("a draft says Draft; an approved PR is still Ready for review", () => {
    render(<MyPrs items={[eric, pr(21, status(), { state: "approved", approved_by: ["cy"] })]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/3"] [data-col="state"]')?.textContent).toBe("Draft");
    expect(document.querySelector('[data-pr="widgets/21"] [data-col="state"]')?.textContent).toBe("Ready for review");
  });

  it("comments: Not answered and Answered lists with our reply, Resolved, and +N more", () => {
    const t = (id: string, extra: Partial<FeedThread> = {}): FeedThread => ({ id, author: `u${id}`, path: "a", url: `https://github.com/c/${id}`, at: "x", gist: `gist ${id}`, resolved: false, reply: null, ...extra });
    const threads = [
      t("1"), t("2"), t("3"), t("4"), t("5"), t("6"),
      t("7", { reply: { gist: "fixed it", at: "y", url: "https://github.com/c/r7" } }),
      t("8", { resolved: true }),
    ];
    render(<MyPrs items={[pr(22, status(), { threads })]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/22"]')!;
    const open = row.querySelector<HTMLElement>('[data-list="not-answered"]')!;
    const done = row.querySelector<HTMLElement>('[data-list="answered"]')!;
    expect(open.querySelectorAll("li")).toHaveLength(3);
    expect(within(open).getByRole("link", { name: "u1" }).getAttribute("href")).toBe("https://github.com/c/1");
    fireEvent.click(within(open).getByRole("button", { name: "+3 more" }));
    expect(open.querySelectorAll("li")).toHaveLength(6);
    const items = Array.from(done.querySelectorAll("li")).map((li) => li.textContent);
    expect(items).toEqual(["u7 gist 7 ↳ We: fixed it reply", "u8 gist 8 ↳ Resolved"]);
    expect(within(done).getByRole("link", { name: "reply" }).getAttribute("href")).toBe("https://github.com/c/r7");
  });

  it("a row from an older feed without the new fields shows dashes", () => {
    render(<MyPrs items={[pr(23, status())]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/23"]')!;
    for (const k of ["approved", "changes", "comments", "labels"]) expect(row.querySelector(`[data-col="${k}"]`)?.textContent).toBe("—");
  });

  it("waiting on maps who to a short phrase", () => {
    const b = (who: any, label = "x", link?: string) => ({ who, label, link });
    expect([waitPhrase(b("eric")), waitPhrase(b("engineer")), waitPhrase(b("ci")), waitPhrase(b("product")), waitPhrase(b("qa"))]).toEqual(["You", "Engineer", "CI", "Product", "QA"]);
    expect(waitPhrase(b("reviewers"), ["a", "b"])).toBe("Reviewers: a, b");
    expect(waitPhrase(b("base", "Behind #2014 (not merged)"))).toBe("#2014 to merge");
    expect(waitPhrase(b("base", "Stacked", "https://github.com/acme/widgets/pull/77"))).toBe("#77 to merge");
  });

  it("the first non-contradicted blocker is who it waits on, linked when it has a link", () => {
    render(<MyPrs items={[ci]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/2"]')!;
    expect(row.querySelector(".mypr-wait")?.textContent).toBe("CI");
    const base = within(row).getByRole("link", { name: "Stacked on #2014 (not merged)" });
    expect(base.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/2014");
    expect(base.getAttribute("target")).toBe("_blank");
  });

  it("drops note-only contradicted blockers from the blocking list", () => {
    const noted = pr(6, status({ blockers: [{ who: "ci", label: "lint failing" }, { who: "qa", label: "Waiting on QA", from_note: true }, { who: "reviewers", label: "Note says waiting on reviewers", contradicted: true }] }));
    render(<MyPrs items={[noted]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/6"]')!;
    expect(Array.from(row.querySelectorAll(".mypr-block ol li")).map((li) => li.textContent)).toEqual(["lint failing", "Waiting on QA"]);
  });

  it("flags a stalled PR and an unattended one", () => {
    const stalled = pr(4, status({ blockers: [{ who: "engineer", label: "Merge conflicts with the base branch" }], stalled: { since: new Date(Date.now() - 2 * 86_400_000).toISOString() } }));
    const u = pr(12, status({ stage: "draft", blockers: [{ who: "product", label: "Waiting on product" }], unattended: { reason: "Only waiting on product's Slack reply (via #A), and no bot is scheduled to follow up." } }), { state: "draft" });
    render(<MyPrs items={[stalled, u]} meta={ok} />);
    expect(within(document.querySelector<HTMLElement>('[data-pr="widgets/4"]')!).getByText("Stalled: nothing for 2d")).toBeTruthy();
    expect(document.querySelector('[data-pr="widgets/12"] .wait-stalled')?.textContent).toBe("Nothing will move this. Only waiting on product's Slack reply (via #A), and no bot is scheduled to follow up.");
  });

  it("a PR waiting only on reviewers looks quiet", () => {
    render(<MyPrs items={[reviewers]} meta={ok} />);
    expect(document.querySelector('[data-pr="widgets/1"]')?.className).toContain("wait-row-calm");
  });

  it("one header row of column names per list", () => {
    render(<MyPrs items={[reviewers, eric]} meta={ok} />);
    const head = document.querySelector(".mypr-head")!;
    expect(Array.from(head.children).map((c) => c.textContent)).toEqual(["PR", "State", "Labels", "Approved by", "Changes requested", "Comments", "Waiting on"]);
  });

  it("the Timeline is collapsed until opened, then loads once and lists events in ET", async () => {
    const events = [{ at: "2026-11-30T01:28:00Z", kind: "opened", who: "me", text: "Opened", url: "https://github.com/x" }, { at: "2026-11-30T02:00:00Z", kind: "review", who: "ann", text: "approved" }];
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ link: "x", events }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<MyPrs items={[pr(30, status())]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/30"]')!;
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole("button", { name: "Expand timeline" }));
    await waitFor(() => expect(row.querySelectorAll(".mypr-timeline li")).toHaveLength(2));
    expect((fetchMock.mock.calls as unknown as string[][])[0][0]).toContain("/__ab/pr-timeline?link=" + encodeURIComponent("https://github.com/acme/widgets/pull/30"));
    expect(row.querySelector(".mypr-timeline li")?.textContent).toBe("Sun 8:28 PM ET me Opened");
    vi.unstubAllGlobals();
  });

  it("a timeline error is shown quietly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "gh: HTTP 504" }), { status: 502 })));
    render(<MyPrs items={[pr(31, status())]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/31"]')!;
    fireEvent.click(within(row).getByRole("button", { name: "Expand timeline" }));
    await waitFor(() => expect(row.querySelector(".mypr-timeline p")?.textContent).toBe("Could not load the timeline (gh: HTTP 504)."));
    vi.unstubAllGlobals();
  });
});
