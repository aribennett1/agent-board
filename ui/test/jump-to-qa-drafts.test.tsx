// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import { jumpToCard } from "../src/jumpToCard";
import { buildTopics } from "../src/topics";
import type { Board, Decision } from "../src/data/types";

// Eric, Dec 23 2026: the "About card qa-pr-2654-drafts" link on QA's notice opened Home with the Planner section
// expanded (ROWS-7238) instead of the QA drafts card. A QA drafts card is one row per finding with no data-decision-id,
// so the jump missed it and left every section it had unfolded open.

const planner: Decision = {
  id: "planner-rows-7238-intake", raised_by: "Planner", title: "ROWS-7238 intake", card_ref: null, context: "Planner needs a call.",
  question: "Take ROWS-7238?", what_happens_after: "", options: [{ id: "y", label: "Yes" }], created_at: "2026-12-23T20:00:00.000Z",
} as Decision;
const finding = (n: number) => ({ n, label: `#${n} c${n}`, severity: "low", path: "app/Accrual.php", line: 10 + n, body: `Comment ${n}?`, status: "pending" as const });
const drafts = {
  id: "qa-pr-2654-drafts", raised_by: "QA", title: "Review comments", question: "Which #2654 review comments should be posted inline on GitHub?",
  context: "", options: [], post_comments: [finding(1), finding(2)], group: "#2654", card_ref: "https://github.com/ROWSHR/rows-backend/pull/2654",
  created_at: "2026-12-23T21:37:00.000Z",
} as unknown as Decision;

const noop = async () => true;
function home() {
  const board = { decisions: [planner, drafts], details: {}, asks: [] } as unknown as Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries">;
  const topics = buildTopics(board, {}, () => true);
  render(
    <div>
      <Conversation topics={topics} reviewKey={(t) => (t.raisedBy === "QA" ? { author: "Alex", number: 2654 } : undefined)} onOpen={() => {}} onAnswerThread={noop} onAnswerPlan={noop} onAnswerDecision={() => {}} />
    </div>,
  );
}
const section = (name: string) => document.querySelector<HTMLElement>(`[data-bot-section="${name}"]`)!;
const headOf = (name: string) => section(name).querySelector(".bot-section-head")!.getAttribute("aria-expanded");

// jumpToCard clicks real toggles and waits for React to re-render between steps, as in the browser. Inside act() React
// would hold those renders until act ends, so the jump runs outside it.
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
async function jump(id: string) {
  const prev = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return await jumpToCard(id);
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = prev;
  }
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("agent-board:convo-collapsed", JSON.stringify(["Planner", "QA"]));
  window.scrollBy = vi.fn() as unknown as typeof window.scrollBy;
});
afterEach(() => cleanup());

describe("Jump from a notice to a QA drafts card", () => {
  it("opens only the QA section and the card's QA row; Planner stays folded", async () => {
    home();
    expect(headOf("Planner")).toBe("false");
    expect(headOf("QA")).toBe("false");
    expect(await jump("qa-pr-2654-drafts")).toBe(true);
    expect(headOf("QA")).toBe("true");
    expect(headOf("Planner")).toBe("false");
    expect(section("Planner").querySelector("[data-decision-id]")).toBeNull();
    const row = section("QA").querySelector<HTMLElement>(".qa-item")!;
    expect(row.querySelector(".qa-row .collapse-chevron")!.getAttribute("aria-expanded")).toBe("true");
    expect(row.querySelector('[data-question-uid="decision:qa-pr-2654-drafts#f1"]')).not.toBeNull();
    expect(row.hasAttribute("data-jump-highlight")).toBe(true);
  });

  it("a card that is not on the board does not jump and unfolds nothing", async () => {
    home();
    expect(await jump("qa-pr-9999-drafts")).toBe(false);
    expect(headOf("Planner")).toBe("false");
    expect(headOf("QA")).toBe("false");
  });
});
