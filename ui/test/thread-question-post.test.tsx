// @vitest-environment jsdom
// Engineer handed Eric a GitHub reply as a thread question with made-up "Post the reply only" buttons, and the thread showed
// the text read-only (#2360, Dec 14 2026 2:42-2:49 PM ET). A thread question with post_text now gets the card's GitHub post
// block: an editable field, Post and Don't post, in the item's thread and on Home.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Thread } from "../src/Thread";
import { Conversation } from "../src/Conversation";
import { buildTopics } from "../src/topics";
import type { ThreadEntry } from "../src/data/types";

const KEY = "decision:engineer-prc-2360-4918644217";
const DRAFT = "This is a backend implementation detail, not a client-facing change.";
const thread: ThreadEntry[] = [
  {
    at: "2026-12-14T19:49:03.427Z",
    from: "bot",
    bot: "Engineer",
    text: "Rewrote the reply to Cally.",
    question: {
      id: "post-the-rewritten-reply-to-cally-on-the-mxnori9x",
      text: "Post the rewritten reply to Cally on the geofence issue thread in #2360?",
      answers_comment: { author: "zedatrix", pr: 2360, url: "https://github.com/ROWSHR/rows-backend/pull/2360#discussion_r4918644217", body: "the ticket still says each outside punch gets its own issue" },
      post_text: DRAFT,
      options: [{ id: "o1", label: "Post the reply only" }, { id: "o2", label: "Post, and draft a Slack note telling Brachie about the AC change" }, { id: "o3", label: "Hold for now" }],
    },
  },
];

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe("a thread question with post_text", () => {
  it("shows the editable GitHub post block in the item thread, without the made-up Post buttons, and Post sends the edited text", async () => {
    const onSend = vi.fn(async (_t: string) => true);
    render(<Thread itemKey={KEY} thread={thread} onSend={onSend} />);
    const field = screen.getByRole("textbox", { name: "Comment to post on GitHub" }) as HTMLTextAreaElement;
    expect(field.value).toBe(DRAFT);
    expect(screen.queryByRole("button", { name: "Post the reply only" })).toBeNull();
    expect(screen.queryByRole("button", { name: /draft a Slack note/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Hold for now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don't post" })).toBeTruthy();
    fireEvent.change(field, { target: { value: "Edited by Eric." } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0][0]).toBe('Answer to "Post the rewritten reply to Cally on the geofence issue thread in #2360?": Post\nEdited by Eric.');
  });

  it("Don't post in the item thread answers Don't post", async () => {
    const onSend = vi.fn(async (_t: string) => true);
    render(<Thread itemKey={KEY} thread={thread} onSend={onSend} />);
    fireEvent.click(screen.getByRole("button", { name: "Don't post" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0][0]).toMatch(/: Don't post$/);
  });

  it("shows the same block on Home and Post sends the text left in the field", async () => {
    const onAnswerThread = vi.fn(async () => true);
    const topics = buildTopics({ decisions: [], details: { [KEY]: { thread } }, asks: [], ticket_summaries: {} } as never, {}, () => true);
    render(<Conversation topics={topics} details={{ [KEY]: { thread } }} onOpen={() => {}} onAnswerThread={onAnswerThread} onAnswerPlan={async () => true} onAnswerDecision={() => {}} onMessage={async () => true} />);
    const field = screen.getByRole("textbox", { name: "Comment to post on GitHub" }) as HTMLTextAreaElement;
    expect(field.value).toBe(DRAFT);
    expect(screen.queryByRole("button", { name: "Post the reply only" })).toBeNull();
    fireEvent.change(field, { target: { value: "Home edit." } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() => expect(onAnswerThread).toHaveBeenCalled());
    expect(onAnswerThread.mock.calls[0][2]).toBe("Post\nHome edit.");
  });
});
