// @vitest-environment jsdom
// ROWS-5016, Dec 9 2026: Planner reopened an answered card with a thread question; Eric's long answer to it had a "?"
// in it, so it read as a clarifying question, the card stayed on his turn and showed nothing to press
// ("It's showing me a card that I can't do anything with").
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import type { Board, Decision } from "../src/data/types";
import { buildTopics, isClarifying } from "../src/topics";

afterEach(() => cleanup());

const Q_AT = "2026-12-09T17:45:29.570Z";
const card: Decision = {
  id: "planner-rows-5016-no-live-primary", title: "Adding someone who isn't working anywhere right now",
  question: "When the person has no live job anywhere, what should the match-card add do?", context: "Every employee needs one primary job.",
  what_happens_after: "w", card_ref: null, created_at: "2026-12-08T02:33:07.492Z", raised_by: "Planner",
  options: [{ id: "make-primary", label: "Make the new B job the primary" }, { id: "refuse", label: "Refuse the add" }],
  answer: { answer: "custom", answer_label: "Make it primary", answered_by: "app", answered_at: "2026-12-09T17:47:54.788Z" },
} as Decision;
const LONG = "Yes we should make the new job primary But we should Make the code dry so Re-Factor the rehire flow into a service or helper and call it from there and from here does that make sense? Or even better just call the rehire existing flow If we can Tell me what makes sense";

function board(reply: string): Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries"> {
  return {
    decisions: [card],
    details: { [`decision:${card.id}`]: { thread: [
      { at: Q_AT, from: "bot", text: "Your 12:41 answer was on the other card.", status: "waiting:eric", question: { id: "jane-q", text: "When Jane has no live job anywhere, should the match-card add make the new B job her primary?", options: [{ id: "o1", label: "Make it primary" }, { id: "o2", label: "Refuse" }] } },
    ] } },
    asks: [{ id: "a1", at: "2026-12-09T17:47:06.804Z", item_key: `decision:${card.id}`, label: card.title!, kind: "answer", text: reply, reply_to: "jane-q" }],
    ticket_summaries: {},
  } as never;
}
const topicsFor = (reply: string) => buildTopics(board(reply), {}, () => false);

describe("a thread answer with a question mark in it", () => {
  it("counts a long answer that says what to do, so the answered card leaves his turn", () => {
    expect(isClarifying(LONG)).toBe(false);
    const [t] = topicsFor(LONG);
    expect(t.open).toEqual([]);
    expect(t.group).not.toBe("you");
  });

  it("keeps a short or question-only reply as clarifying, so the question stays open", () => {
    expect(isClarifying("What do you mean?")).toBe(true);
    expect(isClarifying('Answer to "Make it primary?": explain it more')).toBe(true);
    expect(isClarifying('Answer to "Make it primary?": Make it primary')).toBe(false);
    expect(topicsFor("What do you mean by live job?")[0].open.map((q) => q.kind)).toEqual(["thread"]);
  });
});

describe("a topic card with nothing left to answer", () => {
  it("still has a reply box that writes to the card's bot", async () => {
    const onMessage = vi.fn(async () => true);
    const [t] = topicsFor(LONG);
    render(<Conversation topics={[{ ...t, group: "you" }]} details={{}} onOpen={() => {}} onAnswerThread={async () => true} onAnswerPlan={async () => true} onAnswerDecision={() => {}} onMessage={onMessage} />);
    const box = await screen.findByLabelText("Reply to Planner");
    fireEvent.change(box, { target: { value: "One more thing: keep the helper small." } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onMessage).toHaveBeenCalledWith(`decision:${card.id}`, "One more thing: keep the helper small.", "Planner"));
  });
});
