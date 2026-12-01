// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MyPrs, MyTickets, OthersPrs, PlannerTickets } from "../src/LiveLists";
import type { Ticket } from "../src/data/types";
import { counts, groupPlanner, nudgeNote, nudgeReadyAt, plannerCount, groupMine, groupOthers, groupTickets, linesChanged, mineHasOpenItems, mineOpenReasons, readyToApprove, type FeedPr, type FeedTicket } from "../src/liveLists";

afterEach(cleanup);

const pr = (n: number, extra: Partial<FeedPr> = {}): FeedPr => ({
  repo: "rows-backend", number: n, title: `PR ${n}`, link: `https://github.com/ROWSHR/rows-backend/pull/${n}`, author: "sam", who: "Involves you",
  state: "ready", ci: "passing", checks: { passed: 15, failed: 0, pending: 0, failing: [] }, reviews: 1,
  labels: [{ name: "Ready For Review!", color: "0e8a16" }], comments: 7, additions: 120, deletions: 30, files: 4, unresolved_count: 0, unresolved: [],
  branch: "feat", base: "dev", body: "Adds the **thing**.", updated_at: new Date().toISOString(), ...extra,
});
const ticket = (id: string, status: string, extra: Partial<FeedTicket> = {}): FeedTicket => ({ id, title: `T ${id}`, status, link: `https://linear.app/x/${id}`, priority: 2, priority_label: "High", project: "Payroll", labels: [{ name: "BE" }], prs: [], ...extra });
const ok = { fetched_at: "2026-11-26T17:41:00.000Z", github: { ok: true }, linear: { ok: true, configured: true } };

describe("grouping", () => {
  it("My PRs: has open items (changes requested, failing checks, comments for you), then in review, then drafts", () => {
    const items = [pr(1), pr(2, { state: "changes requested" }), pr(3, { ci: "failing" }), pr(4, { unresolved_count: 2 }), pr(5, { state: "draft", ci: "failing" })];
    expect(groupMine(items).map((g) => [g.key, g.title, g.items.map((p) => p.number)])).toEqual([["open", "Has open items", [2, 3, 4]], ["review", "In review", [1]], ["draft", "Drafts", [5]]]);
    expect(mineHasOpenItems(pr(5, { state: "draft", ci: "failing" }))).toBe(false);
    expect(counts({ tickets: [], mine: items, others: [] }).mineNeeds).toBe(3);
    expect(mineOpenReasons(pr(2, { state: "changes requested" }))).toEqual(["changes requested"]);
    expect(mineOpenReasons(pr(3, { ci: "failing", checks: { passed: 13, failed: 2, pending: 0, failing: ["test", "lint"] } }))).toEqual(["2 failing checks"]);
    expect(mineOpenReasons(pr(4, { unresolved_count: 3 }))).toEqual(["3 unresolved comments"]);
  });

  it("Others' PRs: review requests first, then the rest, then drafts, with Ready to approve only when it is safe", () => {
    const items = [pr(1), pr(2, { who: "Your review requested" }), pr(3, { state: "draft" })];
    expect(groupOthers(items).map((g) => [g.key, g.items.map((p) => p.number)])).toEqual([["asked", [2]], ["involved", [1]], ["draft", [3]]]);
    expect(readyToApprove(pr(2))).toBe(true);
    expect(readyToApprove(pr(2, { ci: "failing" }))).toBe(false);
    expect(readyToApprove(pr(2, { unresolved_count: 1 }))).toBe(false);
    expect(readyToApprove(pr(2, { state: "changes requested" }))).toBe(false);
  });

  it("Others' PRs: a PR QA drafted a review for gets its own group even when Eric's review was not requested", () => {
    const items = [pr(1), pr(2, { who: "Your review requested" }), pr(2004, { who: "Not requested, QA drafted", qa_drafted: true })];
    expect(groupOthers(items).map((g) => [g.key, g.title, g.items.map((p) => p.number)])).toEqual([
      ["asked", "Your review requested", [2]], ["qa", "Not requested, QA drafted", [2004]], ["involved", "You're involved", [1]],
    ]);
    render(<OthersPrs items={items} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="rows-backend/2004"]')!;
    expect(within(row).getByText("Not requested, QA drafted").className).toBe("strong");
    expect(within(row).queryByText("Ready to approve")).toBeNull();
  });

  it("tickets group by Linear status in the order given", () => {
    expect(groupTickets([ticket("A-1", "In Progress"), ticket("A-2", "In Progress"), ticket("A-3", "Todo")]).map((g) => [g.title, g.items.length])).toEqual([["In Progress", 2], ["Todo", 1]]);
  });
  it("formats lines changed", () => expect(linesChanged({ additions: 927, deletions: 75 })).toBe("+927 \u221275"));
});

