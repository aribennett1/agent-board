// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TaskTable } from "../src/TaskTable";
import { workStages } from "../src/workStages";
import type { HandedItem, LiveRunInfo } from "../src/liveWork";
import type { PhpCheckHistory, PhpCheckJob } from "../src/phpCheck";
import type { BotStatus } from "../src/data/types";

// The one Engineer box at the top of In flight (Eric t1281u-t1285u): Fixing, php-check and Handed off; each PR once, in its highest stage.

afterEach(cleanup);

const NOW = Date.parse("2026-12-13T03:50:00.000Z"); // 10:50 PM ET, Dec 12
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
const run = (pr: number | null, min: number, o: Partial<LiveRunInfo> = {}): LiveRunInfo => ({ launch_id: "r" + (pr ?? o.ticket), bot: "Engineer", pr, ticket: null, title: null, link: pr ? "https://github.com/acme/app/pull/" + pr : null, branch: pr ? "b-" + pr : null, since: ago(min), ...o });
const item = (pr: number, min: number, stalled = false): HandedItem => ({ label: "#" + pr, repo: "app", pr, title: "Change " + pr, link: "https://github.com/acme/app/pull/" + pr, woken_at: ago(1), stalled, waiting_on: { text: "needs 1 human approval", source: "approvals", since: ago(min) } });
let id = 0;
const job = (o: Partial<PhpCheckJob> & Pick<PhpCheckJob, "status">): PhpCheckJob => ({ id: ++id, key: o.pr ? "#" + o.pr : o.ticket ?? "b", pr: null, ticket: null, branch: "x-" + id, bot: "hook", since: null, created_at: null, started_at: null, step: null, position: null, ...o });
const bot = (o: Partial<BotStatus>): BotStatus => ({ bot: "Engineer", state: "working", current: null, last_wake: null, last_write: null, ...o });

describe("workStages", () => {
  it("folds a fixing PR's php-check job into its item, and lists php-check only for the rest", () => {
    const b = bot({ live: [run(null, 89, { ticket: "ROWS-6810", launch_id: "t" }), run(2441, 9), run(2095, 31)], handed: [item(2328, 19), item(2035, 10), item(2025, 40, true)] });
    const jobs = [
      job({ status: "running", ticket: "ROWS-6810", key: "ROWS-6810", since: ago(1), step: "phpstan" }),
      job({ status: "queued", pr: 2441, position: 1, since: ago(4) }),
      job({ status: "queued", pr: 2025, position: 2, since: ago(6) }),
      job({ status: "queued", pr: 2095, position: 3, since: ago(2) }),
    ];
    const s = workStages([b], jobs, NOW);
    const words = (i: { name: string; badge: string | null; detail: string }) => [i.name, i.badge, i.detail].filter(Boolean).join(" · ");
    expect(s.map((x) => [x.stage, x.items.map(words)])).toEqual([
      ["fixing", ["ROWS-6810 · running · no PR, 1h 29m · php-check phpstan (1m)", "#2441 · #1 · 9m · waiting 4m", "#2095 · #3 · 31m · waiting 2m"]],
      ["php_check", ["#2025 · #2 · waiting 6m"]],
      ["handed", ["#2328 · needs 1 human approval, waiting 19m", "#2035 · needs 1 human approval, waiting 10m"]],
    ]);
  });
  it("leaves out php-check when every job is inside Fixing, and empty stages altogether", () => {
    const s = workStages([bot({ live: [run(2441, 9)] })], [job({ status: "running", pr: 2441, since: ago(2) })], NOW);
    expect(s.map((x) => x.stage)).toEqual(["fixing"]);
    expect(s[0].items[0]).toMatchObject({ name: "#2441", badge: "running", detail: "9m · php-check running (2m)", tone: "running" });
    expect(workStages([bot({})], [], NOW)).toEqual([]);
  });
});

