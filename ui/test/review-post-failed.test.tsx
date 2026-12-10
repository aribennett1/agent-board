// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commentStatus, draftSummary, ReviewDrafts } from "../src/ReviewDrafts";
import { FindingDraft } from "../src/ReviewFindingsBlock";
import { postFailed } from "../src/cardLifecycle";
import { buildFindingPayload, isFindingSettled } from "../src/reviewFindings";
import type { Decision, ReviewDraft } from "../src/data/types";

// Once Eric taps Post the comment is the board's (Eric, Dec 10 2026 12:08 PM ET): a post GitHub refused goes back to the bot, never back on his turn,
// with no "Post to GitHub failed" banner and no Retry post button.
afterEach(() => cleanup());

const AT = "2026-11-26T20:00:00.000Z";
const FAIL = { state: "failed", at: "2026-11-26T20:00:05.000Z", for: AT, reason: "line_not_in_diff" };
const row = (extra: Record<string, unknown> = {}) =>
  ({ id: "c1", severity: "low", path: "a.php", line: 9, body: "Why this?", context: "Because.", status: "pending", answered: { at: AT, action: "post" }, auto_post: FAIL, ...extra }) as any;
const draft = (c: any) => ({ repo: "rows-backend", pr: 2001, verdict: "v", comments: [c] }) as ReviewDraft;

describe("a refused auto-post is the bot's, not Eric's", () => {
  it("postFailed still needs the failure to be for this very answer", () => {
    expect(postFailed(row())).toBe(true);
    expect(postFailed(row({ auto_post: { ...FAIL, for: "2026-11-26T19:00:00.000Z" } }))).toBe(false);
    expect(postFailed(row({ status: "posted" }))).toBe(false);
  });

  it("the row counts as answered (not his turn), whatever the post did", () => {
    const d = draft(row());
    expect(commentStatus(d, d.comments[0], {})).toBe("posted");
    expect(draftSummary(d, {}).label).not.toBe("1 to answer");
  });

  it("no failure banner and no Retry post on the Reviews tab", () => {
    render(<ReviewDrafts draft={draft(row())} locals={{}} onReview={vi.fn(async () => true)} />);
    expect(screen.queryByText(/Post to GitHub failed|GitHub refused/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry post" })).toBeNull();
  });
});

describe("Home card findings", () => {
  const finding = { n: 1, label: "#1 c1", review: "c1", severity: "low", path: "a.php", line: 9, body: "Why this?", status: "pending", answered: { at: AT, action: "post" }, auto_post: FAIL } as any;
  const card = { id: "qa-2001-drafts", title: "Drafts", question: "Which comments?", options: [], group: "rows-backend#2001", card_ref: "https://github.com/ROWSHR/rows-backend/pull/2001", post_comments: [finding] } as unknown as Decision;

  it("a refused post is settled for Eric", () => {
    expect(isFindingSettled(finding, "Post")).toBe(true);
    expect(isFindingSettled(finding)).toBe(true);
  });

  it("shows no failure and no Retry post", () => {
    render(<FindingDraft cardId={card.id} finding={finding} answered="Post" onAnswer={vi.fn(async () => true)} />);
    expect(screen.queryByText(/Post to GitHub failed|GitHub refused/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry post" })).toBeNull();
  });

  it("a normal Post is still the card payload", () => {
    const ok = { ...card, post_comments: [{ ...finding, answered: undefined, auto_post: undefined }] } as Decision;
    expect(buildFindingPayload(ok, 1, "post", undefined, new Date()) as any).toMatchObject({ decision_id: "qa-2001-drafts:1", card_id: "qa-2001-drafts", finding: 1 });
  });
});
