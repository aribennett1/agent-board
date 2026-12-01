// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MyPrs, MyTickets, OthersPrs, PlannerTickets, noteStatusText } from "../src/LiveLists";
import type { Ticket, TicketProgress } from "../src/data/types";
import type { MessageRecord } from "../src/delivery";
import { counts, elapsed, eventBot, eventText, groupPlanner, nudgeNote, showNudge, nudgeReadyAt, plannerCount, groupMine, groupOthers, groupTickets, linesChanged, mineHasOpenItems, readyToApprove, type FeedPr, type FeedTicket } from "../src/liveLists";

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
  it("My PRs: a row without the server's status falls back to the open-items test", () => {
    const items = [pr(1), pr(2, { state: "changes requested" }), pr(3, { ci: "failing" }), pr(4, { unresolved_count: 2 }), pr(5, { state: "draft", ci: "failing" })];
    expect(groupMine(items).map((g) => [g.key, g.items.map((p) => p.number)])).toEqual([["needs", [2, 3, 4]], ["reviewers", [1, 5]]]);
    expect(mineHasOpenItems(pr(5, { state: "draft", ci: "failing" }))).toBe(false);
    expect(counts({ tickets: [], mine: items, others: [] }).mineNeeds).toBe(3);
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
    expect(row.closest("section")?.getAttribute("aria-label")).toBe("Not requested, QA drafted");
    expect(within(row).queryByText("Ready to approve")).toBeNull();
  });

  it("tickets group by Linear status in the order given", () => {
    expect(groupTickets([ticket("A-1", "In Progress"), ticket("A-2", "In Progress"), ticket("A-3", "Todo")]).map((g) => [g.title, g.items.length])).toEqual([["In Progress", 2], ["Todo", 1]]);
  });
  it("formats lines changed", () => expect(linesChanged({ additions: 927, deletions: 75 })).toBe("+927 \u221275"));
});

describe("source line", () => {
  it("GitHub lists add when the PR watch last checked; Linear and a missing stamp do not", () => {
    const { rerender } = render(<MyPrs items={[]} meta={{ ...ok, watch_synced_at: "2026-11-26T17:43:00.000Z" }} />);
    expect(screen.getByRole("status").textContent).toMatch(/refreshes every 2 minutes · PR watch checked .* ET$/);
    rerender(<MyPrs items={[]} meta={{ ...ok, watch_synced_at: null }} />);
    expect(screen.getByRole("status").textContent).not.toMatch(/PR watch/);
    rerender(<MyTickets items={[]} meta={{ ...ok, watch_synced_at: "2026-11-26T17:43:00.000Z" }} />);
    expect(screen.getByRole("status").textContent).not.toMatch(/PR watch/);
  });
});