describe("Engineer box", () => {
  it("one full-width box, a row per stage, handed PRs ticking even with no live run", () => {
    const b = bot({ handed: [item(2328, 19), item(2035, 10)] });
    const { container, rerender } = render(<TaskTable rows={[]} bots={[b]} now={NOW} />);
    expect(container.querySelectorAll(".work-box").length).toBe(1);
    const row = container.querySelector('[data-stage="handed"]')!;
    expect(row.querySelector(".wb-head")!.textContent).toBe("Handed off 2");
    expect(row.querySelector(".wb-items")!.textContent).toBe("#2328" + "needs 1 human approval, waiting 19m" + "#2035" + "needs 1 human approval, waiting 10m");
    expect(row.querySelector("a")!.getAttribute("href")).toBe("https://github.com/acme/app/pull/2328");
    expect(container.querySelector('[data-stage="fixing"]')).toBeNull();
    rerender(<TaskTable rows={[]} bots={[b]} now={NOW + 5 * 60_000} />);
    expect(container.querySelector('[data-stage="handed"] .wb-items')!.textContent).toBe("#2328" + "needs 1 human approval, waiting 24m" + "#2035" + "needs 1 human approval, waiting 15m");
  });
  it("a stalled pickup stands out: the item red, the stage dot amber", () => {
    const { container } = render(<TaskTable rows={[]} bots={[bot({ handed: [item(2328, 45, true), item(2035, 10)] })]} now={NOW} />);
    const row = container.querySelector('[data-stage="handed"]')!;
    expect(row.className).toContain("wb-stalled");
    const st = row.querySelectorAll("[data-stalled]");
    expect(st.length).toBe(1);
    expect(st[0].textContent).toBe("#2328" + "needs 1 human approval, waiting 45m");
    expect(st[0].getAttribute("title")).toContain("not picked up after 30m");
  });
  it("a handed PR says what it waits on; the clock is the wait on that reason, not the newest wake, and absent when unknown", () => {
    const woken = { ...item(2328, 1), waiting_on: { text: "an unanswered review comment", source: "comments", since: ago(284) } };
    const unknown = { ...item(2035, 1), waiting_on: { text: "fix built, waiting to push (2 commits)", source: "unpushed", since: null } };
    const { container } = render(<TaskTable rows={[]} bots={[bot({ handed: [woken, unknown] })]} now={NOW} />);
    const cars = container.querySelectorAll('[data-stage="handed"] .wb-car');
    expect(cars[0].textContent).toBe("#2328" + "an unanswered review comment, waiting 4h 44m");
    expect(cars[0].getAttribute("title")).toContain("waiting on an unanswered review comment since");
    expect(cars[1].textContent).toBe("#2035" + "fix built, waiting to push (2 commits)");
  });
  it("nothing when no bot is fixing, nothing is handed and the queue is empty", () => {
    const { container } = render(<TaskTable rows={[]} bots={[bot({ handed: [] })]} phpCheck={{ jobs: [] }} now={NOW} />);
    expect(container.querySelector(".work-box")).toBeNull();
  });
});

// The train (Eric t1286u: "make it like a train or chain - clear what the order is. Use colors") and why a branch is slow (t1287u).
describe("train order and colours", () => {
  const b = () => bot({ live: [run(2200, 50), run(2095, 31, { branch: "b-2095" }), run(null, 89, { ticket: "ROWS-6810", launch_id: "t" }), run(2441, 9), run(2104, 5), run(2300, 120)], handed: [item(2328, 19), item(2035, 45, true), item(2036, 10), item(2037, 50, true)] });
  const jobs = [
    job({ status: "running", ticket: "ROWS-6810", key: "ROWS-6810", since: ago(1), step: "tests 1/8 files, 69 passed" }),
    job({ status: "queued", pr: 2441, position: 1, since: ago(4) }),
    job({ status: "queued", pr: 2095, position: 2, since: ago(3) }),
    job({ status: "queued", pr: 2104, position: 3, since: ago(2) }),
  ];
  it("puts the running php-check car first, then #1, #2, #3, then runs not in php-check, longest running first", () => {
    const fixing = workStages([b()], jobs, NOW).find((s) => s.stage === "fixing")!;
    expect(fixing.items.map((i) => [i.name, i.badge, i.tone])).toEqual([
      ["ROWS-6810", "running", "running"], ["#2441", "#1", "queued"], ["#2095", "#2", "queued"], ["#2104", "#3", "queued"], ["#2300", null, "coding"], ["#2200", null, "coding"],
    ]);
    expect(fixing.train).toBe(true);
  });
  it("lists the queue in order in php-check too, and puts stalled Handed off pickups first", () => {
    const stages = workStages([bot({ handed: [item(2328, 19), item(2035, 45, true), item(2036, 10), item(2037, 50, true)] })], [job({ status: "queued", pr: 9, position: 2, since: ago(1) }), job({ status: "running", pr: 8, since: ago(1) }), job({ status: "queued", pr: 7, position: 1, since: ago(1) })].sort((x, y) => (y.position ?? 0) - (x.position ?? 0)), NOW);
    expect(stages.find((s) => s.stage === "php_check")!.items.map((i) => i.badge)).toEqual(["running", "#1", "#2"]);
    const handed = stages.find((s) => s.stage === "handed")!;
    expect(handed.items.map((i) => [i.name, i.tone])).toEqual([["#2035", "stalled"], ["#2037", "stalled"], ["#2328", "handed"], ["#2036", "handed"]]);
    expect(handed.train).toBe(false);
  });
  it("renders cars joined by arrows in train rows only, each with its colour class and badge", () => {
    const { container } = render(<TaskTable rows={[]} bots={[b()]} phpCheck={{ jobs }} now={NOW} />);
    const row = container.querySelector('[data-stage="fixing"]')!;
    const cars = [...row.querySelectorAll(".wb-car")];
    expect(cars.map((c) => c.className)).toEqual(["wb-car wb-car-running", "wb-car wb-car-queued", "wb-car wb-car-queued", "wb-car wb-car-queued", "wb-car wb-car-coding", "wb-car wb-car-coding"]);
    expect([...row.querySelectorAll(".wb-badge")].map((x) => x.textContent)).toEqual(["running", "#1", "#2", "#3"]);
    expect(row.querySelectorAll(".wb-arrow").length).toBe(5);
    expect(row.querySelector(".wb-items")!.children[1].textContent).toBe("→");
    const handed = render(<TaskTable rows={[]} bots={[bot({ handed: [item(2328, 19), item(2035, 45, true)] })]} now={NOW} />).container;
    expect(handed.querySelectorAll(".wb-arrow").length).toBe(0);
    expect(handed.querySelector('[data-stalled]')!.className).toContain("wb-car-stalled");
  });
});

