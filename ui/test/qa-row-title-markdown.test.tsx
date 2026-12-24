// @vitest-environment jsdom
// Eric, Dec 24 2026: QA table rows showed "[#2694](https://github.com/...) salaried pay range check looks ready" as raw markdown. The title
// renders its inline markdown; the link opens the PR and does not open or expand the row.
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopicTitle } from "../src/Conversation";

const URL2694 = "https://github.com/ROWSHR/rows-backend/pull/2694";
const TITLE = `[#2694](${URL2694}) salaried pay range check looks ready`;

vi.mock("../src/data/board", () => ({
  board: {
    updated_at: "2026-12-24T21:00:00.000Z",
    decisions: [
      {
        id: "qa-pr-2694-ready-abc1234",
        title: "[#2694](https://github.com/ROWSHR/rows-backend/pull/2694) salaried pay range check looks ready",
        raised_by: "QA",
        card_ref: "https://github.com/ROWSHR/rows-backend/pull/2694",
        context: "The salaried pay range check is ready for your look.",
        question: "Look at it?",
        options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        created_at: "2026-12-24T20:00:00.000Z",
        glance: { pr: { repo: "ROWSHR/rows-backend", number: 2694, link: "https://github.com/ROWSHR/rows-backend/pull/2694" } },
      },
    ],
    glance: { waiting: [], tickets: [], others: [] },
  },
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

describe("TopicTitle", () => {
  it("renders a markdown link as a link; clicking it does not open the item, clicking the words does", () => {
    const onOpen = vi.fn();
    // A React onClick on the parent, like a row that expands on click. React delegates events at the root, so a native listener on the
    // parent sees the bubble before React's stopPropagation runs; a React handler is what the title has to stop.
    const outer = vi.fn();
    render(
      <div onClick={outer}>
        <TopicTitle label={TITLE} onOpen={onOpen} />
      </div>,
    );
    const title = document.querySelector<HTMLElement>(".topic-title")!;
    expect(title.textContent).toBe("#2694 salaried pay range check looks ready");
    expect(title.textContent).not.toContain("](");
    expect(title.tagName).toBe("SPAN");
    expect(title.getAttribute("role")).toBe("button");
    const a = title.querySelector("a")!;
    expect(a.getAttribute("href")).toBe(URL2694);
    expect(a.getAttribute("target")).toBe("_blank");
    fireEvent.click(a);
    expect(onOpen).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();
    fireEvent.click(title);
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(title, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("a title without a link stays a button", () => {
    const onOpen = vi.fn();
    render(<TopicTitle label="QA question 12" onOpen={onOpen} />);
    const title = document.querySelector<HTMLElement>(".topic-title")!;
    expect(title.tagName).toBe("BUTTON");
    expect(title.textContent).toBe("QA question 12");
    fireEvent.click(title);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("QA table row title", () => {
  it("shows the PR link, not raw markdown, and the link does not expand the row", async () => {
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    const row = document.querySelector<HTMLElement>('[data-bot-section="QA"] .qa-row')!;
    expect(row).toBeTruthy();
    const title = row.querySelector<HTMLElement>(".topic-title")!;
    expect(title.textContent).toBe("#2694 salaried pay range check looks ready");
    const a = title.querySelector("a")!;
    expect(a.getAttribute("href")).toBe(URL2694);
    const chevron = row.querySelector<HTMLButtonElement>(".collapse-chevron")!;
    const before = chevron.getAttribute("aria-expanded");
    const hash = window.location.hash;
    fireEvent.click(a);
    expect(row.querySelector(".collapse-chevron")!.getAttribute("aria-expanded")).toBe(before);
    expect(window.location.hash).toBe(hash);
  });
});