describe("rows", () => {
  it("a PR row is one dense line: labels, comments, checks, review state and waiting on, with the description collapsed under a chevron", () => {
    render(<OthersPrs items={[pr(9, { who: "Your review requested", checks: { passed: 20, failed: 0, pending: 0, failing: [] }, pr_status: { did: "commented", rereq_at: null, waiting: ["Author to reply or push (2 open threads)", "Merge conflicts"] }, unresolved_count: 2, unresolved: [{ author: "ann", path: "a.php", body: "Rename this", url: "https://github.com/x" }] })]} meta={ok} />);
    const row = document.querySelector<HTMLElement>('[data-pr="rows-backend/9"]')!;
    expect(within(row).getByText("PR 9").getAttribute("href")).toContain("/pull/9");
    expect(within(row).getByText("Ready For Review!")).toBeTruthy();
    expect(row.querySelector('[data-col="comments"]')?.textContent).toBe("7");
    expect(row.querySelector(".ghpr-ci")?.textContent).toBe("\u2713 20/20");
    expect(within(row).getByText("Commented")).toBeTruthy();
    const wait = row.querySelector<HTMLElement>('[data-col="waiting"] .ghpr-pill')!;
    expect(wait.textContent).toBe("Author to reply or push (2 open threads)");
    expect(wait.getAttribute("title")).toBe("Author to reply or push (2 open threads) \u00b7 Merge conflicts");
    expect(row.querySelector('[data-col="updated"]')?.textContent).toMatch(/ago|now/);
    expect(within(row).getByText(/sam opened/)).toBeTruthy();
    expect(within(row).getByText("rows-backend #9")).toBeTruthy();
    expect(row.querySelector(".live-body")).toBeNull();
    expect(screen.queryByText("thing")).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Expand" }));
    expect(row.querySelector(".live-body")).not.toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Collapse" }));
    expect(row.querySelector(".live-body")).toBeNull();
  });

  it("My PRs lists failing checks and the comments left for him", () => {
    render(<MyPrs items={[pr(3, { ci: "failing", checks: { passed: 13, failed: 1, pending: 0, failing: ["test"] }, unresolved_count: 1, unresolved: [{ author: "bo", path: "b.php", body: "Fix the null case", url: "" }] })]} meta={ok} />);
    expect(screen.getByRole("region", { name: "Needs someone" })).toBeTruthy();
    const row = document.querySelector<HTMLElement>('[data-pr="rows-backend/3"]')!;
    expect(row.querySelector(".ci-chip")).toBeNull();
    expect(row.querySelector(".ghpr-ci")?.textContent).toBe("\u2715 13/14");
    fireEvent.click(within(row).getByRole("button", { name: "Expand" }));
    expect(within(row).getByText(/Failing checks: test/)).toBeTruthy();
    expect(within(row).getByText("Comments left for you to address (1)")).toBeTruthy();
    expect(within(row).getByText("Fix the null case")).toBeTruthy();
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
    expect(plannerCount(items)).toEqual({ you: 1, needs: 3 });
  });

  it("badge counts waiting on you, stalled and not sent to Planner, each ticket once", () => {
    const unsent = (id: string) => row(id, { received: false, stage: "Not started", blockers: ["Not sent to Planner"] });
    expect(plannerCount([unsent("ROWS-7"), unsent("ROWS-8")])).toEqual({ you: 0, needs: 2 });
    expect(plannerCount([row("ROWS-9", { blockers: ["Waiting on product"] }), row("ROWS-10", { stage: "Outside Planner", received: false })])).toEqual({ you: 0, needs: 0 });
    expect(plannerCount([row("ROWS-11", { stalled: true, blockers: ["Waiting on you", "Stalled"] }), unsent("ROWS-12")])).toEqual({ you: 1, needs: 2 });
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

describe("Nudge control", () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const row = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, name: `Name ${id}`, status: "Planning", stage: "Planning", received: true, blockers: [], open_cards: [], last_bot_touch: null, stalled: false, link: `https://linear.example.test/${id}`, ...extra });
  const within_ = (id: string) => within(document.querySelector<HTMLElement>(`[data-ticket="${id}"]`)!);
  const picker = (id: string) => within_(id).getByRole("combobox", { name: "Nudge a different bot" }) as HTMLSelectElement;
  afterEach(() => vi.unstubAllGlobals());

  it("is one Nudge button with the shared bot picker, defaulting to the row's bot; Send to Planner for a ticket Planner never got", () => {
    render(<PlannerTickets items={[
      row("ROWS-1", { stalled: true, blockers: ["Stalled"], nudge: { bot: "Engineer", kind: "nudge", emphasized: true } }),
      row("ROWS-2", { received: false, stage: "Not started", blockers: ["Not sent to Planner"], nudge: { bot: "Planner", kind: "start", emphasized: false } }),
      row("ROWS-3", { stage: "QA plan review", blockers: ["Waiting on QA"], nudge: { bot: "QA", kind: "nudge", emphasized: false } }),
      row("ROWS-4", { blockers: ["Waiting on you"], nudge: null }),
    ]} linear />);
    expect(picker("ROWS-1").value).toBe("Engineer");
    expect(within_("ROWS-1").getByRole("button", { name: "Nudge" }).className).toBe("btn");
    expect(within_("ROWS-2").getByRole("button", { name: "Send to Planner" }).className).toBe("btn ghost");
    expect(picker("ROWS-3").value).toBe("QA");
    expect(within_("ROWS-3").getByRole("button", { name: "Nudge" }).className).toBe("btn ghost");
    // Waiting only on you / product / Linear info: no control; stalled keeps it.
    expect(within_("ROWS-4").queryByRole("button", { name: "Nudge" })).toBeNull();
    expect(within_("ROWS-4").queryByRole("combobox")).toBeNull();
    expect(showNudge({ received: true, blockers: ["Waiting on product"], stalled: false, nudge: null })).toBe(false);
    expect(showNudge({ received: true, blockers: ["Waiting on Linear info"], stalled: false, nudge: null })).toBe(false);
    expect(showNudge({ received: true, blockers: ["Waiting on you", "Stalled"], stalled: true, nudge: null })).toBe(true);
    expect([...picker("ROWS-1").options].map((o) => o.value)).toEqual(["Planner", "QA", "Engineer", "dr eggbot"]);
  });

  it("sends the picked bot; the lock and the note follow the picked bot, not the row's", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, nudged_at: new Date().toISOString() }) });
    vi.stubGlobal("fetch", f);
    const n = { bot: "QA", kind: "nudge" as const, emphasized: false };
    render(<PlannerTickets items={[row("ROWS-1", { nudge: n, nudged: { QA: ago(2) }, nudged_at: ago(2) })]} linear />);
    const b = within_("ROWS-1").getByRole("button", { name: "Nudge" }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.title).toMatch(/^You can nudge again at \d{1,2}:\d{2} [AP]M ET$/);
    expect(within_("ROWS-1").getByText(/^Last nudged QA \w{3} \d{1,2}:\d{2} [AP]M ET · 2m ago$/).className).toBe("nudge-note");
    fireEvent.change(picker("ROWS-1"), { target: { value: "Engineer" } });
    expect(b.disabled).toBe(false);
    expect(within_("ROWS-1").queryByText(/Nudged/)).toBeNull();
    fireEvent.click(b);
    expect(await within_("ROWS-1").findByRole("button", { name: "Nudged just now" })).toBeTruthy();
    expect(f.mock.calls[0][0]).toBe("/__ab/tickets/nudge");
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ ticket: "ROWS-1", bot: "Engineer" });
  });

  it("shows the warn note for an ignored nudge, and the server's error text when it refuses", async () => {
    let finish!: (r: unknown) => void;
    const f = vi.fn().mockImplementationOnce(() => new Promise((res) => (finish = res)));
    vi.stubGlobal("fetch", f);
    const n = { bot: "QA", kind: "nudge" as const, emphasized: true };
    render(<PlannerTickets items={[row("ROWS-1", { nudge: n }), row("ROWS-2", { nudge: n, nudged: { QA: ago(40) }, nudged_at: ago(40), nudge_unanswered: true })]} linear />);
    expect(within_("ROWS-2").getByText(/^Last nudged QA \w{3} \d{1,2}:\d{2} [AP]M ET, no reply from QA$/).className).toContain("warn");
    fireEvent.click(within_("ROWS-1").getByRole("button", { name: "Nudge" }));
    expect(within_("ROWS-1").getByRole("button", { name: "Nudging…" })).toBeTruthy();
    finish({ ok: false, status: 429, json: async () => ({ error: "You can nudge QA again at 6:10 PM ET" }) });
    expect((await within_("ROWS-1").findByRole("alert")).textContent).toBe("You can nudge QA again at 6:10 PM ET");
  });

  it("pure helpers: label, the note and the unlock time per bot, elapsed text", () => {
    const now = new Date("2026-11-26T23:00:00.000Z");
    const t = { nudge: { bot: "Engineer", kind: "nudge" as const, emphasized: false }, nudged: { Engineer: "2026-11-26T22:58:00.000Z", QA: "2026-11-26T22:00:00.000Z" } };
    expect(nudgeNote(t, "Engineer", now)).toEqual({ text: "Last nudged Engineer Thu 5:58 PM ET · 2m ago", warn: false });
    expect(nudgeNote({ ...t, nudge_unanswered: true }, "Engineer", now)?.warn).toBe(true);
    expect(nudgeNote({ ...t, nudge_unanswered: true }, "QA", now)).toEqual({ text: "Last nudged QA Thu 5:00 PM ET · 1h ago", warn: false });
    expect(nudgeNote(t, "Planner", now)).toBeNull();
    expect(nudgeReadyAt(t, "Engineer", now)).toBe("2026-11-26T23:08:00.000Z");
    expect(nudgeReadyAt(t, "QA", now)).toBeNull();
    expect(nudgeReadyAt(t, "Planner", now, "2026-11-26T22:59:00.000Z")).toBe("2026-11-26T23:09:00.000Z");
    expect([elapsed(0), elapsed(35 * 60_000), elapsed(72 * 60_000), elapsed(120 * 60_000), elapsed(26 * 3_600_000)]).toEqual(["just now", "35m", "1h 12m", "2h", "1d 2h"]);
  });
});

