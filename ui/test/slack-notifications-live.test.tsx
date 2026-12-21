// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board, Decision } from "../src/data/types";
import { BOARD_PATH, VERSION_PATH, resetLiveFeed } from "../src/useLiveBoard";

const slackDraft: Decision = {
  id: "qa-slack-1", kind: "slack_draft", title: "Slack message to #rowsone-product", card_ref: null,
  question: "Send this?", what_happens_after: "", options: [], raised_by: "QA", created_at: "2026-12-21T16:00:00.000Z",
  slack: { channel_id: "C1", channel: "#rowsone-product", text: "Hello team" },
};
const plain: Decision = { id: "one", card_ref: null, question: "Question one?", what_happens_after: "", options: [{ id: "yes", label: "Yes" }], created_at: "2026-12-21T15:00:00.000Z" };
const initial: Board = {
  updated_at: "2026-12-21T16:00:00.000Z",
  decisions: [plain, slackDraft],
  notifications: [{ id: 1, bot: "Planner", text: "Status note", next_update: null, link: null, title: null, created_at: "2026-12-21T16:30:00.000Z", cleared_at: null }],
  glance: { waiting: [], tickets: [] },
};
vi.mock("../src/data/board", () => ({ board: initial }));

let served: Board;
let version = 0;
beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubEnv("ACTION_BOARD_WEBHOOK_URL", "");
  resetLiveFeed();
  served = initial;
  version = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).startsWith(VERSION_PATH)) return new Response(JSON.stringify({ version: String(version) }), { status: 200 });
    if (url === BOARD_PATH) return new Response(JSON.stringify(served), { status: 200 });
    if (String(url).includes("notifications/clear")) return new Response("{}", { status: 200 });
    return new Response("{}", { status: 200 });
  }));
});
afterEach(() => {
  cleanup();
  resetLiveFeed();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function renderTabs() {
  const { default: Tabs } = await import("../src/Tabs");
  render(<Tabs />);
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
}
const feedRows = () => [...screen.getByRole("region", { name: "Notifications" }).querySelectorAll("li")].map((li) => li.getAttribute("data-slack-notice-id") ?? `n${li.getAttribute("data-notice-id")}`);

describe("Slack draft notices on the live board", () => {
  it("pins the open Slack draft above normal notices, jumps to its card from Notes, and clears once Don't send is clicked", async () => {
    await renderTabs();
    expect(feedRows()).toEqual(["qa-slack-1", "n1"]);
    const card = document.querySelector<HTMLElement>('[data-decision-id="qa-slack-1"]');
    expect(document.querySelector('[data-topic="decision:qa-slack-1"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(window.location.hash).toBe("#notes");
    fireEvent.click(screen.getByRole("button", { name: "Jump to card →" }));
    // Not inside act(): act defers React re-renders until it ends, which would hide the unfold from the jump.
    await new Promise((r) => setTimeout(r, 1500));
    expect(window.location.hash).toBe("#home");
    expect(document.querySelector('[data-decision-id="qa-slack-1"]')?.hasAttribute("data-jump-highlight")).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Don't send" }));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(document.querySelector('[data-slack-notice-id="qa-slack-1"]')).toBeNull();
    expect(feedRows()).toEqual(["n1"]);
  });
});
