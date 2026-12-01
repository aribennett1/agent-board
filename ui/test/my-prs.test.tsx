// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { counts, groupMine, type FeedPr } from "../src/liveLists";
import type { MyPrStatus } from "../../src/my-pr-status";

afterEach(cleanup);

const status = (extra: Partial<MyPrStatus> = {}): MyPrStatus => ({ stage: "ready", waiting_on: "reviewers", blockers: [{ who: "reviewers", label: "Waiting on reviewers" }], stalled: null, ...extra });
const pr = (n: number, my_status: MyPrStatus, extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "widgets", number: n, title: `Change ${n}`, link: `https://github.com/acme/widgets/pull/${n}`, author: "me", who: "Involves you",
  state: "ready", ci: "passing", my_status, updated_at: new Date().toISOString(), ...extra,
});
const ok = { fetched_at: "2026-11-30T17:00:00.000Z", github: { ok: true } };

const reviewers = pr(1, status());
const ci = pr(2, status({ waiting_on: "ci", blockers: [{ who: "ci", label: "contract-tests failing" }, { who: "engineer", label: "3 review comments to deal with" }, { who: "base", label: "Stacked on #2014 (not merged)", link: "https://github.com/acme/widgets/pull/2014" }] }), { ci: "failing" });
const eric = pr(3, status({ stage: "draft", waiting_on: "eric", blockers: [{ who: "eric", label: "Push the fix?", link: "#decision/push-ok" }, { who: "engineer", label: "Merge conflicts" }] }), { state: "draft" });

describe("My PRs: who is it waiting on", () => {
  it("groups waiting on you first, then everything that needs someone, then reviewers only", () => {
    expect(groupMine([reviewers, ci, eric]).map((g) => [g.title, g.items.map((p) => p.number)])).toEqual([["Waiting on you", [3]], ["Needs someone", [2]], ["Waiting on reviewers", [1]]]);
  });

  it("the tab count is waiting on you plus needs someone, not the reviewers-only ones", () => {
    expect(counts({ tickets: [], mine: [reviewers, ci, eric], others: [] })).toMatchObject({ mine: 3, mineNeeds: 2, mineEric: 1 });
  });

  it("a PR waiting on you is highlighted, links its card, and shows the stage strip", () => {
    render(<MyPrs items={[reviewers, ci, eric]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/3"]')!;
    expect(row.className).toContain("wait-row-eric");
    expect(row.closest("section")?.getAttribute("aria-label")).toBe("Waiting on you");
    const lead = row.querySelector(".wait-lead.who-eric")!;
    expect(lead.textContent).toContain("Waiting on: You");
    expect(within(lead as HTMLElement).getByRole("link", { name: "Push the fix?" }).getAttribute("href")).toBe("#decision/push-ok");
    expect(within(row).getByText("Merge conflicts").className).toContain("who-engineer");
    expect(Array.from(row.querySelectorAll(".stage-strip li")).map((li) => [li.textContent, li.className])).toEqual([["Draft", "current"], ["Ready", ""], ["Approved", ""]]);
  });

  it("failing check names, review comments and a stacked base render as chips; the base is a real link", () => {
    render(<MyPrs items={[ci]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/2"]')!;
    expect(row.className).toContain("wait-row-other");
    expect(row.querySelector(".wait-lead")?.textContent).toContain("contract-tests failing");
    expect(within(row).getByText("3 review comments to deal with")).toBeTruthy();
    const base = within(row).getByRole("link", { name: "Stacked on #2014 (not merged)" });
    expect(base.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/2014");
    expect(base.getAttribute("target")).toBe("_blank");
  });

  it("a PR waiting only on reviewers looks quiet", () => {
    render(<MyPrs items={[reviewers]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/1"]')!;
    expect(row.className).toContain("wait-row-calm");
    expect(row.querySelector(".wait-lead")?.className).toContain("who-reviewers");
    expect(row.querySelector(".wait-stalled")).toBeNull();
  });

  it("flags a stalled PR and shows Engineer's note with its warnings", () => {
    const stalled = pr(4, status({
      waiting_on: "engineer", blockers: [{ who: "engineer", label: "Merge conflicts" }],
      stalled: { since: new Date(Date.now() - 2 * 86_400_000).toISOString() },
      note: { bot: "Engineer", text: "rebasing tonight", set_at: new Date(Date.now() - 3 * 3_600_000).toISOString(), card: null, waiting_on: "qa", stale: true, disagrees: true },
    }));
    render(<MyPrs items={[stalled]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/4"]')!;
    expect(within(row).getByText("Stalled: nothing for 2d")).toBeTruthy();
    expect(row.querySelector(".wait-note")?.textContent).toBe("Engineer: rebasing tonight · 3h ago · note may be out of date · the board sees something else");
  });

  it("keeps the title link, labels, lines changed and the expand button", () => {
    render(<MyPrs items={[pr(5, status(), { labels: [{ name: "backend" }], additions: 5, deletions: 2, body: "Body text" })]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/5"]')!;
    expect(within(row).getByRole("link", { name: "Change 5" }).getAttribute("href")).toContain("/pull/5");
    expect(within(row).getByText("backend")).toBeTruthy();
    expect(within(row).getByText("+5")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Expand" })).toBeTruthy();
  });
});