describe("Progress timeline", () => {
  const T = (m: number) => new Date(Date.parse("2026-11-26T21:00:00.000Z") + m * 60_000).toISOString(); // 4:00 PM ET
  const step = (key: string, label: string, state: "done" | "current" | "pending" | "unknown", at: string | null = null, marks: { label: string; at: string }[] = []) => ({ key, label, state, at, elapsed_ms: null, marks });
  const progress: TicketProgress = { current: "qa", steps: [
    step("received", "Planner received", "done", T(34), [{ label: "Planner active", at: T(34) }]), step("drafted", "Plan drafted", "unknown"), step("decisions", "Eric's decisions", "done", T(60)),
    step("qa", "QA plan review", "current", new Date(Date.now() - 72 * 60_000).toISOString(), [{ label: "Sent to QA", at: T(60) }, { label: "QA received", at: T(66) }]),
    step("engineer", "Engineer building", "pending"), step("pr", "PR open", "pending"), step("checks", "Checks", "pending"), step("merged", "Merged", "pending"),
  ] };
  const base: Ticket = { id: "ROWS-1", title: "t", name: "Name", status: "QA plan review", stage: "QA plan review", received: true, blockers: [], open_cards: [], last_bot_touch: null, stalled: false, link: "https://linear.example.test/ROWS-1", progress };
  afterEach(() => vi.unstubAllGlobals());

  it("expands to the step strip: done with its ET time, current with elapsed time, unknown as not recorded, the rest not reached", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ events: [
      { id: 1, ticket: "ROWS-1", bot: "Planner", kind: "plan.written", at: T(34), detail: {} },
      { id: 2, ticket: "ROWS-1", bot: "Eric", kind: "eric.answered", at: T(60), detail: { card: "planner-rows-1-q", text: "Yes, send to QA" } },
      { id: 3, ticket: "ROWS-1", bot: "QA", kind: "wake.acked", at: T(66), detail: {} },
    ] }) });
    vi.stubGlobal("fetch", f);
    render(<PlannerTickets items={[base]} linear />);
    expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
    expect(screen.getByText("QA plan review · 1h 12m")).toBeTruthy(); // the collapsed row already says where it is
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const li = (k: string) => document.querySelector<HTMLElement>(`[data-step="${k}"]`)!;
    expect(li("received").dataset.state).toBe("done");
    expect(within(li("received")).getByText("Nov 26, 4:34 PM ET")).toBeTruthy();
    expect(li("drafted").dataset.state).toBe("unknown");
    expect(within(li("drafted")).getByText("not recorded")).toBeTruthy();
    expect(li("qa").dataset.state).toBe("current");
    expect(within(li("qa")).getByText("QA plan review · 1h 12m")).toBeTruthy();
    expect(within(li("qa")).getByText("Sent to QA Nov 26, 5:00 PM ET")).toBeTruthy();
    expect(within(li("qa")).getByText("QA received Nov 26, 5:06 PM ET")).toBeTruthy();
    expect(within(li("merged")).getByText("not reached")).toBeTruthy();
    expect(f.mock.calls[0][0]).toBe("/__ab/tickets/ROWS-1/events");
    const events = (await screen.findAllByText(/Eric answered: Yes, send to QA/))[0].closest("ul")!;
    expect([...events.querySelectorAll(".event-bot")].map((x) => x.textContent)).toEqual(["QA", "Eric", "Planner"]); // newest first
    expect(within(events as HTMLElement).getByText("QA checked in")).toBeTruthy();
  });

  it("eventText says each kind in plain words", () => {
    const e = (kind: string, bot: string | null, detail = {}) => eventText({ id: 1, ticket: "ROWS-1", bot, kind, at: T(0), detail });
    expect(e("wake.sent", "QA", { ok: false })).toBe("Woke QA, webhook refused");
    expect(e("answer.delivered", "Planner", { http: 200 })).toBe("Delivered to Planner (HTTP 200)");
    expect(e("checks.failed", null, { failing: ["lint", "test"] })).toBe("Checks failed: lint, test");
    expect(e("nudge.requested", "Engineer")).toBe("Eric nudged Engineer");
  });
});

