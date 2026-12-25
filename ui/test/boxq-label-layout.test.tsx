// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WorkBox } from "../src/WorkBox";
import type { BoxqJob, BoxqQueue } from "../src/boxq";
import type { BotStatus } from "../src/data/types";
import type { BlockedItem, HandedItem, LiveRunInfo } from "../src/liveWork";

// Eric, Dec 25 2026: the boxq head ("boxq 4/4 weight · cpu 38%", longer since the two-pool head) was drawn in the 104px nowrap head column, so
// it painted over the cpu text and the first running car ("claude-tool docblock-checker-ab-fix"). The head now keeps "boxq N" in the column and
// puts the stats on their own wrapping line under it; the cars stay in .wb-items. jsdom does no layout, so this checks structure, classes and CSS.

afterEach(cleanup);

const NOW = Date.parse("2026-12-25T18:50:00Z");
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
const job = (id: number, label: string, o: Partial<BoxqJob> = {}): BoxqJob =>
  ({ id, status: "queued", bot: "none", label, cmd: "node x", priority: 50, weight: 2, pool: "claude", since: ago(id), position: id, wait_reason: null, ...o });
const Q: BoxqQueue = {
  weight_used: 4, weight_max: 4, claude_used: 4, claude_slots: 4, cpu_some_avg10: 38.2, mem_available_mib: 4096,
  jobs: [
    job(100, "claude-tool docblock-checker-ab-fix", { status: "running", priority: 60, position: null }),
    job(101, "claude-launch ROWS-7147", { status: "running", position: null }),
    job(1, "claude-tool gb322"), job(2, "planner-video rows-6223-plan", { weight: 4, pool: "heavy" }), job(3, "claude-launch ROWS-7420"),
    job(4, "claude-launch ROWS-4411"), job(5, "claude-launch ROWS-7347"), job(6, "qa1963-holiday", { bot: "QA" }),
  ],
};
const run = (pr: number | null, ticket: string | null): LiveRunInfo => ({ launch_id: "r" + (pr ?? ticket), bot: "Engineer", pr, ticket, title: null, link: null, branch: null, since: ago(63) });
const handed: HandedItem = { label: "#2521", repo: "app", pr: 2521, title: "x", link: "https://github.com/acme/app/pull/2521", woken_at: ago(1), stalled: false, waiting_on: { text: "base conflict", source: "approvals", since: ago(30) } };
const blocked: BlockedItem = { key: "blocked:run:b", bot: "Engineer", pr: 2036, ticket: null, branch: "b", worktree: "/w/2036", reason: "uncommitted_changes", detail: "5 uncommitted", since: ago(90), uncommitted: 5 };
const bot: BotStatus = { bot: "Engineer", state: "working", current: null, last_wake: null, last_write: null, live: [run(null, "ROWS-7147")], handed: [handed], blocked: [blocked] } as BotStatus;

const css = readFileSync(join(__dirname, "../src/styles.css"), "utf8");
const rule = (sel: string): string => {
  const m = css.match(new RegExp("(^|\\n)" + sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}"));
  if (!m) throw new Error("no CSS rule " + sel);
  return m[2];
};

test("boxq head: label, count and stats are their own elements, apart from the cars", () => {
  const { container } = render(<WorkBox bots={[bot]} queue={null} boxq={Q} now={NOW} />);
  const row = container.querySelector('[data-stage="boxq"]')!;
  const head = row.querySelector(":scope > .wb-head")!;
  const items = row.querySelector(":scope > .wb-items")!;
  expect(head.classList.contains("wb-head-stats")).toBe(true);
  expect(head.contains(items)).toBe(false);
  // name + count on the first line, the stats in their own block, one span per stat
  expect(head.firstChild!.nextSibling!.textContent).toBe("boxq");
  expect(head.querySelector(".wb-n")!.textContent).toBe("8");
  const stats = head.querySelector(".wb-stats")!;
  expect([...stats.querySelectorAll(".wb-stat")].map((s) => s.textContent)).toEqual(["claude 4/4", "weight 4/4", "cpu 38%"]);
  expect(stats.textContent).toBe("claude 4/4 · weight 4/4 · cpu 38%");
  // no car text in the head, no head text among the cars
  expect(head.textContent).not.toContain("docblock-checker");
  expect(items.textContent).not.toMatch(/cpu|weight 4\/4|claude 4\/4/);
  const first = items.querySelector(".wb-car")!;
  expect(first.querySelector(".wb-car-name")!.textContent).toBe("claude-tool docblock-checker-ab-fix");
  expect(first.getAttribute("data-tone")).toBe("running");
  expect(items.querySelectorAll(".wb-car")).toHaveLength(8);
});

test("CSS: the boxq head wraps inside its column; the stats take a full line; the cars still wrap", () => {
  const head = rule(".wb-head");
  expect(head).toMatch(/width:\s*104px/);
  expect(head).toMatch(/white-space:\s*nowrap/);
  // the stats head overrides the nowrap lock and wraps within the 104px column instead of painting past it
  const stats = rule(".wb-head-stats");
  expect(stats).toMatch(/flex-wrap:\s*wrap/);
  expect(stats).toMatch(/white-space:\s*normal/);
  expect(stats).not.toMatch(/width:/);
  const block = rule(".wb-stats");
  expect(block).toMatch(/flex-basis:\s*100%/);
  expect(block).toMatch(/overflow-wrap:\s*anywhere/);
  expect(rule(".wb-stat")).toMatch(/white-space:\s*nowrap/);
  // the cars keep their own wrapping column, so a wrapped line lines up with the first car, not under the head
  expect(rule(".wb-items")).toMatch(/flex-wrap:\s*wrap/);
  expect(rule(".wb-row")).toMatch(/display:\s*flex/);
});

test("the other rows' heads are unchanged: plain .wb-head, label and count, no stats", () => {
  const { container } = render(<WorkBox bots={[bot]} queue={null} boxq={Q} now={NOW} />);
  const heads = [...container.querySelectorAll(".wb-row")].map((r) => [r.getAttribute("data-stage"), r.querySelector(".wb-head")!.className, r.querySelector(".wb-head")!.textContent]);
  expect(heads).toEqual([
    ["fixing", "wb-head", "Fixing 1"],
    ["boxq", "wb-head wb-head-stats", "boxq 8claude 4/4 · weight 4/4 · cpu 38%"],
    ["blocked", "wb-head", "Blocked 1"],
    ["handed", "wb-head", "Handed off 1"],
  ]);
});
