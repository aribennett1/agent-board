// @vitest-environment jsdom
// A note on a review finding hides the Post box right away. A later plain bot reply
// (no draft rewrite, so revision_at is unchanged) must bring the box back — same
// your-turn rule on Home and the QA tab. The session's "just sent" state used to
// keep the controls hidden.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation, sentHolds } from "../src/Conversation";
import { botRepliedAfter } from "../src/cardLifecycle";
import type { Decision, ItemDetail } from "../src/data/types";
import type { Topic, TopicQuestion } from "../src/topics";
import { sentKey } from "../src/topics";

afterEach(() => cleanup());

const NOTE = "Did we already post this one?";
const NOTE_AT = "2026-12-02T14:57:39.629Z";
const REPLY_AT = "2026-12-02T14:58:17.134Z";

function findingCard(): Decision {
  return {
    id: "qa-4242-drafts",
    title: "Review comments: helper() is listed twice",
    question: "Should the comment be posted inline on GitHub?",
    context: "QA drafted one comment on #4242.",
    what_happens_after: "Post or Don't post, or write a note.",
    options: [],
    post_comments: [
      {
        n: 1,
        label: "#1 c1: helper() is listed twice",
        severity: "low",
        path: "src/a.php",
        line: 5,
        body: "What do you think about using the existing helper?",
        status: "pending",
      },
    ],
    group: "#4242",
  };
}

function openQuestion(d: Decision): TopicQuestion {
  const f = d.post_comments![0];
  return {
    uid: `decision:${d.id}#f1`,
    label: "#1",
    text: f.label!,
    context: d.context,
    itemKey: `decision:${d.id}`,
    kind: "finding",
    decision: d,
    finding: { ...f, n: 1 },
    options: [],
  };
}

function topic(over: Partial<Topic> = {}): Topic {
  const d = findingCard();
  const q = openQuestion(d);
  return {
    key: `decision:${d.id}`,
    keys: [`decision:${d.id}`],
    label: d.title!,
    ball: "You",
    statusLine: "Your turn: 1 to answer.",
    group: "you",
    open: [q],
    answered: [],
    history: [],
    at: NOTE_AT,
    startedAt: NOTE_AT,
    raisedBy: "QA",
    ...over,
  };
}

const answers = {
  onAnswerThread: vi.fn(async () => true),
  onAnswerPlan: vi.fn(async () => true),
  onAnswerDecision: vi.fn(),
  onAnswerFinding: vi.fn(async () => true),
};

describe("sentHolds", () => {
  const q = { uid: "decision:qa-4242-drafts#f1" };
  const key = sentKey(q);
  const sent = { [key]: NOTE };

  it("hides the question after a send with no later bot reply", () => {
    expect(sentHolds(q, sent, { [key]: NOTE_AT }, [])).toBe(true);
    expect(sentHolds(q, sent, { [key]: NOTE_AT }, [[{ from: "bot", at: REPLY_AT, status: "working", text: "Looking." }]])).toBe(true);
    expect(sentHolds(q, sent, { [key]: NOTE_AT }, [[{ from: "bot", at: "2026-12-02T14:57:00.000Z", text: "Earlier." }]])).toBe(true);
  });

  it("drops the hide once a plain bot reply is on the thread after the send", () => {
    expect(botRepliedAfter([{ from: "bot", at: REPLY_AT, text: "No, it hasn't gone up." }], NOTE_AT)).toBe(true);
    expect(sentHolds(q, sent, { [key]: NOTE_AT }, [[{ from: "bot", at: REPLY_AT, text: "No, it hasn't gone up. The draft is still waiting on your Post or Don't post." }]])).toBe(false);
  });
});

describe("Conversation after a bot hands a note back", () => {
  it("shows the Post / Don't post box and reply box again, and counts the finding as open", async () => {
    const t = topic();
    const { rerender } = render(
      <Conversation
        topics={[t]}
        details={{}}
        onOpen={() => {}}
        reviewKey={() => ({ author: "sam", number: 4242 })}
        {...answers}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Expand Review comments/ }));
    expect(document.querySelector(".convo-summary")?.textContent).toMatch(/1 thing to answer/);
    expect(screen.getByRole("button", { name: "Post" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don't post" })).toBeTruthy();
    expect(screen.getByLabelText("Or write your own words")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Or write your own words"), { target: { value: NOTE } });
    fireEvent.click(screen.getByRole("button", { name: "Send to assistant" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Post" })).toBeNull());
    // Answered: the topic leaves his list for In progress, and the count agrees.
    expect(screen.getByText("0 open")).toBeTruthy();
    expect(screen.getByText("Nothing needs you here.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /In progress \(1\)/ }));
    expect(screen.getByText(/Assistant has your answers/)).toBeTruthy();
    expect(screen.getByText(new RegExp(`you said.*${NOTE.replace(/[?]/g, "\\?")}`))).toBeTruthy();

    const reply = "No, it hasn't gone up. The draft is still waiting on your Post or Don't post.";
    // sentAt is this machine's now; the reply must be after that, the way a live bot reply is.
    const replyAt = new Date(Date.now() + 1000).toISOString();
    const details: Record<string, ItemDetail> = {
      "decision:qa-4242-drafts": {
        thread: [{ at: replyAt, from: "bot", text: reply }],
      },
    };
    const handed = topic({
      history: [
        { at: NOTE_AT, who: "You", text: `Finding #1 (src/a.php:2139): ${NOTE}`, key: "decision:qa-4242-drafts" },
        { at: replyAt, who: "Assistant", text: reply, key: "decision:qa-4242-drafts" },
      ],
    });
    rerender(
      <Conversation
        topics={[handed]}
        details={details}
        onOpen={() => {}}
        reviewKey={() => ({ author: "sam", number: 4242 })}
        {...answers}
      />,
    );

    // The card may have collapsed if the tree remounted the row; open it if needed.
    if (!screen.queryByRole("button", { name: "Post" })) {
      fireEvent.click(screen.getByRole("button", { name: /Expand Review comments/ }));
    }
    await waitFor(() => expect(screen.getByRole("button", { name: "Post" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Don't post" })).toBeTruthy();
    expect(screen.getByLabelText("Or write your own words")).toBeTruthy();
    expect(screen.queryByText(/Assistant has your answers/)).toBeNull();
    expect(screen.getByText("1 open")).toBeTruthy();
  });
});