describe("timeline bot names", () => {
  it("falls back to Board for an unknown bot, and GitHub only for pr.* and checks.*", () => {
    const ev = (kind: string, bot: string | null) => ({ id: 1, ticket: "ROWS-1", bot, kind, at: "2026-11-26T21:00:00.000Z", detail: {} });
    expect(eventBot(ev("bot.reply", null))).toBe("Board");
    expect(eventBot(ev("pr.opened", null))).toBe("GitHub");
    expect(eventBot(ev("checks.failed", null))).toBe("GitHub");
    expect(eventBot(ev("bot.reply", "QA"))).toBe("QA");
    expect(eventText(ev("bot.reply", null))).toBe("Board replied");
    expect(eventText(ev("answer.delivered", null))).toBe("Delivered to Board");
  });
});

describe("ticket and PR links", () => {
  it("the Planner row shows plan, the PR number as a link, its state and CI, and whether it merged; no PR means no line", () => {
    const t = { ...ticket("ROWS-7", "x"), name: "Seven", stage: "PR open", received: true, blockers: [], pr: { number: 2124, link: "https://github.com/acme/widgets/pull/2124", repo: "widgets", state: "ready", ci: "passing" } } as unknown as Ticket;
    render(<PlannerTickets items={[t, { ...t, id: "ROWS-8", pr: undefined } as Ticket]} linear />);
    const line = document.querySelector<HTMLElement>('[data-ticket="ROWS-7"] .ticket-pr-line')!;
    expect(line.textContent).toBe("Plan \u2192 #2124 open, CI passing \u2192 not merged");
    expect(within(line).getByText("#2124").getAttribute("href")).toBe("https://github.com/acme/widgets/pull/2124");
    expect(document.querySelector('[data-ticket="ROWS-8"] .ticket-pr-line')).toBeNull();
  });
  it("the My PRs row shows its ticket id linked to Linear and the Planner stage, leaving out the redundant PR open", () => {
    render(<MyPrs items={[pr(5, { ticket: { id: "ROWS-7", link: "https://linear.app/rows/issue/ROWS-7", stage: "Waiting on product" } }), pr(6), pr(7, { ticket: { id: "ROWS-9", link: "https://linear.app/rows/issue/ROWS-9", stage: "PR open" } })]} meta={ok} />);
    const ref = document.querySelectorAll<HTMLElement>(".ticket-ref");
    expect(ref).toHaveLength(2);
    const seven = [...ref].find((r) => r.textContent!.includes("ROWS-7"))!;
    const nine = [...ref].find((r) => r.textContent!.includes("ROWS-9"))!;
    expect(within(seven).getByText("ROWS-7").getAttribute("href")).toBe("https://linear.app/rows/issue/ROWS-7");
    expect(seven.textContent).toContain("Waiting on product");
    expect(nine.textContent).toBe("ROWS-9");
  });
});

