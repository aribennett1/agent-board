// @vitest-environment jsdom
// The Others' PRs tab is gone: every teammate-PR question for Eric is on Home, and the nav and PRs page have no
// Others' PRs entry or My PRs | Others' PRs toggle. Old #others / #others-prs / #reviews links open Home.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";

const PR = (n: number) => `https://github.com/example/app/pull/${n}`;
const card = (id: string, extra: object = {}) => ({
  id, card_ref: null, title: `Card ${id}`, question: `Question ${id}?`, context: "Context for Eric on this point.", what_happens_after: "Something happens.",
  options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], created_at: "2026-12-02T15:00:00.000Z", ...extra,
});

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-12-02T15:00:00.000Z",
    decisions: [
      // (a) an open decision on a teammate PR (#301).
      card("decide-301", { card_ref: PR(301), group: "pr:app/301", glance: { pr: { repo: "app", number: 301, link: PR(301) } } }),
      // (b) a QA review card on a teammate PR (#302) with per-finding questions, and a stored draft for it.
      card("qa-302", {
        title: "Review comments: Tax tiers",
        question: "Post these comments?",
        options: [],
        group: "pr:app/302",
        glance: { pr: { repo: "app", number: 302, link: PR(302) } },
        post_comments: [
          { n: 1, label: "#1 c1: Rename the tier", review: "c1", severity: "low", path: "a.php", line: 3, body: "Rename the tier.", status: "pending" },
          { n: 2, label: "#2 c2: Guard the null", review: "c2", severity: "medium", path: "b.php", line: 9, body: "Guard the null.", status: "pending" },
        ],
      }),
    ],
    reviews: [{
      repo: "app", pr: 302, verdict: "2 to post",
      comments: [
        { id: "c1", severity: "low", path: "a.php", line: 3, body: "Rename the tier.", status: "pending" },
        { id: "c2", severity: "medium", path: "b.php", line: 9, body: "Guard the null.", status: "pending" },
      ],
    }],
    glance: {
      waiting: [],
      tickets: [],
      others: [
        { title: "Decide it", author: "sam", who: "Your review requested", link: PR(301) },
        { title: "Tax tiers", author: "sam", who: "Your review requested", link: PR(302) },
        { title: "Docs pass", author: "kai", who: "Your review requested", link: PR(303) },
      ],
    },
    // (c) an open thread question on a teammate PR (#303).
    details: {
      "pr:app/303": {
        thread: [{ at: "2026-12-02T15:05:00.000Z", from: "bot", text: "Ready to approve #303.", question: { id: "q1", text: "Approve the docs pass?", options: [{ id: "o1", label: "Approve" }, { id: "o2", label: "Wait" }] } }],
      },
    },
  } satisfies Board,
}));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.resetModules();
  vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "");
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in tests"))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function renderTabs() {
  const { default: Tabs } = await import("../src/Tabs");
  render(<Tabs />);
}
const nav = () => screen.getByRole("navigation", { name: "Views" });
const current = () => [...nav().querySelectorAll('[aria-current="page"]')].map((b) => b.getAttribute("data-view"));

describe("teammate PR questions live on Home", () => {
  it("shows the decision, the QA card with its findings, and the thread question as open questions", async () => {
    await renderTabs();
    expect(current()).toEqual(["home"]);
    expect(document.querySelector('[data-decision-id="decide-301"]')).not.toBeNull();
    const qa = document.querySelector<HTMLElement>('[data-bot-section="QA"]')!;
    expect(qa.textContent).toContain("Review comments: Tax tiers");
    expect(qa.textContent).toContain("2 open");
    expect(screen.getAllByText("Approve the docs pass?")[0]).toBeTruthy();
    // 301's decision, 302's two findings, 303's thread question: nothing is left for another tab.
    expect(screen.getByRole("status").textContent).toMatch(/^You have 4 things to answer/);
    expect(within(nav()).getByText("Home").closest("button")!.querySelector(".nav-count")?.textContent).toBe("4");
  });

  it("has no Others' PRs entry in the nav and no My PRs | Others' PRs toggle", async () => {
    await renderTabs();
    expect([...nav().querySelectorAll(".nav-item")].map((b) => b.getAttribute("data-view"))).toEqual(["home", "mine", "planner", "notes"]);
    expect(within(nav()).queryByText(/Others/)).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(document.querySelector(".prs-toggle, [data-prs-side]")).toBeNull();
    // My PRs is the plain list: no teammate PR rows there either.
    window.history.replaceState(null, "", "/#mine");
    cleanup();
    await renderTabs();
    expect(current()).toEqual(["mine"]);
    expect(screen.getByRole("heading", { name: "My PRs" })).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText("Docs pass")).toBeNull();
  });

  it("opens old #others, #others-prs and #reviews links on Home, and #prs, #mine, #my-prs on My PRs", async () => {
    for (const [hash, view, want] of [["#others", "home", "#home"], ["#others-prs", "home", "#home"], ["#reviews", "home", "#home"], ["#prs", "mine", "#mine"], ["#mine", "mine", "#mine"], ["#my-prs", "mine", "#mine"]] as const) {
      window.history.replaceState(null, "", `/${hash}`);
      await renderTabs();
      expect(current()).toEqual([view]);
      expect(window.location.hash).toBe(want);
      cleanup();
    }
  });

  it("follows a hash change from #reviews to Home", async () => {
    window.history.replaceState(null, "", "/#mine");
    await renderTabs();
    await act(async () => {
      window.location.hash = "#reviews";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(current()).toEqual(["home"]);
  });

  it("a teammate PR's focus page still opens, with Home as the way back", async () => {
    window.history.replaceState(null, "", "/#pr/app/303");
    await renderTabs();
    expect(current()).toEqual(["home"]);
    expect(screen.getByText("Docs pass")).toBeTruthy();
  });
});
