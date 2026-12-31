// @vitest-environment jsdom
// Every review-reply card shows the comment it answers above its draft (Eric, Dec 31 2026 10:39 AM ET: "The card did not list bugbot's
// comment", engineer-prc-2446-5110451252). The board sends it as original_comment (card) and post_comments[i].original (each finding).
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../src/Conversation";
import { DecisionCard } from "../src/DecisionCard";
import { PostApprovalBlock } from "../src/PostApprovalBlock";
import type { Board, Decision, OriginalComment } from "../src/data/types";
import { buildTopics } from "../src/topics";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const PR = "https://github.com/ROWSHR/rows-backend/pull/2446";
const BUGBOT: OriginalComment = {
  url: `${PR}#discussion_r5110451252`,
  author: "cursor[bot]",
  body: "### Reopen skips quietly restored non-exempt rates\n\n<!-- DESCRIPTION START -->\nThe restored open rate is never checked.\n<!-- DESCRIPTION END -->\n\n<div><a href=\"x\">Fix in Cursor</a></div>",
  state: "full",
};

function incident(extra: Partial<Decision> = {}): Decision {
  return {
    id: "engineer-prc-2446-5110451252",
    title: "Bugbot: reopen doesn't check a pay rate it reopens",
    question: "Build the reopen check fix and post this reply to Bugbot?",
    context: "Bugbot found a gap in the reopen check.",
    what_happens_after: "I build the fix, push it, and the reply posts.",
    options: [],
    card_ref: PR,
    group: "#2446",
    created_at: "2026-12-31T15:33:19.617Z",
    post_comments: [
      {
        n: 1, label: "Reply to Bugbot", path: "app/Models/EmployeeCompany.php", line: 795, severity: "medium",
        context: "Says what was fixed.", body: "Good catch. The reopen check now treats each rate as open-ended.", original: BUGBOT,
      },
    ],
    ...extra,
  };
}

