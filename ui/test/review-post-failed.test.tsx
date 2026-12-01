// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commentStatus, draftSummary, ReviewDrafts } from "../src/ReviewDrafts";
import { FindingDraft } from "../src/ReviewFindingsBlock";
import { postFailed } from "../src/cardLifecycle";
import { buildFindingPayload, isFindingSettled, postFailText } from "../src/reviewFindings";
import type { Decision, ReviewDraft } from "../src/data/types";

afterEach(() => cleanup());

const AT = "2026-11-26T20:00:00.000Z";
const FAIL = { state: "failed", at: "2026-11-26T20:00:05.000Z", for: AT, reason: "line_not_in_diff" };
const row = (extra: Record<string, unknown> = {}) =>
  ({ id: "c1", severity: "low", path: "a.php", line: 9, body: "Why this?", context: "Because.", status: "pending", answered: { at: AT, action: "post" }, auto_post: FAIL, ...extra }) as any;
const draft = (c: any) => ({ repo: "rows-backend", pr: 2001, verdict: "v", comments: [c] }) as ReviewDraft;

describe("a failed QA auto-post is not shown as posted", () => {
  it("postFailed needs the failure to be for this very answer", () => {
    expect(postFailed(row())).toBe(true);
    expect(postFailed(row({ auto_post: { ...FAIL, for: "2026-11-26T19:00:00.000Z" } }))).toBe(false);
    expect(postFailed(row({ status: "posted" }))).toBe(false);
  });

  it("commentStatus is pending for a failed post, and posted again once he just retried", () => {
    const d = draft(row());
    expect(commentStatus(d, d.comments[0], {})).toBe("pending");
    expect(commentStatus(d, d.comments[0], { "rows-backend#2001:c1": { status: "posted", action: "post", at: "2026-11-26T20:10:00.000Z" } })).toBe("posted");
    expect(commentStatus(d, d.comments[0], { "rows-backend#2001:c1": { status: "posted", action: "post", at: "2026-11-26T19:00:00.000Z" } })).toBe("pending");
  });

  it("a failure for an older answer leaves the row as before (answered means posted)", () => {
    const d = draft(row({ auto_post: { ...FAIL, for: "2026-11-26T19:00:00.000Z" } }));
    expect(commentStatus(d, d.comments[0], {})).toBe("posted");
  });

  it("draftSummary counts the failed row as on his turn", () => {
    expect(draftSummary(draft(row()), {}).label).toBe("1 to answer");
  });

  it("CommentCard shows the failure and Retry post, never 'Sent to assistant to post'", () => {
    const onReview = vi.fn(async () => true);
    const d = draft(row());
    render(<ReviewDrafts draft={d} locals={{}} onReview={onReview} />);
    expect(screen.getAllByText("Post to GitHub failed: the line is no longer in the diff").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Sent to assistant to post/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Post to GitHub" })).toBeNull();
    fireEvent.click(within(document.body).getByRole("button", { name: "Retry post" }));
    expect(onReview).toHaveBeenCalledWith(d, d.comments[0], "post", "Why this?");
  });

  it("a row whose failure was for an older answer renders as before", () => {
    render(<ReviewDrafts draft={draft(row({ auto_post: { ...FAIL, for: "2026-11-26T19:00:00.000Z" } }))} locals={{}} onReview={vi.fn(async () => true)} />);
    expect(screen.queryByText(/Post to GitHub failed/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry post" })).toBeNull();
  });

  it("every reason code has plain words", () => {
    for (const r of ["line_not_in_diff", "unprocessable", "auth", "not_found", "rate_limited", "network", "context_in_body", "missing_anchor", "unknown", "something_new"]) {
      expect(postFailText({ auto_post: { reason: r } })).toMatch(/^Post to GitHub failed: [a-zA-Z]/);
    }
  });
});

describe("Home card findings", () => {
  const finding = { n: 1, label: "#1 c1", review: "c1", severity: "low", path: "a.php", line: 9, body: "Why this?", status: "pending", answered: { at: AT, action: "post" }, auto_post: FAIL } as any;
  const card = { id: "qa-2001-drafts", title: "Drafts", question: "Which comments?", options: [], group: "rows-backend#2001", card_ref: "https://github.com/ROWSHR/rows-backend/pull/2001", post_comments: [finding] } as unknown as Decision;

  it("a failed post is not settled, whatever he remembers saying", () => {
    expect(isFindingSettled(finding, "Post")).toBe(false);
    expect(isFindingSettled({ ...finding, auto_post: { ...FAIL, for: "x" } }, "Post")).toBe(true);
  });

  it("shows the failure and a Retry post button", () => {
    render(<FindingDraft cardId={card.id} finding={finding} answered="Post" onAnswer={vi.fn(async () => true)} />);
    expect(screen.getByText("Post to GitHub failed: the line is no longer in the diff")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry post" })).toBeTruthy();
  });

  it("the retry payload is the row-style answer, with no card_id", () => {
    const p = buildFindingPayload(card, 1, "post", undefined, new Date("2026-11-26T21:00:00.000Z")) as any;
    expect(p).toMatchObject({ event: "review.answer", decision_id: "review:rows-backend#2001:c1", repo: "rows-backend", comment_id: "c1", action: "post", path: "a.php", line: 9, body: "Why this?", severity: "low", answered_at: "2026-11-26T21:00:00.000Z" });
    expect(p.card_id).toBeUndefined();
    expect(p.finding).toBeUndefined();
  });

  it("a normal Post is still the card payload", () => {
    const ok = { ...card, post_comments: [{ ...finding, answered: undefined, auto_post: undefined }] } as Decision;
    expect(buildFindingPayload(ok, 1, "post", undefined, new Date()) as any).toMatchObject({ decision_id: "qa-2001-drafts:1", card_id: "qa-2001-drafts", finding: 1 });
  });
});
