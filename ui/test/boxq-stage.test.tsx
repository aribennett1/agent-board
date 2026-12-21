// @vitest-environment jsdom
import { afterEach, test, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
afterEach(cleanup);
import { boxqStage, type BoxqQueue } from "../src/boxq";
import { WorkBox } from "../src/WorkBox";
// The boxq row in the Engineer box (eric-skills ops/boxq, Eric t1465u): a train under php-check, running car first, then queued #1, #2;
// nothing at all when the queue is idle.
const now = Date.parse("2026-12-21T20:00:00Z");
const Q: BoxqQueue = {
  weight_used: 4, weight_max: 4, cpu_some_avg10: 76.4, mem_available_mib: 6144,
  jobs: [
    { id: 7, status: "running", bot: "QA", label: "agent-board npm test", cmd: "npm test", priority: 50, weight: 4, since: "2026-12-21T19:58:00Z", position: null, wait_reason: null },
    { id: 9, status: "queued", bot: "Engineer", label: "npx vitest run", cmd: "npx vitest run", priority: 90, weight: 2, since: "2026-12-21T19:59:00Z", position: 1, wait_reason: "weight: 4+2 > 4" },
  ],
};
test("boxqStage: head shows weight and cpu, cars carry badge, bot, priority/weight and time", () => {
  const s = boxqStage(Q, now)!;
  expect(s.stage).toBe("boxq");
  expect(s.label).toBe("boxq 4/4 weight · cpu 76%");
  expect(s.running).toBe(true);
  expect(s.items.map((i) => [i.name, i.badge, i.tone])).toEqual([["agent-board npm test", "running", "running"], ["npx vitest run", "#1", "queued"]]);
  expect(s.items[0].detail).toBe("QA · p50 w4 · 2m");
  expect(s.items[1].detail).toBe("Engineer · p90 w2 · waiting 1m");
  expect(s.items[1].title).toContain("Waiting: weight: 4+2 > 4");
});
test("idle queue: no stage, and the WorkBox renders nothing", () => {
  expect(boxqStage({ ...Q, jobs: [] }, now)).toBeNull();
  expect(boxqStage(null, now)).toBeNull();
  const { container } = render(<WorkBox bots={[]} queue={null} boxq={{ ...Q, jobs: [] }} now={now} />);
  expect(container.innerHTML).toBe("");
});
test("WorkBox shows the boxq row even with no php-check or bot work", () => {
  render(<WorkBox bots={[]} queue={null} boxq={Q} now={now} />);
  expect(screen.getByText(/boxq 4\/4 weight/)).toBeTruthy();
  expect(document.querySelector('[data-stage="boxq"].wb-boxq.wb-running')).toBeTruthy();
  expect(screen.getByText("npx vitest run")).toBeTruthy();
});
