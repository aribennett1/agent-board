// @vitest-environment jsdom
// Eric, Dec 25 2026: "maybe we should display that ID on the board so I could just, when I want to talk to a bot, I could paste the ID
// in ... Have a little copy icon next to it. Um, so I can just click that in copies." Every card shows its own id (the one bots use) in
// its header row with a copy button; clicking it copies the id and never opens, folds or selects the card.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardIdCopy, cardIdOf, COPIED_MS } from "../src/CardIdCopy";
import { Conversation } from "../src/Conversation";
import { DecisionCard } from "../src/DecisionCard";
import { NotesTab } from "../src/NotesTab";
import { ReviewDrafts } from "../src/ReviewDrafts";
import { buildTopics } from "../src/topics";
import type { Board, Decision, ReviewDraft } from "../src/data/types";

const decision: Decision = {
  id: "qa-pr-2428-drafts",
  title: "Merge PR 2428",
  raised_by: "QA",
  card_ref: null,
  question: "Merge now or wait?",
  what_happens_after: "The assistant merges it.",
  options: [
    { id: "merge", label: "Merge now" },
    { id: "wait", label: "Wait" },
  ],
  created_at: "2026-12-25T09:00:00.000Z",
};

let writeText: ReturnType<typeof vi.fn>;
const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { value, configurable: true });

beforeEach(() => {
  window.localStorage.clear();
  writeText = vi.fn(async () => {});
  setClipboard({ writeText });
});
afterEach(() => {
  cleanup();
  setClipboard(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const idOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>(".card-id")].map((el) => el.querySelector(".card-id-text")!.textContent);

describe("cardIdOf", () => {
  it("is the card's own id, without the board's key prefixes", () => {
    expect(cardIdOf("decision:qa-pr-2428-drafts")).toBe("qa-pr-2428-drafts");
    expect(cardIdOf("topic:decision:engineer-prc-2027-4862653539")).toBe("engineer-prc-2027-4862653539");
    expect(cardIdOf("ticket:PROJ-2512")).toBe("PROJ-2512");
    expect(cardIdOf("mypr:rows-backend#12")).toBe("mypr:rows-backend#12");
  });
});

describe("decision card", () => {
  it("shows its id in the header row, collapsed and expanded", () => {
    render(<DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />);
    const card = document.querySelector<HTMLElement>('[data-decision-id="qa-pr-2428-drafts"]')!;
    expect(idOf(card.querySelector(".card-shell-head")!)).toEqual(["qa-pr-2428-drafts"]);
    expect(idOf(card)).toEqual(["qa-pr-2428-drafts"]);
    fireEvent.click(screen.getByRole("button", { name: "Collapse card Merge PR 2428" }));
    expect(card.classList.contains("is-collapsed")).toBe(true);
    expect(idOf(card.querySelector(".card-shell-head")!)).toEqual(["qa-pr-2428-drafts"]);
  });

  it("copy writes exactly the id, shows Copied for a moment, and does not fold the card or reach a parent click", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A React onClick on the parent, like a row that expands on click (see qa-row-title-markdown.test.tsx).
    const outer = vi.fn();
    render(
      <div onClick={outer} onMouseDown={outer}>
        <DecisionCard decision={decision} index={1} onAnswer={vi.fn()} />
      </div>,
    );
    const card = document.querySelector<HTMLElement>('[data-decision-id="qa-pr-2428-drafts"]')!;
    const chevron = card.querySelector<HTMLButtonElement>(".collapse-chevron")!;
    const before = chevron.getAttribute("aria-expanded");
    const btn = screen.getByRole("button", { name: "Copy card ID qa-pr-2428-drafts" });
    await act(async () => {
      fireEvent.mouseDown(btn);
      fireEvent.click(btn);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("qa-pr-2428-drafts");
    expect(outer).not.toHaveBeenCalled();
    expect(card.querySelector(".collapse-chevron")!.getAttribute("aria-expanded")).toBe(before);
    expect(card.classList.contains("is-collapsed")).toBe(false);
    expect(btn.getAttribute("aria-label")).toBe("Copied qa-pr-2428-drafts");
    expect(card.querySelector(".card-id")!.classList.contains("is-copied")).toBe(true);
    expect(card.querySelector(".card-id-live")!.textContent).toBe("Copied");
    // Clicking the id text itself does not reach the parent either.
    fireEvent.click(card.querySelector(".card-id-text")!);
    expect(outer).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(COPIED_MS));
    expect(btn.getAttribute("aria-label")).toBe("Copy card ID qa-pr-2428-drafts");
    expect(card.querySelector(".card-id")!.classList.contains("is-copied")).toBe(false);
  });

  it("falls back to execCommand when the Clipboard API is missing or rejects", async () => {
    const exec = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { value: exec, configurable: true });
    setClipboard(undefined);
    render(<CardIdCopy id="engineer-prc-2027-4862653539" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Copy card ID/ })));
    expect(exec).toHaveBeenCalledWith("copy");
    expect(screen.getByRole("button", { name: "Copied engineer-prc-2027-4862653539" })).toBeTruthy();
    cleanup();
    exec.mockClear();
    setClipboard({ writeText: vi.fn(async () => Promise.reject(new Error("denied"))) });
    render(<CardIdCopy id="x-1" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Copy card ID/ })));
    expect(exec).toHaveBeenCalledWith("copy");
    expect(screen.getByRole("button", { name: "Copied x-1" })).toBeTruthy();
  });

  it("the Slack draft and push kinds show their ids the same way", () => {
    const slack = { ...decision, id: "slack-1", title: "Reply to Sam", slack: { channel: "#eng", text: "DRAFT" } } as Decision;
    render(<DecisionCard decision={slack} index={1} onAnswer={vi.fn()} />);
    expect(idOf(document.querySelector('[data-decision-id="slack-1"] .card-shell-head')!)).toEqual(["slack-1"]);
  });
});

