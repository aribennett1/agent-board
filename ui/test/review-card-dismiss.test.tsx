// @vitest-environment jsdom
// A QA review card on Home is answered finding by finding, so it had no "Not relevant anymore": qa-2084-drafts (Dec 8 2026) could not be
// cleared by Eric after its PR merged. And an answer kept in this browser carries the epoch as its time, which read "Dec 31, 7:00 PM".
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import { whenLabel } from "../src/ItemExpand";
import { localFindingAsks } from "../src/reviewFindings";
import type { Decision } from "../src/data/types";
import type { Topic } from "../src/topics";

afterEach(() => cleanup());

const card: Decision = {
  id: "qa-2084-drafts",
  title: "Review comments: hasLivePrimary() was pasted inside another method's docblock",
  question: "Which #2084 review comments should be posted inline on GitHub?",
  what_happens_after: "Post or Don't post.",
  options: [],
  post_comments: [{ n: 1, label: "#1 c1: hasLivePrimary()", severity: "low", path: "app/A.php", line: 5, body: "x", status: "posted" }],
  group: "#2084",
  card_ref: "https://github.com/ROWSHR/rows-backend/pull/2084",
  created_at: "2026-12-01T22:16:22.169Z",
};

const topic = (over: Partial<Topic> = {}): Topic => ({
  key: `decision:${card.id}`, keys: [`decision:${card.id}`], label: card.title!, ball: "Assistant", statusLine: "", group: "you",
  open: [], answered: [], history: [], at: "", startedAt: "", raisedBy: "QA", ...over,
});

const answers = { onAnswerThread: vi.fn(async () => true), onAnswerPlan: vi.fn(async () => true), onAnswerDecision: vi.fn(), onAnswerFinding: vi.fn(async () => true) };
const show = (chrome: Record<string, unknown>) =>
  render(<Conversation topics={[topic()]} details={{}} onOpen={() => {}} reviewKey={() => ({ number: 2084 })} chrome={chrome as never} {...answers} />);

describe("Not relevant anymore on a review card", () => {
  it("is on the card even with no open finding, and sends the card to onNotRelevant", () => {
    const onNotRelevant = vi.fn();
    show({ onNotRelevant, cardOf: (k: string) => (k === `decision:${card.id}` ? card : undefined) });
    fireEvent.click(screen.getByRole("button", { name: /Expand Review comments/ }));
    fireEvent.click(screen.getByRole("button", { name: "Not relevant anymore" }));
    expect(onNotRelevant).toHaveBeenCalledWith(card);
  });

  it("shows Clearing... while it is in flight, and is absent when the card is not a review card", () => {
    show({ onNotRelevant: vi.fn(), notRelevant: { [card.id]: { status: "clearing", sent: true } }, cardOf: () => card });
    fireEvent.click(screen.getByRole("button", { name: /Expand Review comments/ }));
    expect(screen.getByText("Clearing...")).toBeTruthy();
    cleanup();
    show({ onNotRelevant: vi.fn(), cardOf: () => ({ ...card, post_comments: undefined }) });
    fireEvent.click(screen.getByRole("button", { name: /Expand Review comments/ }));
    expect(screen.queryByRole("button", { name: "Not relevant anymore" })).toBeNull();
  });
});

describe("whenLabel", () => {
  it("is empty for the epoch placeholder and for a missing time, not Dec 31, 7:00 PM", () => {
    expect(whenLabel(new Date(0).toISOString())).toBe("");
    expect(whenLabel("")).toBe("");
    expect(whenLabel("not a date")).toBe("");
    expect(whenLabel("2026-12-01T22:43:05.915Z")).toMatch(/^Dec 1, \d{1,2}:\d\d (AM|PM)$/);
  });

  it("is what an answer kept only in this browser shows: its placeholder time renders as nothing", () => {
    const [ask] = localFindingAsks(new Map([["qa-2084-drafts:1", "Post"]]), [card]);
    expect(ask.at).toBe(new Date(0).toISOString());
    expect(whenLabel(ask.at)).toBe("");
  });
});
