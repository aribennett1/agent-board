import type { FeedPr } from "../src/liveLists";
import { parseReviewGate } from "../../src/review-gate";
import g2122 from "../../test/fixtures/review-gate/rows-backend-2122.md?raw";
import g2115 from "../../test/fixtures/review-gate/rows-backend-2115.md?raw";
import g2114 from "../../test/fixtures/review-gate/rows-backend-2114.md?raw";
import g2104 from "../../test/fixtures/review-gate/rows-backend-2104.md?raw";
import g2103 from "../../test/fixtures/review-gate/rows-backend-2103.md?raw";
import g2076 from "../../test/fixtures/review-gate/rows-backend-2076.md?raw";
import g2036 from "../../test/fixtures/review-gate/rows-backend-2036.md?raw";

// Sample rows: real PR numbers, titles and gate comments from rows-backend (Dec 2 2026), with states picked so every case shows.
const hrs = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const link = (n: number) => `https://github.com/ROWSHR/rows-backend/pull/${n}`;
const base = (n: number, title: string, over: Partial<FeedPr>): FeedPr => ({
  repo: "rows-backend", number: n, title, link: link(n), author: "aribennett1", who: "Involves you", state: "ready", ci: "passing",
  checks: { passed: 14, failed: 0, pending: 0, failing: [] }, comments: 0, labels: [], approved_by: [], change_requests: [], threads: [],
  mergeable: "MERGEABLE", base: "dev", other_requested: [], created_at: hrs(30), updated_at: hrs(2), ...over,
});
const blk = (who: "eric" | "ci" | "engineer" | "reviewers" | "qa", label: string) => ({ who, label });
const st = (stage: "draft" | "ready" | "approved", ...blockers: ReturnType<typeof blk>[]) => ({ stage, blockers, stalled: null, unattended: null });
const thread = (id: string, author: string, gist: string, reply = false) => ({ id, author, path: "app/Models/EmployeePosition.php", url: link(2122), at: hrs(5), gist, resolved: false, reply: reply ? { gist: "Fixed", at: hrs(1), url: link(2122) } : null });

export const PRS: FeedPr[] = [
  // Tier 1, changes requested by two people, 0/1 approvals, bots passed (the example Eric pasted).
  base(2122, "ROWS-5426: Edit sites on a position and block duplicate positions", {
    state: "changes requested", gate: parseReviewGate(g2122)!, ticket: { id: "ROWS-5426", link: "#", stage: "In review" },
    change_requests: [{ by: "abucurows", gist: "Guard the site sync" }, { by: "alexmglover", gist: "Add a test for the overlap" }],
    threads: [thread("t1", "abucurows", "Guard the site sync"), thread("t2", "alexmglover", "Add a test for the overlap", true)], comments: 6,
    my_status: st("ready", blk("engineer", "Changes requested by abucurows, alexmglover")),
  }),
  // Tier 3 with a required approver, partial approvals, merge conflict.
  base(2104, "ROWS-5832: Block hiring a not-eligible-for-rehire person through an SSN match", {
    gate: parseReviewGate(g2104)!, mergeable: "CONFLICTING", approved_by: ["abucurows"], ticket: { id: "ROWS-5832", link: "#" }, comments: 3,
    my_status: st("ready", blk("engineer", "Merge conflicts with dev"), blk("reviewers", "Waiting on zedatrix")),
  }),
  // Tier 1, 0/1 approvals, CI failing.
  base(2114, "ROWS-4976: Only Active employees get new policy assignments", {
    gate: parseReviewGate(g2114)!, ci: "failing", checks: { passed: 12, failed: 2, pending: 0, failing: ["phpstan", "tests (shard 3)"] }, ticket: { id: "ROWS-4976", link: "#" },
    my_status: st("ready", blk("ci", "tests (shard 3) failing"), blk("ci", "phpstan failing")),
  }),
  // Tier 3, Cally stale (new push), 0/3, required approver, CI running.
  base(2103, "ROWS-5222: Recurring earning edit rules before and after payroll use", {
    gate: parseReviewGate(g2103)!, ci: "pending", checks: { passed: 9, failed: 0, pending: 5, failing: [] }, ticket: { id: "ROWS-5222", link: "#" }, comments: 1,
    my_status: st("ready", blk("qa", "QA is checking the latest push"), blk("ci", "5 checks still running")),
  }),
  // Tier 1, changes requested, Cally stale, a bot that has not passed.
  base(2076, "ROWS-6037: Let managers add a same-day suspension after ending one", {
    state: "changes requested", gate: parseReviewGate(g2076.replace("- [x] Bot review `Cursor Bugbot` passed", "- [ ] Bot review `Cursor Bugbot` has not passed"))!,
    change_requests: [{ by: "vladutdb", gist: "Resume rotations when a suspension is cancelled" }], threads: [thread("t3", "vladutdb", "Resume rotations when a suspension is cancelled")], comments: 4, ticket: { id: "ROWS-6037", link: "#" },
    my_status: st("ready", blk("eric", "Answer: Slack reply on the rotation question"), blk("engineer", "Changes requested by vladutdb")),
  }),
  // Tier 2, 0/2 approvals, everything else green.
  base(2036, "ROWS-5089: Endpoint for adding missing PTO without an employee request", {
    gate: parseReviewGate(g2036)!, other_requested: ["vladutdb", "abucurows"], ticket: { id: "ROWS-5089", link: "#" }, updated_at: hrs(20),
    my_status: st("ready", blk("reviewers", "Ready, reviewers asked: vladutdb, abucurows")),
  }),
  // Everything met: ready to merge.
  base(2115, "ROWS-5225: Only allow Don't pay once a suspension has an end date and a final outcome", {
    state: "approved", gate: parseReviewGate(g2115)!, approved_by: ["vladutdb"], ticket: { id: "ROWS-5225", link: "#", stage: "Ready to merge" }, updated_at: hrs(8),
    my_status: st("approved", blk("eric", "Approved: merge it")),
  }),
  // A draft: the gate has not run.
  base(2027, "ROWS-4410: Approved time off shows on the timecard as a paid time off segment", {
    state: "draft", ticket: { id: "ROWS-4410", link: "#" }, updated_at: hrs(50),
    my_status: st("draft", blk("eric", "Draft: mark it ready")),
  }),
];
