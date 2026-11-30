// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Conversation } from "../src/Conversation";
import { buildTopics } from "../src/topics";
import { groupByTicket } from "../src/triage";
import type { Board, Decision } from "../src/data/types";

afterEach(cleanup);

// A bot-setup card (ab raise with no group and no link): about the bot itself, not a ticket or PR.
const setupCard: Decision = {
  id: "qa-setup-token",
  title: "Token for the QA bot",
  raised_by: "QA",
  card_ref: null,
  context: "The QA bot cannot read private repositories yet because it has no access token on the shared machine.",
  question: "Should the QA bot get a read-only token?",
  what_happens_after: "The assistant adds the token for the QA bot.",
  options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
  created_at: "2026-11-26T17:00:00.000Z",
};
const board = { decisions: [setupCard], details: {}, asks: [] } as Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries">;
const noop = async () => true;

describe("bot-setup card without group or link", () => {
  it("shows under the raising bot with no 'undefined' text and no link", () => {
    const topics = buildTopics(board, {}, () => true);
    render(<Conversation topics={topics} onOpen={() => {}} onAnswerThread={noop} onAnswerPlan={noop} onAnswerDecision={() => {}} />);
    const qa = document.querySelector<HTMLElement>('[data-bot-section="QA"]')!;
    expect(qa).not.toBeNull();
    expect(within(qa).getByText("1 open")).toBeTruthy();
    expect(qa.querySelector('[data-topic="decision:qa-setup-token"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("undefined");
    expect(document.body.textContent).not.toContain("null");
    expect(document.querySelectorAll("a.evidence")).toHaveLength(0);
  });

  it("is its own group in the triage queue, titled by the card", () => {
    const [g] = groupByTicket([setupCard]);
    expect(g.key).toBe("decision:qa-setup-token");
    expect(g.title).toBe("Token for the QA bot");
    expect(g.actionable).toHaveLength(1);
  });
});
