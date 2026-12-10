import { describe, expect, it } from "vitest";
import { holdText } from "../src/reviewFindings";

describe("holdText", () => {
  it("says why a fix reply is held, and is null otherwise", () => {
    expect(holdText({})).toBeNull();
    expect(holdText({ auto_post: { state: "failed", reason: "network" } })).toBeNull();
    expect(holdText({ auto_post: { state: "holding", reason: "needs_sha" } })).toBe("Waiting on the fix commit, posts by itself once it's on the PR.");
    expect(holdText({ auto_post: { state: "holding", reason: "not_on_branch", sha: "abc1234def5678" } })).toBe(
      "Waiting on the fix commit abc1234, posts by itself once it's on the PR.",
    );
  });
});
