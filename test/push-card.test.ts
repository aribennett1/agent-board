import test from "node:test";
import assert from "node:assert/strict";
import { isPushCard } from "../src/raise-core.ts";

test("bot-setup cards about the board are never push cards, even with pr in the id and push in the question", () => {
  const q = "Build the comment status counts on My PRs and push them to the board?";
  assert.equal(isPushCard({ id: "grok-pr-comment-status", question: q }), false);
  assert.equal(isPushCard({ id: "grok-pr-comment-status", group: "bots", question: q }), false);
  assert.equal(isPushCard({ id: "grok-pr-comment-status", group: "setup", question: q }), false);
});

test("a PR card about pushing still counts as a push card", () => {
  assert.equal(isPushCard({ id: "engineer-fix", group: "#123", question: "Push the fix to the PR branch?" }), true);
});