describe("the comment a reply answers", () => {
  it("a per-finding reply shows Bugbot's comment, without its HTML boilerplate, above the note and the draft", () => {
    const { container } = render(<DecisionCard decision={incident()} index={1} onAnswer={vi.fn()} onAnswerFinding={vi.fn(async () => true)} findingAnswered={new Map()} />);
    const quote = container.querySelector(".original-comment")!;
    expect(quote).toBeTruthy();
    expect(within(quote as HTMLElement).getByText("cursor[bot]")).toBeTruthy();
    expect(within(quote as HTMLElement).getByText(/The restored open rate is never checked\./)).toBeTruthy();
    expect(quote.textContent).not.toMatch(/Fix in Cursor|DESCRIPTION START/);
    expect((within(quote as HTMLElement).getByRole("link", { name: /View on GitHub/ }) as HTMLAnchorElement).href).toBe(BUGBOT.url);
    const note = container.querySelector(".comment-context-block")!;
    expect(quote.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a multi-finding card shows each finding its own comment, and a new comment none", () => {
    const d = incident({
      post_comments: [
        { n: 1, label: "#1 Reply", path: "a.php", line: 1, context: "x", body: "Fixed one.", original: { url: `${PR}#discussion_r11`, author: "cursor[bot]", body: "First bug.", state: "full" } },
        { n: 2, label: "#2 Reply", path: "b.php", line: 2, context: "y", body: "Fixed two.", original: { url: `${PR}#discussion_r12`, author: "zedatrix", body: "Second point.", state: "full" } },
        { n: 3, label: "#3 New", path: "c.php", line: 3, context: "z", body: "What do you think about a guard?" },
      ],
    });
    const { container } = render(<DecisionCard decision={d} index={1} onAnswer={vi.fn()} onAnswerFinding={vi.fn(async () => true)} findingAnswered={new Map()} />);
    const quoteOf = (n: number) => container.querySelector(`[data-finding="${n}"] .original-comment`);
    expect(quoteOf(1)!.textContent).toMatch(/cursor\[bot\].*First bug\./s);
    expect(quoteOf(2)!.textContent).toMatch(/zedatrix.*Second point\./s);
    expect(quoteOf(3)).toBeNull();
  });

  it("a comment the board could not load says so instead of vanishing; an excerpt says it is one", () => {
    render(<PostApprovalBlock answersComment={{ pr: 2446, url: `${PR}#discussion_r5` }} original={{ url: `${PR}#discussion_r5`, state: "unavailable", note: "Couldn't load the full comment from GitHub (HTTP 502); the board retries." }} postText="Done." />);
    expect(screen.getByText("Couldn't load the original comment.")).toBeTruthy();
    expect(screen.getByText(/HTTP 502/)).toBeTruthy();
    cleanup();
    render(<PostApprovalBlock answersComment={{ pr: 2446, url: `${PR}#discussion_r5` }} original={{ url: `${PR}#discussion_r5`, author: "cursor", body: "### Bug **Medium** text…", state: "snippet", note: "Excerpt; loading the full comment from GitHub." }} postText="Done." />);
    expect(screen.getByText("cursor")).toBeTruthy();
    expect(screen.getByText(/Excerpt; loading the full comment/)).toBeTruthy();
  });

  it("a single reply card whose answers_comment has no author or body shows the board's copy; the bot's own text wins when given", () => {
    const d: Decision = {
      id: "engineer-prc-2446-777", card_ref: PR, question: "Post this reply to Sam?", what_happens_after: "It posts.", created_at: "2026-12-31T15:00:00Z",
      answers_comment: { pr: 2446, url: `${PR}#discussion_r777` },
      original_comment: { url: `${PR}#discussion_r777`, author: "sam", body: "Is this null check still needed?", state: "full" },
      options: [{ id: "post", label: "Post", post_text: "Still needed." }, { id: "dont", label: "Don't post" }],
    };
    render(<DecisionCard decision={d} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText("sam")).toBeTruthy();
    expect(screen.getByText("Is this null check still needed?")).toBeTruthy();
    cleanup();
    render(<PostApprovalBlock answersComment={{ pr: 2446, url: `${PR}#discussion_r777`, author: "sam", body: "Bot's copy." }} original={{ url: `${PR}#discussion_r777`, author: "sam", body: "Board's copy.", state: "full" }} />);
    expect(screen.getByText("Bot's copy.")).toBeTruthy();
    expect(screen.queryByText("Board's copy.")).toBeNull();
  });

  it("a thread question's reply on Home (Conversation) shows the comment too", () => {
    const board: Board = {
      updated_at: "2026-12-31T15:50:00.000Z",
      glance: { waiting: [], tickets: [], others: [], mine: [] },
      decisions: [],
      details: {
        "decision:engineer-prc-2446-9": {
          thread: [{
            at: "2026-12-31T15:50:00.000Z", from: "bot", text: "Draft reply",
            question: {
              id: "q1", text: "Post this reply on Bugbot's thread?", context: "Check before posting.",
              answers_comment: { pr: 2446, url: `${PR}#discussion_r9` },
              original_comment: { url: `${PR}#discussion_r9`, author: "cursor[bot]", body: "Missing guard on reopen.", state: "full" },
              post_text: "Added the guard.",
              options: [{ id: "post", label: "Post it" }, { id: "skip", label: "Don't post" }],
            },
          }],
        },
      },
      asks: [],
    };
    const topic = buildTopics(board, { "decision:engineer-prc-2446-9": { label: "Bugbot reply" } }, () => false).find((t) => t.key === "decision:engineer-prc-2446-9");
    render(<Conversation topics={[topic!]} onOpen={vi.fn()} onAnswerDecision={vi.fn()} onAnswerThread={vi.fn(async () => true)} onAnswerPlan={vi.fn(async () => true)} />);
    expect(screen.getByText("cursor[bot]")).toBeTruthy();
    expect(screen.getByText("Missing guard on reopen.")).toBeTruthy();
  });
});
