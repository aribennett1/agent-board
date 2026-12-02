import test from "node:test";
import assert from "node:assert/strict";
import { postApprovalError } from "../src/raise-core.ts";

const q = "Show the reply status for each PR comment in Blocking merge on the PRs tab?";
const opts = [{ id: "build", label: "Build as drawn" }, { id: "hold", label: "Hold off" }];

test("bot-setup cards about PR comments on the board are not GitHub post cards", () => {
  assert.equal(postApprovalError({ id: "grok-pr-merge-blockers", group: "bots", question: q, options: opts }), null);
  assert.equal(postApprovalError({ id: "grok-pr-merge-blockers", group: "setup", question: q, options: opts }), null);
  assert.equal(postApprovalError({ id: "grok-pr-merge-blockers", question: q, options: opts }), null);
});

test("a PR card asking to post a reply still needs answers_comment", () => {
  const e = postApprovalError({ id: "engineer-x", group: "rows-backend#123", question: "Post the reply on the PR thread?", options: [{ id: "yes", label: "Post" }] });
  assert.match(String(e), /answers_comment/);
});

test("an option that only names a later reply card is not a GitHub post card", () => {
  const e = postApprovalError({ id: "engineer-pr-2122-older-shifts-no-position", group: "#2122", card_ref: "https://github.com/ROWSHR/rows-backend/pull/2122",
    question: "Should older shifts with no position id block site removal on #2122?",
    options: [{ id: "include", label: "Include older shifts" }, { id: "leave_out", label: "Leave them out, then raise a reply card for alexmglover" }] });
  assert.equal(e, null);
});

test("a PR card option to post a reply still needs answers_comment", () => {
  const e = postApprovalError({ id: "engineer-y", group: "#2122", question: "Answer alexmglover on #2122?", options: [{ id: "a", label: "Post a reply to alexmglover" }] });
  assert.match(String(e), /answers_comment/);
});
