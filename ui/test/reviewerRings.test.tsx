// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { type FeedPr, type FeedThread } from "../src/liveLists";
import { isReviewerBot, reviewerFaces, reviewerTitle } from "../src/reviewerRings";
import type { MyPrStatus } from "../../src/my-pr-status";

afterEach(cleanup);

const thread = (author: string, extra: Partial<FeedThread> = {}): FeedThread => ({
  id: `${author}-${extra.path ?? "a"}`, author, path: "a.ts", url: "https://github.com/c/1", at: "x", gist: "note", resolved: false, reply: null, ...extra,
});
const replied = { gist: "ok", at: "y", url: "https://github.com/c/r" };

describe("reviewerFaces", () => {
  it("a pulsing red ring is unanswered comments; a still blue ring is waiting on them to re-review", () => {
    const faces = reviewerFaces({
      approved_by: ["vladutdb"],
      change_requests: [{ by: "zedatrix", gist: "fix this", url: "u" }, { by: "alexmglover", gist: "rename", url: "u2" }],
      threads: [
        thread("zedatrix"), // unanswered → need + changes
        thread("alexmglover", { reply: replied }), // we replied, still open, changes requested → wait
        thread("abucurows"), // unanswered, no formal review → need
        thread("vladutdb", { resolved: true, reply: replied }), // approved, all resolved → no ring + check
        thread("cursor"), // bot, omitted
      ],
    });
    expect(faces.map((f) => [f.login, f.ring, f.review])).toEqual([
      ["zedatrix", "need", "changes"],
      ["abucurows", "need", null],
      ["alexmglover", "wait", "changes"],
      ["vladutdb", null, "approved"],
    ]);
  });

  it("skips bots and people whose threads are all resolved with no review state", () => {
    expect(isReviewerBot("cursor")).toBe(true);
    expect(isReviewerBot("claude")).toBe(true);
    expect(isReviewerBot("Copilot")).toBe(true);
    expect(isReviewerBot("zedatrix")).toBe(false);
    const faces = reviewerFaces({
      threads: [thread("cursor"), thread("abucurows", { resolved: true, reply: replied })],
    });
    expect(faces).toEqual([]);
  });

  it("titles name the person, the badge, and the ring", () => {
    expect(reviewerTitle({ login: "zedatrix", ring: "need", review: "changes" })).toBe(
      "zedatrix · requested changes · you need to address their comments",
    );
    expect(reviewerTitle({ login: "vladutdb", ring: null, review: "approved" })).toBe("vladutdb · approved");
    expect(reviewerTitle({ login: "alexmglover", ring: "wait", review: "changes" })).toBe(
      "alexmglover · requested changes · waiting on them to re-review",
    );
  });
});

describe("My PRs Approved column", () => {
  const status: MyPrStatus = { stage: "ready", blockers: [{ who: "eric", label: "Answer: a card" }], stalled: null, unattended: null };
  const pr: FeedPr = {
    repo: "widgets", number: 42, title: "Change 42", link: "https://github.com/acme/widgets/pull/42",
    author: "me", who: "Involves you", state: "changes requested", ci: "passing", my_status: status,
    updated_at: new Date().toISOString(),
    approved_by: ["vladutdb"],
    change_requests: [{ by: "zedatrix", gist: "fix this", url: "https://github.com/r/1" }],
    threads: [thread("zedatrix"), thread("vladutdb", { resolved: true, reply: replied })],
    comments: 8,
  };

  it("draws a pulsing red ring on unanswered comments and a check or X on the review state", () => {
    render(<MyPrs items={[pr]} meta={{ fetched_at: "2026-12-02T18:00:00.000Z", github: { ok: true } }} />);
    const col = document.querySelector<HTMLElement>('[data-pr="widgets/42"] [data-col="approved"]')!;
    const faces = Array.from(col.querySelectorAll(".rev-face"));
    expect(faces.map((f) => [f.querySelector("img")?.getAttribute("alt"), f.getAttribute("data-ring"), f.getAttribute("data-review")])).toEqual([
      ["zedatrix", "need", "changes"],
      ["vladutdb", null, "approved"],
    ]);
    expect(faces[0].className).toContain("ring-need");
    expect(faces[1].className).not.toMatch(/ring-/);
    expect(faces[0].querySelector(".rev-badge.x")).toBeTruthy();
    expect(faces[1].querySelector(".rev-badge.check")).toBeTruthy();
    expect(col.querySelector("[data-col=changes]")).toBeNull();
  });
});

describe("reviewer rings help key", () => {
  const status: MyPrStatus = { stage: "ready", blockers: [{ who: "eric", label: "Answer: a card" }], stalled: null, unattended: null };
  const pr: FeedPr = {
    repo: "widgets", number: 42, title: "Change 42", link: "https://github.com/acme/widgets/pull/42",
    author: "me", who: "Involves you", state: "ready", ci: "passing", my_status: status, updated_at: new Date().toISOString(),
    approved_by: ["vladutdb"], comments: 2,
  };

  it("starts closed; the ? by PR opens a legend with the same ring marks, and Got it or Escape closes it", () => {
    render(<MyPrs items={[pr]} meta={{ fetched_at: "2026-12-02T18:00:00.000Z", github: { ok: true } }} />);
    const btn = screen.getByRole("button", { name: "What do the My PRs columns mean?" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(btn);
    const dlg = screen.getByRole("dialog", { name: "What do the My PRs columns mean?" });
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const items = Array.from(dlg.querySelectorAll("li")).filter((li) => li.querySelector(".rev-face")).map((li) => [
      li.querySelector(".rev-face")?.getAttribute("data-ring"),
      li.querySelector(".rev-face")?.getAttribute("data-review"),
      li.textContent?.replace(/\s+/g, " ").trim(),
    ]);
    expect(items).toEqual([
      ["need", null, "Comments you haven't answered (pulses)"],
      ["wait", null, "Waiting on them"],
      [null, "approved", "They approved"],
      [null, "changes", "They requested changes"],
    ]);
    expect(dlg.querySelector(".ring-need")).toBeTruthy();
    expect(dlg.querySelector(".ring-wait")).toBeTruthy();
    expect(dlg.querySelector(".rev-badge.check")).toBeTruthy();
    expect(dlg.querySelector(".rev-badge.x")).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: "Got it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(btn);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
