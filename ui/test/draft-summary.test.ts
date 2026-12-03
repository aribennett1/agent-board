import { describe, expect, it } from "vitest";
import { draftSummary } from "../src/ReviewDrafts";
import { findingOnEricsTurn } from "../src/cardLifecycle";

const draft = (comments: any[]) => ({ repo: "demo-repo", pr: 4242, comments }) as any;
const NOTE = { at: "2026-11-27T10:00:00.000Z", note: "why?" };

describe("draftSummary follows findingOnEricsTurn", () => {
  const rows = {
    open: { id: "c1", status: "pending" },
    parked: { id: "c2", status: "pending", pending_bot: NOTE },
    answeredNotPosted: { id: "c3", status: "pending", answered: { at: NOTE.at, action: "post" }, auto_post: { state: "failed" } },
  };
  it("counts only findings on his turn as to answer", () => {
    for (const [name, c] of Object.entries(rows)) {
      const s = draftSummary(draft([c]), {});
      expect(s.pending === 1, name).toBe(findingOnEricsTurn(c));
    }
  });
  it("shows With QA when every open finding is parked, and counts a released one again", () => {
    expect(draftSummary(draft([rows.parked]), {}).label).toBe("With QA");
    expect(draftSummary(draft([{ id: "c2", status: "pending" }]), {}).label).toBe("1 to answer");
  });
});

describe("a comment hidden because the code changed is not Eric's", () => {
  const hidden = { id: "c1", status: "pending", code_changed: { head: "bbbbbbb", at: NOTE.at } };
  it("is off his turn, not counted, and the draft has nothing for him", () => {
    expect(findingOnEricsTurn(hidden)).toBe(false);
    expect(draftSummary(draft([hidden]), {})).toMatchObject({ label: "Nothing new", pending: 0, waiting: 0 });
  });
  it("leaves an unchanged sibling counted; a failed post that is hidden is not a Retry", () => {
    expect(draftSummary(draft([hidden, { id: "c2", status: "pending" }]), {}).pending).toBe(1);
    const failed = { ...hidden, answered: { at: NOTE.at, action: "post" }, auto_post: { state: "failed", for: NOTE.at, reason: "anchor_changed" } };
    expect(findingOnEricsTurn(failed)).toBe(false);
  });
});
