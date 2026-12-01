// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Decision } from "../src/data/types";
import { DecisionCard } from "../src/DecisionCard";
import { buildPayload, createDelivery, loadAnswers, toChoice, type KeyValueStorage } from "../src/delivery";
import { buildTopics } from "../src/topics";
import { needsYou } from "../src/visibility";

const TEXT = "This is Eric's bot posting on his behalf.\n\nThe review is done.";

const decision: Decision = {
  id: "qa-slack-rows-5207",
  kind: "slack_draft",
  title: "Slack message to #qa-reviews",
  card_ref: "https://linear.app/rows/issue/ROWS-5207/checkout-images",
  context: "QA finished the review and wants to post the result in the thread.",
  question: "Send this message to #qa-reviews?",
  what_happens_after: "If you send, the board posts this text to Slack as you, once, and tells QA. If you don't, nothing is posted.",
  options: [],
  raised_by: "QA",
  created_at: "2026-11-26T20:00:00.000Z",
  slack: {
    channel_id: "C01234567",
    channel: "#qa-reviews",
    text: TEXT,
    thread_ts: "1732650000.123456",
    permalink: "https://rows.slack.com/archives/C01234567/p1732650000123456",
  },
};

afterEach(cleanup);

describe("Slack draft card", () => {
  it("shows the channel, a thread link, and the editable message, not the ordinary answer form", () => {
    render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText("#qa-reviews")).toBeTruthy();
    const thread = screen.getByRole("link", { name: "Open thread" }) as HTMLAnchorElement;
    expect(thread.href).toBe(decision.slack!.permalink);
    const box = screen.getByRole("textbox", { name: "Slack message" }) as HTMLTextAreaElement;
    expect(box.value).toBe(TEXT);
    expect(screen.getByRole("button", { name: "Send to Slack" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don't send" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Your own answer" })).toBeNull();
  });

  it("Send to Slack uses the edited text and Don't send declines", () => {
    const onAnswer = vi.fn();
    render(<DecisionCard decision={decision} index={1} onAnswer={onAnswer} />);
    const box = screen.getByRole("textbox", { name: "Slack message" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: TEXT + "\nEdited." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Slack" }));
    expect(onAnswer).toHaveBeenCalledWith(decision, { action: "send", text: TEXT + "\nEdited." });
    onAnswer.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Don't send" }));
    expect(onAnswer).toHaveBeenCalledWith(decision, { action: "decline" });
  });

  it("buildPayload carries action and the final text, including edits, plus to_bot", () => {
    const now = new Date("2026-11-26T20:05:00.000Z");
    const send = buildPayload(decision, { action: "send", text: TEXT + "\nEdited." }, now, "QA");
    expect(send).toMatchObject({
      event: "decision.answered",
      decision_id: "qa-slack-rows-5207",
      answer: "send",
      answer_label: "Send to Slack",
      action: "send",
      text: TEXT + "\nEdited.",
      to_bot: "QA",
    });
    const decline = buildPayload(decision, { action: "decline" }, now, "QA");
    expect(decline.action).toBe("decline");
    expect(decline.answer).toBe("decline");
    expect(decline.text).toBeUndefined();
    expect(decline.to_bot).toBe("QA");
  });
});

const NOTE = "Shorter please.\nAnd drop the second paragraph.";
const noteBox = () => screen.getByRole("textbox", { name: "Tell QA what to change" }) as HTMLTextAreaElement;
const enter = (el: HTMLElement, init: KeyboardEventInit = {}) => act(() => void fireEvent.keyDown(el, { key: "Enter", code: "Enter", ...init }));

describe("Slack draft card: tell the bot what to change", () => {
  it("shows a growing note box with the bot's name and a Send to <bot> button, under Send / Don't send", () => {
    render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
    const box = noteBox();
    expect(box.placeholder).toBe("Tell QA what to change");
    expect(box.classList.contains("growing-input")).toBe(true);
    const send = screen.getByRole("button", { name: "Send to QA" });
    const dont = screen.getByRole("button", { name: "Don't send" });
    // Under the Send / Don't send buttons in document order.
    expect(dont.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((send as HTMLButtonElement).disabled).toBe(true);
  });

  it("uses the picked bot's name on Home (enableSendTo)", () => {
    render(<DecisionCard decision={{ ...decision, raised_by: "Engineer" }} index={1} onAnswer={vi.fn()} enableSendTo />);
    expect(screen.getByRole("textbox", { name: "Tell Engineer what to change" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send to Engineer" })).toBeTruthy();
  });

  it("the button sends a revise with his exact words, newlines kept, and never the send path", () => {
    const onAnswer = vi.fn();
    render(<DecisionCard decision={decision} index={1} onAnswer={onAnswer} />);
    fireEvent.change(noteBox(), { target: { value: NOTE } });
    fireEvent.click(screen.getByRole("button", { name: "Send to QA" }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith(decision, { action: "revise", text: NOTE });
    expect(onAnswer.mock.calls.some(([, pick]) => pick?.action === "send" || pick?.action === "decline")).toBe(false);
    expect(noteBox().value).toBe("");
    // gb67: no "Waiting for QA to redraft" line any more; the card is cleared by its parent (shared lifecycle).
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Cmd+Enter and Ctrl+Enter send; Enter alone, IME composing and blank notes do not", () => {
    const onAnswer = vi.fn();
    render(<DecisionCard decision={decision} index={1} onAnswer={onAnswer} />);
    fireEvent.change(noteBox(), { target: { value: "   \n  " } });
    enter(noteBox(), { metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Send to QA" }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(noteBox(), { target: { value: NOTE } });
    enter(noteBox());
    enter(noteBox(), { metaKey: true, isComposing: true } as KeyboardEventInit);
    expect(onAnswer).not.toHaveBeenCalled();
    enter(noteBox(), { metaKey: true });
    expect(onAnswer).toHaveBeenLastCalledWith(decision, { action: "revise", text: NOTE });
    fireEvent.change(noteBox(), { target: { value: "One more thing" } });
    enter(noteBox(), { ctrlKey: true });
    expect(onAnswer).toHaveBeenLastCalledWith(decision, { action: "revise", text: "One more thing" });
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("a re-raised draft replaces the message, with an empty note box and no waiting state", () => {
    // gb67: was "shows the parked note as waiting"; a parked note now clears the card instead (see the lifecycle tests).
    const { rerender } = render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
    fireEvent.change(noteBox(), { target: { value: "half-typed" } });
    const next = "This is Eric's bot posting on his behalf.\n\nShorter.";
    rerender(<DecisionCard decision={{ ...decision, slack: { ...decision.slack!, text: next }, updated_at: "2026-11-26T20:20:00.000Z" } as Decision} index={1} onAnswer={vi.fn()} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/Waiting for/)).toBeNull();
    expect((screen.getByRole("textbox", { name: "Slack message" }) as HTMLTextAreaElement).value).toBe(next);
    expect(screen.getByRole("button", { name: "Send to Slack" })).toBeTruthy();
  });

  it("buildPayload marks a revise with action revise and his note; blank notes throw", () => {
    const now = new Date("2026-11-26T20:05:00.000Z");
    const p = buildPayload(decision, { action: "revise", text: NOTE }, now, "QA");
    expect(p).toMatchObject({ event: "decision.answered", decision_id: decision.id, action: "revise", text: NOTE, answer: "revise", to_bot: "QA" });
    expect(p.answer).not.toBe("send");
    expect(() => toChoice(decision, { action: "revise", text: "  \n " })).toThrow(/blank/);
  });

  it("delivery never stores a revise as an answer (that would close the card in this browser)", async () => {
    const data = new Map<string, string>();
    const storage: KeyValueStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
    const bodies: string[] = [];
    const fetchFn = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ status: 200 }), { status: 200 });
    }) as typeof fetch;
    const delivery = createDelivery({ fetch: fetchFn, sleep: async () => undefined, storage, fallbackUrl: "/x", report: () => undefined });
    const p = buildPayload(decision, { action: "revise", text: NOTE }, new Date(), "QA");
    expect((await delivery.revise(p)).ok).toBe(true);
    await delivery.answer(p);
    expect(loadAnswers(storage)).toEqual({});
    expect(bodies.map((b) => JSON.parse(b).action)).toEqual(["revise", "revise"]);
  });

  it("a parked revise clears the card (off his turn, done, not in progress); a redraft makes it his turn again", () => {
    // gb67: was "keeps the card off his turn (in progress)". The shared lifecycle decides, the same for every kind.
    const ask = { id: `${decision.id}:revise:2026-11-26T20:10:00.000Z`, at: "2026-11-26T20:10:00.000Z", item_key: `decision:${decision.id}`, label: "Slack", kind: "revise" as const, text: NOTE };
    const parked = { ...decision, pending_bot: { at: ask.at, note: NOTE } };
    const open = (d: Decision) => needsYou([d], {}).length > 0;
    const [t] = buildTopics({ decisions: [parked], asks: [ask], details: {} }, {}, open);
    expect(t.open).toHaveLength(0);
    expect(t.group).toBe("done");
    // The older revise_pending name reads the same way.
    expect(open({ ...decision, revise_pending: { at: ask.at, note: NOTE } })).toBe(false);
    const [t2] = buildTopics({ decisions: [{ ...decision, slack: { ...decision.slack!, text: "new" } }], asks: [ask], details: {} }, {}, open);
    expect(t2.group).toBe("you");
    expect(t2.open).toHaveLength(1);
  });

  it("the Slack message and the revise note are the shared growing field with a mic", () => {
    const w = window as unknown as { webkitSpeechRecognition?: unknown };
    w.webkitSpeechRecognition = class {};
    try {
      render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
      for (const name of ["Slack message", "Tell QA what to change"]) {
        const box = screen.getByRole("textbox", { name }) as HTMLTextAreaElement;
        expect(box.className.split(/\s+/)).toContain("growing-input");
        const wrap = box.closest(".mic-wrap") as HTMLElement;
        expect(wrap?.querySelector("button.mic-btn")).toBeTruthy();
      }
    } finally {
      delete w.webkitSpeechRecognition;
    }
  });
});

describe("Slack draft card: board Send states", () => {
  it("shows the board's send error and keeps Send available", () => {
    const d = { ...decision, slack_error: { message: "Slack refused it: channel_not_found", at: "2026-11-26T20:05:00.000Z" } };
    render(<DecisionCard decision={d} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toBe("Slack refused it: channel_not_found");
    expect(screen.getByRole("button", { name: "Send to Slack" })).toBeTruthy();
  });

  it("shows Sent to Slack with the permalink once the board posted it", () => {
    const d = { ...decision, slack_posted: { channel: "C01234567", ts: "1732650100.000100", permalink: "https://rows.example.test/archives/C01234567/p1732650100000100", via: "board" as const } };
    render(<DecisionCard decision={d} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(/Sent to Slack/)).toBeTruthy();
    expect((screen.getByRole("link", { name: "Open message" }) as HTMLAnchorElement).href).toBe(d.slack_posted.permalink);
    expect(screen.queryByRole("button", { name: "Send to Slack" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
