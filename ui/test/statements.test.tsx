// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import { firstSentence, statementsOf } from "../src/StatementFeed";
import { buildTopics } from "../src/topics";
import { needsYou } from "../src/visibility";
import { isActionable } from "../src/triage";
import type { Board, Decision } from "../src/data/types";

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const say = (id: string, bot: string, text: string, at: string, extra: Partial<Decision> = {}): Decision =>
  ({ id, kind: "statement", title: text.split("\n")[0].slice(0, 60), text, raised_by: bot, created_at: at, updated_at: at, card_ref: null, ...extra }) as unknown as Decision;
const card = (id: string): Decision => ({
  id, title: id, card_ref: null, context: "The service needs a decision from you on this point today.", question: `Decide ${id}?`,
  what_happens_after: "The assistant continues.", options: [{ id: "yes", label: "Yes" }], created_at: "2026-11-26T17:00:00.000Z",
});
const board = (decisions: Decision[]) => ({ decisions, details: {}, asks: [] }) as Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries">;
const noop = async () => true;
function show(decisions: Decision[], onDismissStatement?: (d: Decision) => Promise<boolean> | void) {
  const b = board(decisions);
  const open = decisions.filter((d) => needsYou([d], {}).length > 0);
  const topics = buildTopics(b, {}, (d) => open.some((x) => x.id === d.id));
  return render(
    <Conversation topics={topics} statements={decisions} onDismissStatement={onDismissStatement} onOpen={() => {}} onAnswerThread={noop} onAnswerPlan={noop} onAnswerDecision={() => {}} />,
  );
}
const section = (name: string) => document.querySelector<HTMLElement>(`[data-bot-section="${name}"]`)!;

const older = say("qa-say-1", "QA", "Older update from QA", "2026-11-26T10:00:00.000Z");
const newer = say("qa-say-2", "QA", "Newest update from QA", "2026-11-26T12:00:00.000Z", { ref: "https://github.com/ROWSHR/rows-backend/pull/2014" });
const planner = say("planner-say-1", "Planner", "Plan is written and linked", "2026-11-26T11:00:00.000Z");

