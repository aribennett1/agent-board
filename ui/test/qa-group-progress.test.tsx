// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Decision } from "../src/data/types";
import { ReviewFindingsBlock } from "../src/ReviewFindingsBlock";
import { GROUP_HOLD_TEXT, findingsProgress, holdText, postsAsGroup, reviewFindings } from "../src/reviewFindings";

afterEach(() => cleanup());

const finding = (n: number, extra: Record<string, unknown> = {}) => ({
  n, label: `#${n} c${n}`, severity: "low", path: "app/Services/PbjExport.php", line: 40 + n, body: `What do you think about guard #${n}?`, status: "pending" as const, ...extra,
});
const card = (id: string, raised_by: string, post_comments: ReturnType<typeof finding>[]): Decision =>
  ({ id, raised_by, title: "Review comments", question: "Which #2153 review comments should be posted inline on GitHub?", context: "", options: [], post_comments, group: "#2153", card_ref: "https://github.com/ROWSHR/rows-backend/pull/2153", created_at: "2026-12-14T15:00:00.000Z" }) as unknown as Decision;
const posted = { answered: { at: "2026-12-14T15:10:00.000Z", action: "post" }, auto_post: { state: "holding", reason: "awaiting_group", at: "2026-12-14T15:10:01.000Z" } };
const skipped = { status: "skipped" as const, answered: { at: "2026-12-14T15:11:00.000Z", action: "skip" } };

describe("QA comments grouped per PR (Eric t1320u)", () => {
  it("shows how many of the PR's comments are answered and that they post once all are", () => {
    const d = card("qa-pr-2153-drafts", "QA", [finding(1, posted), finding(2, skipped), finding(3, posted), finding(4), finding(5)]);
    render(<ReviewFindingsBlock decision={d} answered={new Map()} onAnswer={async () => true} />);
    expect(screen.getByText("3 of 5 answered")).toBeTruthy();
    expect(screen.getAllByText(GROUP_HOLD_TEXT).length).toBeGreaterThan(0);
  });

  it("counts a tap made on this card before the row catches up", () => {
    const d = card("qa-pr-2153-drafts", "QA", [finding(1), finding(2)]);
    expect(findingsProgress(reviewFindings(d), new Map([["1", "Post"]]))).toEqual({ done: 1, total: 2 });
    expect(findingsProgress(reviewFindings(d), new Map([["all", "Don't post any"]]))).toEqual({ done: 2, total: 2 });
  });

  it("a held Post says it waits for the rest of the PR", () => {
    expect(holdText(posted)).toBe(GROUP_HOLD_TEXT);
  });

  it("only QA cards post as a group", () => {
    expect(postsAsGroup({ id: "qa-pr-2153-drafts", raised_by: undefined })).toBe(true);
    expect(postsAsGroup({ id: "engineer-prc-2446-4904996634", raised_by: "Engineer" })).toBe(false);
    const d = card("engineer-prc-2446-4904996634", "Engineer", [finding(1), finding(2)]);
    render(<ReviewFindingsBlock decision={d} answered={new Map()} onAnswer={async () => true} />);
    expect(screen.queryByText(/of 2 answered/)).toBeNull();
  });
});
