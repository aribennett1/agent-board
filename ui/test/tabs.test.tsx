// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";

// A small board instead of the real board.ts; the Board tab only has to show it.
vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-11-10T09:00:00.000Z",
    decisions: [
      {
        id: "single",
        card_ref: null,
        question: "Question single?",
        what_happens_after: "Something happens.",
        options: [{ id: "yes", label: "Yes" }],
        created_at: "2026-11-10T09:00:00.000Z",
      },
    ],
    glance: {
      waiting: [{ title: "Signed NDA", who: "Legal" }],
      tickets: [],
      others: [
        { title: "Fix rounding", author: "sam", who: "Your review requested", link: "https://github.com/acme/api/pull/12" },
        { title: "Docs pass", author: "sam", who: "Waiting on the author", link: "https://github.com/acme/api/pull/13" },
      ],
    },
  } satisfies Board,
}));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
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
const item = (view: string) => nav().querySelector<HTMLButtonElement>(`[data-view="${view}"]`)!;
const side = (s: "mine" | "others") => document.querySelector<HTMLButtonElement>(`[data-prs-side="${s}"]`)!;
const current = () => [...nav().querySelectorAll('[aria-current="page"]')].map((b) => b.getAttribute("data-view"));



describe("Left nav", () => {
  it("opens on Home, with every remaining section in the nav and counts", async () => {
    await renderTabs();
    expect(current()).toEqual(["home"]);
    expect(screen.getByRole("status").textContent).toMatch(/to answer|Nothing to answer/);
    expect(window.location.hash).toBe("");
    fireEvent.click(item("home"));
    expect(window.location.hash).toBe("#home");
    expect([...nav().querySelectorAll(".nav-item")].map((b) => b.getAttribute("data-view"))).toEqual([
      "home",
      "prs",
      "planner",
    ]);
    expect(item("mine")).toBeNull();
    expect(item("others")).toBeNull();
    expect(item("notifications")).toBeNull();
    expect(item("reviews")).toBeNull();
    expect(item("tickets")).toBeNull();
    expect(item("conversation")).toBeNull();
    expect(item("project")).toBeNull();
    expect(item("home").querySelector(".nav-count")?.textContent).toBe("1");
    // Sidebar badges and tab headers show only the Needs-you count; none when it's 0.
    // The PRs entry badges the needs-you items of both lists: one review request here, no PRs of mine.
    expect(item("prs").querySelector(".nav-count")?.textContent).toBe("1");
    // Dr. Assistant is folded into Home; My tickets is hidden for now; the old tabs are gone from the nav.
    expect(item("assistant")).toBeNull();
    expect(item("waiting")).toBeNull();
    expect(current()).toEqual(["home"]);
    expect(document.querySelector('[data-decision-id="single"]')).not.toBeNull();
    // The old Reviews table is gone: review PRs are QA cards on Home, and only Others' PRs lists them as rows.
    expect(screen.queryByRole("heading", { name: "Reviews waiting for your yes" })).toBeNull();
    expect(screen.queryByText("api #12")).toBeNull();
  });

  it("shows only the picked section, keeps it in the hash, and goes back to Home", async () => {
    await renderTabs();
    fireEvent.click(item("prs"));
    expect(current()).toEqual(["prs"]);
    expect(window.location.hash).toBe("#prs");
    expect(screen.getByRole("heading", { name: "PRs" })).toBeTruthy();
    expect(side("mine").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("heading", { name: /Needs you/ })).toBeNull();

    fireEvent.click(side("others"));
    expect(window.location.hash).toBe("#prs");
    expect(current()).toEqual(["prs"]);
    expect(screen.getByText("Docs pass")).toBeTruthy();

    fireEvent.click(item("home"));
    expect(window.location.hash).toBe("#home");
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByText("Docs pass")).toBeNull();
  });

  it("keeps old #assistant, #conversation, #tickets and #waiting links opening Home", async () => {
    window.history.replaceState(null, "", "/#assistant");
    await renderTabs();
    expect(current()).toEqual(["home"]);
    cleanup();
    window.history.replaceState(null, "", "/#tickets");
    await renderTabs();
    expect(current()).toEqual(["home"]);
    expect(item("tickets")).toBeNull();
    expect(window.location.hash).toBe("#home");
    cleanup();
    window.history.replaceState(null, "", "/#waiting");
    await renderTabs();
    expect(current()).toEqual(["home"]);
    cleanup();
    window.history.replaceState(null, "", "/#conversation");
    await renderTabs();
    expect(current()).toEqual(["home"]);
    expect(window.location.hash).toBe("#home");
  });

  it("opens the section named in the hash on load", async () => {
    window.history.replaceState(null, "", "/#planner");
    await renderTabs();
    expect(current()).toEqual(["planner"]);
  });

  it("redirects old My PRs / Others' PRs links to the PRs tab with the right toggle", async () => {
    for (const [hash, want] of [["#others", "others"], ["#others-prs", "others"], ["#mine", "mine"], ["#my-prs", "mine"], ["#reviews", "others"]] as const) {
      window.history.replaceState(null, "", `/${hash}`);
      await renderTabs();
      expect(current()).toEqual(["prs"]);
      expect(side(want).getAttribute("aria-selected")).toBe("true");
      expect(window.location.hash).toBe("#prs");
      cleanup();
    }
  });

  it("remembers the last toggle choice for the PRs entry and #prs", async () => {
    await renderTabs();
    fireEvent.click(item("prs"));
    expect(side("mine").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(side("others"));
    expect(screen.getByText("Docs pass")).toBeTruthy();
    fireEvent.click(item("home"));
    fireEvent.click(item("prs"));
    expect(side("others").getAttribute("aria-selected")).toBe("true");
    cleanup();
    window.history.replaceState(null, "", "/#prs");
    await renderTabs();
    expect(side("others").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: /Others' PRs/ }).textContent).toContain("2");
    expect(screen.getByRole("tab", { name: /My PRs/ }).textContent).toContain("0");
  });

  it("follows a hash change, and an unknown hash means Home", async () => {
    await renderTabs();
    await act(async () => {
      window.location.hash = "#project";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    // No real project is configured, so #project is treated like an unknown hash.
    expect(current()).toEqual(["home"]);
    await act(async () => {
      window.location.hash = "#other";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(current()).toEqual(["home"]);
  });

  it("Reviews and Others' PRs are one list: Others' PRs on the PRs tab, with the review requests grouped first", async () => {
    await renderTabs();
    fireEvent.click(item("prs"));
    fireEvent.click(side("others"));
    expect(window.location.hash).toBe("#prs");
    expect(screen.getByRole("heading", { name: "PRs" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Your review requested" })).toBeTruthy();
    expect(screen.getByText("api #12")).toBeTruthy();
    // The old #reviews link lands on the merged tab.
    await act(async () => {
      window.location.hash = "#reviews";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(current()).toEqual(["prs"]);
    expect(side("others").getAttribute("aria-selected")).toBe("true");
  });

  it("lets the sidebar width be restored from storage and exposes a drag handle", async () => {
    window.localStorage.setItem("action-board:sidebar-width", "360");
    await renderTabs();
    const layout = document.querySelector(".layout") as HTMLElement;
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("360px");
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();
  });
});