describe("the other shell kinds", () => {
  it("a note card shows the note's id", () => {
    const note = { id: "grok-a", bot: "Grok Bot", title: "Prep notes", body: "- a", bot_body: "- a", posted_at: "2026-12-08T12:00:00.000Z", created_at: "2026-12-08T12:00:00.000Z", edited_at: null, cleared_at: null };
    render(<NotesTab notes={[note as never]} now={new Date("2026-12-08T17:00:00.000Z")} />);
    expect(idOf(document.querySelector('[data-note-id="grok-a"] .card-shell-head')!)).toEqual(["grok-a"]);
  });

  // Eric, Dec 25 2026: "Have the PR be part of the link when copied." The id is the board's "repo#pr:id" key for the row,
  // which `ab review-status <repo>#<pr> <comment-id>` resolves straight back to the comment.
  const reviewDraft = (pr: number) =>
    ({
      repo: "rows-backend",
      pr,
      verdict: "ok",
      comments: [
        { id: "a", severity: "low", title: "Typo", path: "a.ts", line: 1, body: "SETTLED", status: "posted" },
        { id: "c1", severity: "high", title: "Bug", path: "b.ts", line: 2, body: "OPEN", status: "pending" },
      ],
    }) as ReviewDraft;

  it("a review comment card shows its repo#pr:id, collapsed or not", () => {
    render(<ReviewDrafts draft={reviewDraft(2718)} locals={{}} onReview={vi.fn(async () => true)} />);
    expect(idOf(document.querySelector('[data-comment-id="a"] .card-shell-head')!)).toEqual(["rows-backend#2718:a"]);
    expect(idOf(document.querySelector('[data-comment-id="c1"] .card-shell-head')!)).toEqual(["rows-backend#2718:c1"]);
  });

  it("copying a review comment's id copies repo#pr:id, so the same comment id on two PRs copies two different ids", async () => {
    render(
      <>
        <ReviewDrafts draft={reviewDraft(2718)} locals={{}} onReview={vi.fn(async () => true)} />
        <ReviewDrafts draft={reviewDraft(2719)} locals={{}} onReview={vi.fn(async () => true)} />
      </>,
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy card ID rows-backend#2718:c1" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy card ID rows-backend#2719:c1" })));
    expect(writeText.mock.calls).toEqual([["rows-backend#2718:c1"], ["rows-backend#2719:c1"]]);
    expect(screen.queryByRole("button", { name: "Copy card ID c1" })).toBeNull();
  });

  it("Home: a topic card around its decision shows the decision's id once, with no board prefix", () => {
    const board = { decisions: [{ ...decision, id: "qa-7", title: "CI rerun", question: "Rerun CI?" }] } as unknown as Pick<Board, "decisions" | "details" | "asks" | "ticket_summaries">;
    const topics = buildTopics(board, { "decision:qa-7": { label: "CI rerun" } }, () => true);
    const noop = async () => true;
    render(<Conversation topics={topics} onOpen={() => {}} onAnswerThread={noop} onAnswerPlan={noop} onAnswerDecision={() => {}} chrome={{}} />);
    const topic = document.querySelector<HTMLElement>('[data-topic="decision:qa-7"]')!;
    expect(topic.querySelector('[data-decision-id="qa-7"]')).toBeTruthy();
    expect(idOf(topic)).toEqual(["qa-7"]);
    expect(idOf(topic.querySelector(":scope > .card-shell-head")!)).toEqual(["qa-7"]);
    expect(topic.textContent).not.toMatch(/topic:|decision:qa-7/);
  });
});

describe("QA table row", () => {
  it("shows the card id once in the title cell; copying it does not expand the row", async () => {
    const board: Board = {
      updated_at: "2026-12-25T14:00:00.000Z",
      decisions: [
        {
          ...decision,
          context: "Two drafts to look at.",
          glance: { pr: { repo: "ROWSHR/rows-backend", number: 2428, link: "https://github.com/ROWSHR/rows-backend/pull/2428" } },
        } as Decision,
      ],
      glance: { waiting: [], tickets: [] },
    };
    vi.resetModules();
    vi.doMock("../src/data/board", () => ({ board }));
    vi.stubEnv("ACTION_BOARD_WEBHOOK_CONFIGURED", "");
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in tests"))));
    window.history.replaceState(null, "", "/");
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    const item = document.querySelector<HTMLElement>('[data-bot-section="QA"] .qa-item')!;
    expect(item).toBeTruthy();
    const row = item.querySelector<HTMLElement>(".qa-row")!;
    expect(idOf(row.querySelector(".qa-title-cell")!)).toEqual(["qa-pr-2428-drafts"]);
    const chevron = row.querySelector<HTMLButtonElement>(".collapse-chevron")!;
    const before = chevron.getAttribute("aria-expanded");
    const hash = window.location.hash;
    await act(async () => fireEvent.click(row.querySelector<HTMLElement>(".card-id-copy")!));
    expect(writeText).toHaveBeenCalledWith("qa-pr-2428-drafts");
    expect(row.querySelector(".collapse-chevron")!.getAttribute("aria-expanded")).toBe(before);
    expect(window.location.hash).toBe(hash);
    // Expanded, the decision card inside the row does not repeat the row's id.
    if (before !== "true") fireEvent.click(chevron);
    expect(item.querySelector('[data-decision-id="qa-pr-2428-drafts"]')).toBeTruthy();
    expect(idOf(item)).toEqual(["qa-pr-2428-drafts"]);
    vi.unstubAllEnvs();
    vi.doUnmock("../src/data/board");
  });
});
