import test from "node:test";
import assert from "node:assert/strict";
import { lintRaise, triageError } from "../src/raise-core.ts";

test("a recommendation on a Post card with no options says to leave it out", () => {
  assert.match(String(triageError({ options: [], recommendation: { id: "post", reason: "fine" } })), /leave recommendation out/);
});

test("recommendation.id refusal lists the option ids", () => {
  assert.match(String(triageError({ options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], recommendation: { id: "c", reason: "x" } })), /\(a, b\)/);
});

test("answers_comment.pr given as a string becomes the PR number", () => {
  const d: any = { id: "engineer-x", answers_comment: { author: "a", pr: "#1838", url: "https://github.com/ROWSHR/rows-backend/pull/1838", body: "b" } };
  lintRaise(d, "raise");
  assert.equal(d.answers_comment.pr, 1838);
});

test("a refused raise also names a missing what_happens_after", () => {
  const r: any = lintRaise({ id: "engineer-x", title: "Period start clear", context: "x", question: "q", options: [], recommendation: { id: "post", reason: "r" } }, "raise");
  assert.ok(r && /leave recommendation out/.test(r.msg) && /what_happens_after/.test(r.msg), r?.msg);
});
