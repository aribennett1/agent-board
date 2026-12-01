// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { counts, groupMine, type FeedPr } from "../src/liveLists";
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

  it("a PR waiting on you is highlighted, links its card, and shows the stage strip", () => {
    render(<MyPrs items={[reviewers, ci, eric]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/3"]')!;
    expect(row.className).toContain("wait-row-eric");
    expect(row.closest("section")?.getAttribute("aria-label")).toBe("Waiting on you");
    const chips = Array.from(row.querySelectorAll(".wait-chip"));
    expect(chips.map((c) => c.textContent)).toEqual(["Answer: Push the fix?", "lint failing", "Waiting on a Slack reply", "Merge conflicts with the base branch"]);
    expect(chips[0].className).toContain("who-eric");
    expect(within(row).getByRole("link", { name: "Answer: Push the fix?" }).getAttribute("href")).toBe("#decision/push-ok");
    expect(within(row).getByRole("link", { name: "Waiting on a Slack reply" }).getAttribute("href")).toBe("https://acme.slack.com/p1");
    expect(within(row).getByText("Merge conflicts with the base branch").className).toContain("who-engineer");
    expect(Array.from(row.querySelectorAll(".stage-strip li")).map((li) => [li.textContent, li.className])).toEqual([["Draft", "current"], ["Ready", ""], ["Approved", ""]]);
  });

  it("failing check names, review comments and a stacked base render as chips; the base is a real link", () => {
    render(<MyPrs items={[ci]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/2"]')!;
    expect(row.className).toContain("wait-row-other");
    expect(Array.from(row.querySelectorAll(".wait-chip")).map((c) => c.textContent)).toContain("contract-tests failing");
    expect(within(row).getByText("3 review comments to deal with")).toBeTruthy();
    const base = within(row).getByRole("link", { name: "Stacked on #2014 (not merged)" });
    expect(base.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/2014");
    expect(base.getAttribute("target")).toBe("_blank");
  });

  it("a PR waiting only on reviewers looks quiet", () => {
    render(<MyPrs items={[reviewers]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/1"]')!;
    expect(row.className).toContain("wait-row-calm");
    expect(row.querySelector(".wait-chip")?.className).toContain("who-reviewers");
    expect(row.querySelector(".wait-stalled")).toBeNull();
  });

  it("flags a stalled PR and shows Engineer's note with its warnings", () => {
    const stalled = pr(4, status({
      blockers: [{ who: "engineer", label: "Merge conflicts with the base branch" }],
      stalled: { since: new Date(Date.now() - 2 * 86_400_000).toISOString() },
      note: { bot: "Engineer", text: "rebasing tonight", set_at: new Date(Date.now() - 3 * 3_600_000).toISOString(), card: null, kinds: ["qa"], stale: true },
    }));
    render(<MyPrs items={[stalled]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/4"]')!;
    expect(within(row).getByText("Stalled: nothing for 2d")).toBeTruthy();
    expect(row.querySelector(".wait-note")?.textContent).toBe("Engineer: rebasing tonight · 3h ago · note may be out of date");
  });

  it("chips from the bot note are marked, and a kind the board contradicts is small with why", () => {
    const noted = pr(6, status({ blockers: [{ who: "ci", label: "lint failing" }, { who: "qa", label: "Waiting on QA", from_note: true }, { who: "reviewers", label: "Note says waiting on reviewers", contradicted: true }] }));
    render(<MyPrs items={[noted]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/6"]')!;
    expect(within(row).getByText("Waiting on QA").closest(".wait-chip")?.textContent).toContain("from the bot's note");
    const small = within(row).getByText("Note says waiting on reviewers").closest(".wait-chip")!;
    expect(small.className).toContain("contradicted");
    expect(small.textContent).toContain("the board sees something else");
    expect(row.className).toContain("wait-row-other");
  });

  it("keeps the title link, labels, lines changed and the expand button", () => {
    render(<MyPrs items={[pr(5, status(), { labels: [{ name: "backend" }], additions: 5, deletions: 2, body: "Body text" })]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="widgets/5"]')!;
    expect(within(row).getByRole("link", { name: "Change 5" }).getAttribute("href")).toContain("/pull/5");
    expect(within(row).getByText("backend")).toBeTruthy();
    expect(within(row).getByText("+5")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Expand" })).toBeTruthy();
  });

  it("product, held and reviewers chips show their since time in ET; the held chip is not waiting on you", () => {
    const iso = "2026-11-30T01:28:00Z"; // Sun 8:28 PM ET
    const draft = pr(10, status({ stage: "draft", blockers: [
      { who: "product", label: "Waiting on product: Round half up or even?", link: "https://acme.slack.com/p1", since: iso },
      { who: "eric", label: "You chose: Keep as draft", link: "#decision/rdy", since: iso, held: true },
    ] }), { repo: "app", state: "draft" });
    const ready = pr(11, status({ blockers: [{ who: "reviewers", label: "Ready, reviewers asked: alice, bob" }] }), { repo: "app" });
    expect(counts({ tickets: [], mine: [draft, ready], others: [] })).toMatchObject({ mineEric: 0 });
    render(<MyPrs items={[draft, ready]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="app/10"]')!;
    const chips = Array.from(row.querySelectorAll(".wait-chip")).map((c) => c.textContent);
    expect(chips).toEqual(["Waiting on product: Round half up or even? · since Sun 8:28 PM ET", "You chose: Keep as draft · since Sun 8:28 PM ET"]);
    expect(row.className).toContain("wait-row-other");
    expect(within(row).getByRole("link", { name: "You chose: Keep as draft" }).getAttribute("href")).toBe("#decision/rdy");
    expect(document.querySelector('[data-pr="app/11"] .wait-chip')?.textContent).toBe("Ready, reviewers asked: alice, bob");
  });

  it("draws a deferred chip with its own class", () => {
    const d = pr(13, status({ stage: "draft", blockers: [{ who: "engineer", label: "Planner deferred: Nudge", deferred: true }] }), { repo: "app", state: "draft" });
    render(<MyPrs items={[d]} meta={ok} />);
    expect(document.querySelector('[data-pr="app/13"] .wait-chip.deferred')?.textContent).toContain("Planner deferred: Nudge");
  });

  it("shows a warn line when nothing will move the PR", () => {
    const u = pr(12, status({ stage: "draft", blockers: [{ who: "product", label: "Waiting on product" }], unattended: { reason: "Only waiting on product's Slack reply (via #A), and no bot is scheduled to follow up." } }), { repo: "app", state: "draft" });
    render(<MyPrs items={[u]} meta={ok} />);
    const warn = document.querySelector<HTMLElement>('[data-pr="app/12"] .wait-stalled')!;
    expect(warn.textContent).toBe("Nothing will move this. Only waiting on product's Slack reply (via #A), and no bot is scheduled to follow up.");
  });
});
