import { test } from "node:test";
import assert from "node:assert/strict";
import { isPerFindingReviewCard, perFindingReviewError } from "../src/raise-core.ts";

const waitingOn = (context: string) => ({
  id: "qa-2019-waiting-on", title: "Waiting-on comment for Alex", question: "Post this waiting-on comment?", context,
  options: [{ id: "post", label: "Post as written", post_text: "Hey, still waiting on a re-review." }, { id: "edit", label: "Edit, then post" }, { id: "skip", label: "Don't post" }],
});

test("a single waiting-on comment card that says 'review' keeps its Don't post option", () => {
  const d = waitingOn("Alex Glover's review still blocks it; he needs to take another look.");
  assert.equal(isPerFindingReviewCard(d), false);
  assert.equal(perFindingReviewError(d), null);
});

test("a findings review card with comment options and Post none is still refused", () => {
  const d = { id: "qa-2262-drafts", title: "Review drafts", question: "Which comments?", context: "My review of #2262.",
    options: [{ id: "c1", label: "#1", post_text: "a", path: "a.php" }, { id: "c2", label: "#2", post_text: "b", path: "b.php" }, { id: "none", label: "Post none" }] };
  assert.equal(isPerFindingReviewCard(d), true);
  assert.match(String(perFindingReviewError(d)), /Post none/);
});

test("two path-less comment options in a review card are still a findings review", () => {
  const d = { id: "x", title: "Review", question: "Post?", context: "review", options: [{ id: "a", label: "A", post_text: "a" }, { id: "b", label: "B", post_text: "b" }, { id: "skip", label: "Don't post" }] };
  assert.equal(isPerFindingReviewCard(d), true);
});
