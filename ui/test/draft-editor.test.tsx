// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Decision, ReviewDraft } from "../src/data/types";
import { DecisionCard } from "../src/DecisionCard";
import { buildPayload } from "../src/delivery";
import { DraftEditor } from "../src/DraftEditor";
import { ReviewDrafts } from "../src/ReviewDrafts";
import { FindingDraft } from "../src/ReviewFindingsBlock";
import { buildFindingPayload } from "../src/reviewFindings";

afterEach(cleanup);

function editor(over: Partial<Parameters<typeof DraftEditor>[0]> = {}) {
  const onSend = vi.fn();
  const onDecline = vi.fn();
  const view = render(<DraftEditor id="t" draft="Bot text" label="Will post" ariaLabel="Comment" sendLabel="Post" declineLabel="Don't post" onSend={onSend} onDecline={onDecline} {...over} />);
  return { onSend, onDecline, view, box: () => screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement };
}

describe("DraftEditor", () => {
  it("edit then Post sends the edited text; Don't post declines", () => {
    const { onSend, onDecline, box } = editor();
    expect(box().value).toBe("Bot text");
    fireEvent.change(box(), { target: { value: "Bot text, edited" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    expect(onSend).toHaveBeenCalledWith("Bot text, edited");
    fireEvent.click(screen.getByRole("button", { name: "Don't post" }));
    expect(onDecline).toHaveBeenCalledTimes(1);
  });

  it("Enter is a newline; Cmd+Enter and Ctrl+Enter send", () => {
    const { onSend, box } = editor();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("a blank field or a busy card cannot be sent", () => {
    const { onSend, box } = editor();
    fireEvent.change(box(), { target: { value: "  \n " } });
    expect((screen.getByRole("button", { name: "Post" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    expect(onSend).not.toHaveBeenCalled();
    cleanup();
    editor({ busy: true });
    expect((screen.getByRole("button", { name: "Post" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Don't post" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("resets to the bot's new draft when the draft changes, but not on other re-renders", () => {
    const { view, box, onSend, onDecline } = editor();
    fireEvent.change(box(), { target: { value: "mine" } });
    view.rerender(<DraftEditor id="t" draft="Bot text" label="Will post" ariaLabel="Comment" sendLabel="Post" declineLabel="Don't post" onSend={onSend} onDecline={onDecline} />);
    expect(box().value).toBe("mine");
    view.rerender(<DraftEditor id="t" draft="Rewritten by the bot" label="Will post" ariaLabel="Comment" sendLabel="Post" declineLabel="Don't post" onSend={onSend} onDecline={onDecline} />);
    expect(box().value).toBe("Rewritten by the bot");
  });

  it("shows an error line, or the status instead of the buttons", () => {
    editor({ error: "GitHub refused it" });
    expect(screen.getByRole("alert").textContent).toBe("GitHub refused it");
    cleanup();
    editor({ status: "Posted to GitHub" });
    expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
    expect(screen.getByText("Posted to GitHub")).toBeTruthy();
  });
});

const githubCard: Decision = {
  id: "qa-1917-status-comment",
  title: "Status comment on #1917",
  question: "Post this on #1917?",
  what_happens_after: "The board posts it.",
  options: [
    { id: "post", label: "Post as written", post_text: "The status comment was written for the old flow." },
    { id: "edit", label: "Edit, then post" },
    { id: "skip", label: "Don't post" },
  ],
  raised_by: "QA",
  created_at: "2026-11-26T20:00:00.000Z",
  card_ref: "https://github.com/ROWSHR/rows-backend/pull/1917",
};

describe("GitHub comment option card", () => {
  it("shows an editable field with one Post and Don't post, and no Edit, then post option", () => {
    render(<DecisionCard decision={githubCard} index={1} onAnswer={vi.fn()} />);
    const box = screen.getByRole("textbox", { name: "Comment to post on GitHub" }) as HTMLTextAreaElement;
    expect(box.value).toBe("The status comment was written for the old flow.");
    expect(screen.getAllByRole("button", { name: "Post" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Don't post" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Edit, then post/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Post as written" })).toBeNull();
  });

  it("Post sends the edited text; Don't post declines", () => {
    const onAnswer = vi.fn();
    render(<DecisionCard decision={githubCard} index={1} onAnswer={onAnswer} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Comment to post on GitHub" }), { target: { value: "Edited by Eric." } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    expect(onAnswer).toHaveBeenCalledWith(githubCard, { action: "send", text: "Edited by Eric." });
    fireEvent.click(screen.getByRole("button", { name: "Don't post" }));
    expect(onAnswer).toHaveBeenLastCalledWith(githubCard, { action: "decline" });
  });

  it("builds the payload with GitHub wording", () => {
    const now = new Date("2026-11-26T20:05:00.000Z");
    expect(buildPayload(githubCard, { action: "send", text: " Edited. " }, now, "QA")).toMatchObject({ answer: "send", answer_label: "Post to GitHub", action: "send", text: "Edited.", to_bot: "QA" });
    expect(buildPayload(githubCard, { action: "decline" }, now)).toMatchObject({ answer: "decline", answer_label: "Don't post", action: "decline" });
  });

  it("shows the posted line with a link, or the error and the field", () => {
    const { rerender } = render(<DecisionCard decision={{ ...githubCard, send_error: { message: "GitHub refused it: HTTP 403", at: "2026-11-26T20:06:00.000Z" } }} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain("GitHub refused it");
    expect(screen.getByRole("button", { name: "Post" })).toBeTruthy();
    rerender(<DecisionCard decision={{ ...githubCard, posted: { url: "https://github.example.test/c/1", via: "board" } }} index={1} onAnswer={vi.fn()} />);
    expect(screen.getByText(/Posted to GitHub/)).toBeTruthy();
    expect((screen.getByRole("link", { name: "view" }) as HTMLAnchorElement).href).toBe("https://github.example.test/c/1");
    expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
  });

  it("a card that edits an existing comment keeps its diff view and options", () => {
    const edit: Decision = { ...githubCard, current_text: "Old text on GitHub", post_text: "New text", options: [{ id: "apply", label: "Apply the edit" }, { id: "skip", label: "Leave it" }] };
    render(<DecisionCard decision={edit} index={1} onAnswer={vi.fn()} />);
    expect(screen.queryByRole("textbox", { name: "Comment to post on GitHub" })).toBeNull();
    expect(screen.getByRole("button", { name: "Apply the edit" })).toBeTruthy();
  });
});

describe("review comments use the same editor and one edited rule", () => {
  const finding = { n: 1, label: "#1 Foo", path: "app/A.php", line: 4, body: "What do you think about X?" };

  it("a finding's Post sends the field's text; Don't post skips", async () => {
    const onAnswer = vi.fn(async () => true);
    render(<FindingDraft cardId="card-1" finding={finding} onAnswer={onAnswer} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Comment #1 to post" }), { target: { value: "What about Y?" } });
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    expect(onAnswer).toHaveBeenCalledWith("post", "What about Y?");
    cleanup();
    const skip = vi.fn(async () => true);
    render(<FindingDraft cardId="card-1" finding={finding} onAnswer={skip} />);
    fireEvent.click(screen.getByRole("button", { name: "Don't post" }));
    expect(skip).toHaveBeenCalledWith("skip", undefined);
  });

  it("the finding payload is edited only when the text differs from the stored body", () => {
    const card = { id: "qa-1-drafts", title: "Drafts", question: "Which?", what_happens_after: "x", options: [], group: "#2001", card_ref: "https://github.com/ROWSHR/rows-backend/pull/2001", post_comments: [finding] } as unknown as Decision;
    const now = new Date("2026-11-26T20:05:00.000Z");
    const same = buildFindingPayload(card, 1, "post", finding.body, now);
    expect(same.edited).toBeUndefined();
    expect(same.text).toBeUndefined();
    const changed = buildFindingPayload(card, 1, "post", "What about Y?", now);
    expect(changed).toMatchObject({ action: "post", edited: true, text: "What about Y?" });
  });

  it("a Reviews-tab comment has no Edit button: Post sends the field's text", () => {
    const draft = { repo: "rows-backend", pr: 2001, verdict: "v", comments: [{ id: "c1", severity: "low", path: "a.php", line: 1, body: "Original?", status: "pending" }] } as ReviewDraft;
    const onReview = vi.fn(async () => true);
    render(<ReviewDrafts draft={draft} locals={{}} onReview={onReview} />);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    const box = screen.getByRole("textbox", { name: "Comment to post" });
    fireEvent.change(box, { target: { value: "Reworded?" } });
    fireEvent.click(within(document.body).getByRole("button", { name: "Post to GitHub" }));
    expect(onReview).toHaveBeenCalledWith(draft, draft.comments[0], "post", "Reworded?");
  });
});