describe("php-check failures on a car", () => {
  const hist = (o: Partial<PhpCheckHistory>): PhpCheckHistory => ({ branch: "b-2095", pr: 2095, ticket: null, recent_failures: 0, last_failure: null, ...o });
  const LAST = "pint: 0 files fixed | phpstan: 1 error (12 files) | tests: failed (8 files, exit 1)";
  it("shows N fails with the last failure in the tooltip, from the queued job or (no job) from the branch's history", () => {
    const b = bot({ live: [run(null, 119, { ticket: "ROWS-6810", launch_id: "t" }), run(2095, 31, { branch: "b-2095" })] });
    const jobs = [job({ status: "running", ticket: "ROWS-6810", key: "ROWS-6810", since: ago(1), recent_failures: 6, last_failure: LAST })];
    const { container } = render(<TaskTable rows={[]} bots={[b]} phpCheck={{ jobs, history: [hist({ recent_failures: 2, last_failure: "tests: failed (2 files, exit 1)" })] }} now={NOW} />);
    const cars = [...container.querySelectorAll(".wb-car")];
    expect(cars.map((c) => c.querySelector(".wb-fails")?.textContent ?? null)).toEqual(["6 fails", "2 fails"]);
    expect(cars[0].getAttribute("title")).toContain("Last php-check failure: " + LAST);
    expect(cars[1].getAttribute("title")).toContain("Last php-check failure: tests: failed (2 files, exit 1)");
  });
  it("one failure counts only once the run has gone past 30m; a clean branch shows nothing", () => {
    const b = bot({ live: [run(2095, 31, { branch: "b-2095" }), run(2104, 10, { branch: "b-2104" })] });
    const history = [hist({ recent_failures: 1, last_failure: "phpstan: 1 error" }), hist({ branch: "b-2104", pr: 2104, recent_failures: 1, last_failure: "pint: 1" }), hist({ branch: "b-9", pr: 9, recent_failures: 5 })];
    const items = workStages([b], [], NOW, history)[0].items;
    expect(items.map((i) => i.fails)).toEqual(["1 fail", null]);
    expect(items[1].title).toContain("Last php-check failure: pint: 1");
    expect(workStages([bot({ live: [run(2200, 90)] })], [], NOW, history)[0].items[0].fails).toBeNull();
  });
  it("a php-check car with no run carries its job's failures too", () => {
    const j = job({ status: "queued", pr: 2025, position: 1, since: ago(6), recent_failures: 3, last_failure: LAST });
    const items = workStages([bot({})], [j], NOW).find((s) => s.stage === "php_check")!.items;
    expect(items[0].fails).toBe("3 fails");
    expect(items[0].title).toContain(LAST);
  });
});

describe("legend (Eric t1292u: 'Add a little ? in a cicle ledged with this')", () => {
  it("a ? button in the box toggles the legend; Escape and a click outside close it", () => {
    const { container } = render(<TaskTable rows={[]} bots={[bot({ live: [run(2441, 9)] })]} now={NOW} />);
    const btn = screen.getByRole("button", { name: "Work box legend" });
    expect(btn.textContent).toBe("?");
    expect(btn.getAttribute("title")).toBe("Legend");
    expect(container.querySelector(".work-box")!.contains(btn)).toBe(true);
    expect(container.querySelector(".wb-legend-pop")).toBeNull();
    fireEvent.click(btn);
    const pop = container.querySelector(".wb-legend-pop")!;
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(pop.textContent).toContain("Left to right: running php-check → queued #1, #2, #3 → active coding runs.");
    expect([...pop.querySelectorAll("[data-tone]")].map((r) => [r.getAttribute("data-tone"), r.textContent])).toEqual([
      ["running", "Amber (pulsing dot): Running php-check"], ["queued", "Blue (#N): Queued for php-check, in order"], ["coding", "Green: Active coding run"],
      ["blocked", "Purple: Blocked: run ended with work uncommitted, or the environment is broken (work kept in its worktree)"], ["stalled", "Red: Stalled pickup (over 30m)"], ["handed", "Slate: Handed off: says what it waits on and how long it has waited on that"],
    ]);
    expect(pop.querySelectorAll(".wb-legend-row .wb-car-dot").length).toBe(6);
    expect(pop.textContent).toContain("Consecutive php-check failures. Hover any car for its last failure.");
    fireEvent.click(btn);
    expect(container.querySelector(".wb-legend-pop")).toBeNull();
    fireEvent.click(btn);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(container.querySelector(".wb-legend-pop")).toBeNull();
    fireEvent.click(btn);
    fireEvent.mouseDown(container.querySelector(".wb-legend-pop")!);
    expect(container.querySelector(".wb-legend-pop")).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(container.querySelector(".wb-legend-pop")).toBeNull();
  });
});