describe("Planner note box", () => {
  const row = (id: string, extra: Partial<Ticket> = {}): Ticket => ({ id, title: id, name: `Name ${id}`, status: "Planning", stage: "Planning", received: true, blockers: [], open_cards: [], last_bot_touch: null, stalled: false, link: `https://linear.example.test/${id}`, ...extra });
  const rec = (status: MessageRecord["status"], extra: Partial<MessageRecord> = {}): MessageRecord => ({ status, attempts: 1, last_http: null, last_at: "2026-11-30T22:44:00.000Z", payload: { event: "item.message", message_id: "m1", item_id: "ROWS-9001", item_section: "tickets", item_title: "x", text: "t", sent_at: "2026-11-30T22:44:00.000Z", to_bot: "Planner" }, ...extra });

  it("every row has a note box; Send is disabled when blank and sends the ticket and exact text", () => {
    const onSend = vi.fn();
    render(<PlannerTickets items={[row("ROWS-9001", { blockers: ["Waiting on product"], stage: "Waiting on product" }), row("ROWS-9002")]} linear note={{ onSend }} />);
    expect(screen.getAllByPlaceholderText("Tell Planner about this ticket")).toHaveLength(2);
    const li = within(document.querySelector<HTMLElement>('[data-ticket="ROWS-9001"]')!);
    const send = li.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    const box = li.getByLabelText("Note to Planner about ROWS-9001") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "  mark blocked\nwaiting on product " } });
    fireEvent.click(li.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ item_id: "ROWS-9001", item_section: "tickets", item_title: "ROWS-9001 Name ROWS-9001", item_link: "https://linear.example.test/ROWS-9001", item_status: "Waiting on product" }, "  mark blocked\nwaiting on product ");
    expect(box.value).toBe("");
  });

  it("renders without props, Send disabled", () => {
    render(<PlannerTickets items={[row("ROWS-9001")]} linear />);
    const box = screen.getByLabelText("Note to Planner about ROWS-9001");
    fireEvent.change(box, { target: { value: "hi" } });
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows Sent to Planner with an ET time after a delivered send, and the server's noted_at after reload", () => {
    const latest = new Map([["tickets|ROWS-9001", rec("delivered")]]);
    render(<PlannerTickets items={[row("ROWS-9001"), row("ROWS-9002", { noted_at: "2026-12-01T22:44:00.000Z" })]} linear note={{ latest }} />);
    expect(screen.getByText("Sent to Planner · Mon 5:44 PM ET")).toBeTruthy();
    expect(screen.getByText("Sent to Planner · Tue 5:44 PM ET")).toBeTruthy();
  });

  it("status text: queued, sending, failed, delivered", () => {
    expect(noteStatusText(rec("pending", { attempts: 0 }), true, true, { state: "queued" })).toBe("Queued");
    expect(noteStatusText(rec("pending", { attempts: 0 }), true, false, undefined)).toBe("Sending...");
    expect(noteStatusText(rec("failed"), true, false, undefined)).toBe("Not delivered, will retry");
    expect(noteStatusText(undefined, true, false, undefined, null)).toBe("");
  });

  it("the timeline reads a card-less item.message as a note", () => {
    const e = { id: 1, ticket: "ROWS-9001", bot: "Eric", kind: "eric.answered", at: "2026-12-01T22:44:00.000Z", detail: { event: "item.message", text: "nudge product" } };
    expect(eventText(e)).toBe("Eric sent Planner a note: nudge product");
    expect(eventText({ ...e, detail: { event: "answer", text: "yes" } })).toBe("Eric answered: yes");
  });
});
