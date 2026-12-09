// @vitest-environment jsdom
// ROWS-5016, Dec 9 2026: Planner reopened an answered card with a thread question; Eric's long answer to it had a "?"
// in it, so it read as a clarifying question, the card stayed on his turn and showed nothing to press
// ("It's showing me a card that I can't do anything with").
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import type { Ask, Board, Decision } from "../src/data/types";
import { buildTopics, isClarifying, localAnswersNotOnServer } from "../src/topics";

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
    render(<Conversation topics={[t]} details={{}} onOpen={() => {}} onAnswerThread={async () => true} onAnswerPlan={async () => true} onAnswerDecision={() => {}} onMessage={onMessage} />);
    fireEvent.click(screen.getByRole("button", { name: /In progress \(1\)/ }));
    const box = await screen.findByLabelText("Reply to Planner");
    fireEvent.change(box, { target: { value: "One more thing: keep the helper small." } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onMessage).toHaveBeenCalledWith(`decision:${card.id}`, "One more thing: keep the helper small.", "Planner"));
  });
});

// planner-rows-6296-plan-qa1, Dec 9 2026: Planner asked a follow-up on the answered card. Eric first asked for a clearer
// explanation, then picked "OK, send to Engineer"; the card stayed on his list, counted open, with the chip on "Assistant".
describe("a follow-up question on an answered card, answered after a clarifying reply", () => {
  const FQ = "Is the plan itself OK to send to Engineer?";
  const plan: Decision = { ...card, id: "planner-rows-6296-plan-qa1", title: "Company-today plan reworked after QA review", answer: { answer: "custom", answer_label: "Ask Alex first", answered_by: "app", answered_at: "2026-12-09T21:23:19.345Z" } } as Decision;
  const key = `decision:${plan.id}`;
  const thread = [{ at: "2026-12-09T21:25:07.769Z", from: "bot" as const, text: "Got it: nobody touches Alex's branch.", status: "waiting:eric", question: { id: "plan-ok", text: FQ, options: [{ id: "o1", label: "OK, send to Engineer" }, { id: "o4", label: "Changes needed" }] } }];
  const ask = (id: string, at: string, text: string) => ({ id, at, item_key: key, label: plan.title!, kind: "answer" as const, text, reply_to: "plan-ok" });
  const explain = ask("a1", "2026-12-09T21:26:46.314Z", "Please explain this better");
  const topicsOf = (asks: Ask[]) => buildTopics({ decisions: [plan], details: { [key]: { thread } }, asks, ticket_summaries: {} } as never, {}, () => false);

  it("is open after only the clarifying reply, and answered (off his list) once he picks", () => {
    expect(topicsOf([explain])[0].open.map((q) => q.text)).toEqual([FQ]);
    const [t] = topicsOf([explain, ask("a2", "2026-12-09T21:33:19.039Z", "OK, send to Engineer")]);
    expect(t.open).toEqual([]);
    expect(t.group).toBe("progress");
  });

  it("keeps this browser's answer until the board has that same answer, not just an older reply to the question", () => {
    const mine = ask("local-1", "2026-12-09T21:33:19.039Z", "OK, send to Engineer");
    expect(localAnswersNotOnServer([mine], [explain])).toEqual([mine]);
    expect(localAnswersNotOnServer([mine], [explain, { ...mine, id: "16e9d271" }])).toEqual([]);
    expect(topicsOf([explain, ...localAnswersNotOnServer([mine], [explain])])[0].open).toEqual([]);
  });

  it("leaves his list and the count the moment he answers it here", async () => {
    const onAnswerThread = vi.fn(async () => true);
    render(<Conversation topics={topicsOf([explain])} details={{ [key]: { thread } }} onOpen={() => {}} onAnswerThread={onAnswerThread} onAnswerPlan={async () => true} onAnswerDecision={() => {}} onMessage={async () => true} />);
    expect(screen.getByText("1 open")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK, send to Engineer" }));
    await waitFor(() => expect(onAnswerThread).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("0 open")).toBeTruthy());
    expect(screen.getByText("Nothing needs you here.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /In progress \(1\)/ })).toBeTruthy();
  });
});
