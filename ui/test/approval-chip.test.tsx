// @vitest-environment jsdom
// A review request is not "Ready to approve" just because checks are green. The row shows at most one approval chip.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";

const state = vi.hoisted(() => ({ board: undefined as unknown }));
vi.mock("../src/data/board", () => ({
  get board() {
    return state.board;
  },
}));

const pr = (n: number, title: string, who: string, extra: Record<string, unknown> = {}) => ({
  repo: "app",
  number: n,
  title,
  author: "zedatrix",
  who,
  link: `https://github.com/example/app/pull/${n}`,
  state: "ready",
  ci: "passing",
  unresolved_count: 0,
  ...extra,
});

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/#others");
  vi.resetModules();
  vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "");
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in tests"))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function renderApp(board: Board) {
  state.board = board;
  const { default: App } = await import("../src/App");
  render(<App view="others" onSelect={() => {}} />);
}

describe("Others' PR rows show what we did and what they wait on", () => {
  const board = (others: unknown[]): Board => ({ updated_at: "2026-11-24T12:00:00.000Z", decisions: [], glance: { waiting: [], tickets: [], others: others as never } });
  const st = (did: string, waiting: string[]) => ({ pr_status: { did, rereq_at: null, waiting } });

  it("a clean review request is Requested, not started, waiting on QA, with no Ready chip", async () => {
    await renderApp(board([pr(1880, "W-4 amounts missing after hire", "Your review requested", st("not_started", ["QA (not woken)"]))]));
    const row = screen.getByText("W-4 amounts missing after hire").closest("li")!;
    expect(within(row).getByText("Requested, not started")).toBeTruthy();
    expect(row.querySelector(".waiting-on")?.textContent).toBe("Waiting on: QA (not woken)");
    expect(screen.queryByText("Ready to approve")).toBeNull();
  });

  it("the main waiting-on item is first, the others follow in small print", async () => {
    await renderApp(board([
      pr(1, "Failing checks", "Your review requested", st("approved", ["Checks failing", "Other reviewers (ann)"])),
      pr(2, "A draft", "Your review requested", st("changes", ["Author to reply or push", "Draft"])),
    ]));
    const by = (t: string) => screen.getByText(t).closest("li")!.querySelector(".waiting-on")?.textContent;
    expect(by("Failing checks")).toBe("Waiting on: Checks failing \u00b7 Other reviewers (ann)");
    expect(by("A draft")).toBe("Waiting on: Author to reply or push \u00b7 Draft");
  });
});