describe("rows", () => {
  it("a PR row shows labels, comment count, +/-, files, checks and review state, with the description collapsed under a chevron", () => {
    render(<OthersPrs items={[pr(9, { who: "Your review requested", pr_status: { did: "commented", rereq_at: null, waiting: ["Author to reply or push (2 open threads)", "Merge conflicts"] }, unresolved_count: 2, unresolved: [{ author: "ann", path: "a.php", body: "Rename this", url: "https://github.com/x" }] })]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="rows-backend/9"]')!;
    expect(within(row).getByText("PR 9")).toBeTruthy();
    expect(within(row).getByText("Ready For Review!")).toBeTruthy();
    expect(within(row).getByText("7 comments")).toBeTruthy();
    expect(within(row).getByText("2 unresolved")).toBeTruthy();
    expect(row.querySelector(".diff")?.textContent).toBe("+120 \u221230");
    expect(within(row).getByText("4 files")).toBeTruthy();
    expect(within(row).getByText("Commented")).toBeTruthy();
    expect(row.querySelector(".waiting-on")?.textContent).toBe("Waiting on: Author to reply or push (2 open threads) \u00b7 Merge conflicts");
    expect(within(row).getByText("sam")).toBeTruthy();
    expect(within(row).getByText("rows-backend #9")).toBeTruthy();
    expect(row.querySelector(".live-body")).toBeNull();
    expect(screen.queryByText("thing")).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Expand" }));
    expect(row.querySelector(".live-desc strong")?.textContent).toBe("thing");
    expect(within(row).getByText("Rename this")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Collapse" }));
    expect(row.querySelector(".live-body")).toBeNull();
  });

  it("My PRs lists failing checks and the comments left for him", () => {
    render(<MyPrs items={[pr(3, { ci: "failing", checks: { passed: 13, failed: 1, pending: 0, failing: ["test"] }, unresolved_count: 1, unresolved: [{ author: "bo", path: "b.php", body: "Fix the null case", url: "" }] })]} meta={ok} />);
    expect(screen.getByRole("region", { name: "Has open items" })).toBeTruthy();
    const row = document.querySelector<HTMLElement>('[data-pr="rows-backend/3"]')!;
    expect(within(row).getByText("1 failing check")).toBeTruthy();
    expect(within(row).getByText("1 unresolved comment")).toBeTruthy();
    expect(within(row).queryByText("Needs you")).toBeNull();
    expect(within(row).getByText("1 failing")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Expand" }));
    expect(within(row).getByText(/Failing checks: test/)).toBeTruthy();
    expect(within(row).getByText("Comments left for you to address (1)")).toBeTruthy();
    expect(within(row).getByText("Fix the null case")).toBeTruthy();
  });

  it("reserves Needs you for a My PR that has an open board card", () => {
    render(<MyPrs items={[pr(3, { ci: "failing", checks: { passed: 13, failed: 1, pending: 0, failing: ["test"] } })]} meta={ok} x={{ needsYou: (p) => p.number === 3 }} />);
    const row = document.querySelector<HTMLElement>('[data-pr="rows-backend/3"]')!;
    expect(within(row).getByText("Needs you")).toBeTruthy();
    expect(within(row).getByText("1 failing check")).toBeTruthy();
  });

  it("a ticket row shows its Linear status, priority, project, labels and linked PRs under a status heading", () => {
    render(<MyTickets items={[ticket("ROWS-1", "In Review", { prs: ["https://github.com/ROWSHR/rows-backend/pull/12"] })]} meta={ok} />);
    expect(screen.getByRole("region", { name: "In Review" })).toBeTruthy();
    const row = document.querySelector<HTMLElement>('[data-ticket="ROWS-1"]')!;
    expect(within(row).getByText("High")).toBeTruthy();
    expect(row.querySelector(".status-pill")?.textContent).toBe("In Review");
    expect(within(row).getByText("Payroll")).toBeTruthy();
    expect(within(row).getByText("BE")).toBeTruthy();
    expect(within(row).getByText("PR rows-backend #12")).toBeTruthy();
    expect(within(row).getByRole("link", { name: "T ROWS-1" }).getAttribute("href")).toBe("https://linear.app/x/ROWS-1");
  });

  it("says what is wrong when a source is down, or when Linear has no key", () => {
    const { rerender } = render(<MyTickets items={[]} meta={{ github: { ok: true }, linear: { ok: false, configured: false } }} />);
    expect(screen.getByRole("status").textContent).toMatch(/LINEAR_API_KEY/);
    rerender(<MyPrs items={[]} meta={{ github: { ok: false, error: "gh: HTTP 504" }, linear: { ok: true, configured: true } }} />);
    expect(screen.getByRole("status").textContent).toMatch(/GitHub fetch failed: gh: HTTP 504/);
    expect(screen.getByText("No open PRs of yours.")).toBeTruthy();
  });
});

describe("Planner view", () => {
  const row = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, name: `Name ${id}`, status: "Planning", stage: "Planning", received: true, blockers: [], open_cards: [], last_bot_touch: new Date().toISOString(), stalled: false, link: `https://linear.example.test/${id}`, ...extra });

  it("groups each ticket once: you, stalled, not sent, others, moving", () => {
    const items = [
      row("ROWS-1"),
      row("ROWS-2", { blockers: ["Waiting on product"] }),
      row("ROWS-3", { received: false, stage: "Not started", blockers: ["Not sent to Planner"] }),
      row("ROWS-4", { stalled: true, blockers: ["Waiting on product", "Stalled"] }),
      row("ROWS-5", { stalled: true, blockers: ["Waiting on you", "Waiting on product", "Stalled"] }),
      row("ROWS-6", { received: false, stage: "Outside Planner", status: "Outside Planner" }),
    ];
    expect(groupPlanner(items).map((g) => [g.title, g.items.map((t) => t.id)])).toEqual([
      ["Waiting on you", ["ROWS-5"]], ["Stalled", ["ROWS-4"]], ["Not sent to Planner", ["ROWS-3"]], ["Waiting on others", ["ROWS-2"]], ["Moving", ["ROWS-1", "ROWS-6"]],
    ]);
    expect(plannerCount(items)).toEqual({ you: 1, needs: 2 });
  });

  it("renders chips, the stalled reason, card links and the missing-file note", () => {
    const t = row("ROWS-5", { linear_state: "In Progress", stage: "Waiting on Eric", stalled: true, stalled_reason: "No Planner progress for 1d 2h", blockers: ["Waiting on you", "Waiting on product", "Stalled"], open_cards: [{ id: "planner-ROWS-5-q1", title: "Pick one" }], product_link: "https://slack.example.test/p1" });
    render(<PlannerTickets items={[t, row("ROWS-6", { received: false, stage: "Not started", blockers: ["Not sent to Planner"] })]} linear={false} />);
    expect(screen.getByText(/Linear list not found \(open-tickets.json\)/)).toBeTruthy();
    const r = within(screen.getByText("Name ROWS-5").closest("li") as HTMLElement);
    expect(r.getByText("Waiting on you").className).toContain("needs-you");
    expect(r.getByText("Stalled").className).toContain("warn");
    for (const s of ["Waiting on product", "Planner has it", "In Progress", "Waiting on Eric", "No Planner progress for 1d 2h"]) expect(r.getByText(s)).toBeTruthy();
    expect(r.getByText("Pick one").getAttribute("href")).toBe("#decision/planner-ROWS-5-q1");
    expect(r.getByText("ROWS-5").getAttribute("href")).toBe("https://linear.example.test/ROWS-5");
    expect(screen.getAllByText("Not sent to Planner").length).toBeGreaterThan(1);
  });
});

describe("Nudge button", () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  const row = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, name: `Name ${id}`, status: "Planning", stage: "Planning", received: true, blockers: [], open_cards: [], last_bot_touch: null, stalled: false, link: `https://linear.example.test/${id}`, ...extra });
  const button = (id: string) => within(document.querySelector<HTMLElement>(`[data-ticket="${id}"]`)!);
  afterEach(() => vi.unstubAllGlobals());

  it("labels the button by whom it wakes; rows waiting on you or product have none; stalled is emphasized", () => {
    render(<PlannerTickets items={[
      row("ROWS-1", { stalled: true, blockers: ["Stalled"], nudge: { bot: "Planner", kind: "nudge", emphasized: true } }),
      row("ROWS-2", { received: false, stage: "Not started", blockers: ["Not sent to Planner"], nudge: { bot: "Planner", kind: "start", emphasized: false } }),
      row("ROWS-3", { stage: "QA plan review", blockers: ["Waiting on QA"], nudge: { bot: "QA", kind: "nudge", emphasized: false } }),
      row("ROWS-4", { blockers: ["Waiting on you"], nudge: null }),
    ]} linear />);
    expect(button("ROWS-1").getByRole("button", { name: "Nudge Planner" }).className).toBe("btn");
    expect(button("ROWS-2").getByRole("button", { name: "Send to Planner" }).className).toBe("btn ghost");
    expect(button("ROWS-3").getByRole("button", { name: "Nudge QA" }).className).toBe("btn ghost");
    expect(button("ROWS-4").queryByRole("button")).toBeNull();
  });

  it("is disabled until nudge_ready_at with a tooltip, and shows the nudged text, in warn style when unanswered", () => {
    const n = { bot: "QA", kind: "nudge" as const, emphasized: true };
    render(<PlannerTickets items={[
      row("ROWS-1", { nudge: n, nudged_at: ago(2), nudge_ready_at: at(8) }),
      row("ROWS-2", { nudge: n, nudged_at: ago(40), nudge_ready_at: ago(30), nudge_unanswered: true }),
    ]} linear />);
    const b = button("ROWS-1").getByRole("button") as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.title).toMatch(/^You can nudge again at \d{1,2}:\d{2} [AP]M ET$/);
    expect(button("ROWS-1").getByText("Nudged 2m ago").className).toBe("nudge-note");
    expect((button("ROWS-2").getByRole("button") as HTMLButtonElement).disabled).toBe(false);
    expect(button("ROWS-2").getByText("Nudged 40m ago, no reply from QA").className).toContain("warn");
  });

  it("click shows Nudging…, then Nudged just now; an error shows the server's text", async () => {
    let finish!: (r: unknown) => void;
    const f = vi.fn().mockImplementationOnce(() => new Promise((res) => (finish = res)));
    vi.stubGlobal("fetch", f);
    const n = { bot: "Planner", kind: "nudge" as const, emphasized: true };
    render(<PlannerTickets items={[row("ROWS-1", { nudge: n }), row("ROWS-2", { nudge: n })]} linear />);
    fireEvent.click(button("ROWS-1").getByRole("button"));
    expect(button("ROWS-1").getByRole("button", { name: "Nudging…" })).toBeTruthy();
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ ticket: "ROWS-1" });
    expect(f.mock.calls[0][0]).toBe("/__ab/tickets/nudge");
    finish({ ok: true, json: async () => ({ ok: true, nudged_at: new Date().toISOString() }) });
    expect(await button("ROWS-1").findByRole("button", { name: "Nudged just now" })).toBeTruthy();
    expect((button("ROWS-1").getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    f.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({ error: "You can nudge Planner again at 6:10 PM ET" }) });
    fireEvent.click(button("ROWS-2").getByRole("button"));
    expect((await button("ROWS-2").findByRole("alert")).textContent).toBe("You can nudge Planner again at 6:10 PM ET");
  });

  it("pure helpers: the note and the unlock time", () => {
    const now = new Date("2026-11-26T23:00:00.000Z");
    const t = { nudge: { bot: "Engineer", kind: "nudge" as const, emphasized: false }, nudged_at: "2026-11-26T22:58:00.000Z", nudge_ready_at: "2026-11-26T23:08:00.000Z" };
    expect(nudgeNote(t, now)).toEqual({ text: "Nudged 2m ago", warn: false });
    expect(nudgeNote({ ...t, nudge_unanswered: true }, now)?.warn).toBe(true);
    expect(nudgeNote({ nudge: null }, now)).toBeNull();
    expect(nudgeReadyAt(t, now)).toBe(t.nudge_ready_at);
    expect(nudgeReadyAt({ nudge_ready_at: null }, now)).toBeNull();
    expect(nudgeReadyAt({ nudge_ready_at: null }, now, "2026-11-26T22:59:00.000Z")).toBe("2026-11-26T23:09:00.000Z");
  });
});
