// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewDraft } from "../src/data/types";
import { ReviewDrafts } from "../src/ReviewDrafts";
import { FindingDraft } from "../src/ReviewFindingsBlock";

const draft = {
  repo: "rows-backend",
  pr: 2004,
  verdict: "One finding",
  comments: [{ id: "c1", severity: "medium", path: "tests/A.php", line: 10, context: "STORY-FOR-ERIC", body: "What do you think about ASK-TEXT?", status: "pending" }],
} as ReviewDraft;

beforeEach(() => window.localStorage.clear());
afterEach(() => cleanup());

describe("drafted comment context", () => {
  it("shows the story as not posted, and Post sends only the body", async () => {
    const onReview = vi.fn(async () => true);
    render(<ReviewDrafts draft={draft} locals={{}} onReview={onReview} />);
    const block = document.querySelector(".comment-context-block")!;
    expect(block.textContent).toMatch(/For you, not posted.*STORY-FOR-ERIC/);
    const box = document.querySelector<HTMLTextAreaElement>(".draft-box textarea")!;
    expect(document.querySelector(".draft-box")!.textContent).toMatch(/Will post/);
    expect(box.value).toBe("What do you think about ASK-TEXT?");
    expect(box.value).not.toMatch(/STORY/);
    fireEvent.click(screen.getByRole("button", { name: /Post to GitHub/ }));
    // Post always sends the text in the field (here the draft as it was).
    expect(onReview).toHaveBeenCalledWith(draft, draft.comments[0], "post", "What do you think about ASK-TEXT?");
  });

  it("a finding on a card shows its context apart from Will post", () => {
    render(<FindingDraft cardId="card-1" finding={{ n: 1, label: "#1 Foo", path: "app/A.php", line: 4, context: "CARD-STORY", body: "CARD-ASK" }} onAnswer={vi.fn(async () => true)} />);
    expect(document.querySelector(".comment-context-block")!.textContent).toMatch(/CARD-STORY/);
    expect(document.querySelector<HTMLTextAreaElement>(".draft-box textarea")!.value).toBe("CARD-ASK");
  });
});

describe("context with inline code", () => {
  it("renders prose with inline code spans without a code block", () => {
    const c = { ...draft, comments: [{ ...draft.comments[0], context: "It can only return `$owner->id` or null." }] } as ReviewDraft;
    render(<ReviewDrafts draft={c} locals={{}} onReview={vi.fn(async () => true)} />);
    const block = document.querySelector(".comment-context-block")!;
    expect(block.querySelector("pre")).toBeNull();
    expect(block.querySelector("code")!.textContent).toBe("$owner->id");
  });
});

describe("missing context", () => {
  it("says No context from the bot on an open comment or finding without one, and not on a posted one", () => {
    const bare = { ...draft, comments: [{ ...draft.comments[0], context: undefined }, { id: "c2", severity: "low", path: "a.php", line: 1, body: "POSTED", status: "posted" }] } as ReviewDraft;
    render(<ReviewDrafts draft={bare} locals={{}} onReview={vi.fn(async () => true)} />);
    expect(screen.getAllByText("No context from the bot")).toHaveLength(1);
    cleanup();
    render(<FindingDraft cardId="card-1" finding={{ n: 1, label: "#1 Foo", path: "app/A.php", line: 4, body: "CARD-ASK" }} onAnswer={vi.fn(async () => true)} />);
    expect(screen.getByText("No context from the bot")).toBeTruthy();
  });
});