describe("statement feed on Home", () => {
  it("shows each bot's statements in its own section, newest first", () => {
    show([older, planner, newer]);
    const qa = [...section("QA").querySelectorAll("[data-statement-id]")].map((e) => e.getAttribute("data-statement-id"));
    expect(qa).toEqual(["qa-say-2", "qa-say-1"]);
    expect(within(section("Planner")).getByText("Plan is written and linked")).toBeTruthy();
    expect(section("Planner").querySelector('[data-statement-id="qa-say-1"]')).toBeNull();
    expect(statementsOf([older, newer, planner]).map((d) => d.id)).toEqual(["qa-say-2", "planner-say-1", "qa-say-1"]);
  });

  it("never counts as needs-you: no open count, no your-turn topic, not actionable", () => {
    show([older, newer, card("qa-real")]);
    expect(within(section("QA")).getByText("1 open")).toBeTruthy();
    show([planner]);
    expect(within(section("Planner")).getByText("0 open")).toBeTruthy();
    expect(needsYou([older, newer, planner], {}).length).toBe(0);
    expect(isActionable(older)).toBe(false);
    expect(needsYou([older, card("qa-real")], {}).map((d) => d.id)).toEqual(["qa-real"]);
  });

  it("is a collapsible card shell; long text starts folded and opens to the full text and its ref link", () => {
    const long = say("qa-say-3", "QA", `Long update. ${"More detail follows here. ".repeat(10)}`, "2026-11-26T13:00:00.000Z", { ref: "https://github.com/ROWSHR/rows-backend/pull/9" });
    show([long, newer]);
    const el = document.querySelector<HTMLElement>('[data-statement-id="qa-say-3"]')!;
    expect(el.classList.contains("card-shell")).toBe(true);
    expect(el.classList.contains("is-collapsed")).toBe(true);
    expect(el.querySelector(".statement-text")).toBeNull();
    fireEvent.click(within(el).getByRole("button", { name: /Expand/ }));
    expect(el.querySelector(".statement-text")?.textContent).toContain("More detail follows here.");
    expect(el.querySelector("a")?.getAttribute("href")).toBe("https://github.com/ROWSHR/rows-backend/pull/9");
  });

  it("dismiss calls the handler once and removes the statement; a failed dismiss keeps it and says so", async () => {
    const onDismiss = vi.fn(async (d: Decision) => d.id === "qa-say-1");
    show([older, newer], onDismiss);
    fireEvent.click(within(document.querySelector('[data-statement-id="qa-say-1"]') as HTMLElement).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(document.querySelector('[data-statement-id="qa-say-1"]')).toBeNull());
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss.mock.calls[0][0].id).toBe("qa-say-1");
    fireEvent.click(within(document.querySelector('[data-statement-id="qa-say-2"]') as HTMLElement).getByRole("button", { name: "Dismiss" }));
    await screen.findByText("Could not dismiss, try again");
    expect(document.querySelector('[data-statement-id="qa-say-2"]')).not.toBeNull();
  });

  it("folds the feed to five with a Show more toggle", () => {
    const many = Array.from({ length: 7 }, (_, i) => say(`qa-say-m${i}`, "QA", `Update number ${i} from QA`, `2026-11-26T1${i}:00:00.000Z`));
    show(many);
    expect(section("QA").querySelectorAll("[data-statement-id]").length).toBe(5);
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(section("QA").querySelectorAll("[data-statement-id]").length).toBe(7);
  });

  describe("collapsed line", () => {
    const collapse = (el: HTMLElement) => {
      if (!el.classList.contains("is-collapsed")) fireEvent.click(within(el).getByRole("button", { name: /Collapse/ }));
    };
    const get = (id: string) => document.querySelector<HTMLElement>(`[data-statement-id="${id}"]`)!;

    it("renders a markdown link as an <a>, not raw markdown", () => {
      const t = "[#2084](https://github.com/ROWSHR/rows-backend/pull/2084) c1 is merged. Second sentence here.";
      show([say("qa-say-l", "QA", t, "2026-11-26T13:00:00.000Z")]);
      const el = get("qa-say-l");
      collapse(el);
      const title = el.querySelector(".statement-title")!;
      expect(title.querySelector("a")?.getAttribute("href")).toBe("https://github.com/ROWSHR/rows-backend/pull/2084");
      expect(title.textContent).toBe("#2084 c1 is merged.");
    });

    it("keeps only the first sentence", () => {
      expect(firstSentence("First one here. Second one there.")).toBe("First one here.");
      expect(firstSentence("Line one\nLine two")).toBe("Line one");
    });

    it("trims at a word boundary with an ellipsis, never inside a link", () => {
      const long = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon";
      const cut = firstSentence(long);
      expect(cut.endsWith("…")).toBe(true);
      expect(cut.length).toBeLessThanOrEqual(101);
      expect(long.startsWith(cut.slice(0, -1))).toBe(true);
      expect(long[cut.length - 1]).toBe(" ");
      const linked = `${"word ".repeat(18)}[a long link label](https://example.com/x) tail`;
      const r = firstSentence(linked);
      expect(r.includes("[") ? r.includes("](https://example.com/x)") : true).toBe(true);
      expect(r.endsWith("…")).toBe(true);
    });

    it("expanded shows the text once, without a separate title line", () => {
      const t = `Deploy finished for [#1](https://example.com/1). ${"More detail follows here. ".repeat(10)}`;
      show([say("qa-say-e", "QA", t, "2026-11-26T13:00:00.000Z")]);
      const el = get("qa-say-e");
      expect(el.classList.contains("is-collapsed")).toBe(true);
      fireEvent.click(within(el).getByRole("button", { name: /Expand/ }));
      expect(el.querySelector(".statement-title")).toBeNull();
      expect((el.textContent ?? "").split("Deploy finished for").length - 1).toBe(1);
    });
  });
});
