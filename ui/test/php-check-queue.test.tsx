// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { TaskTable } from "../src/TaskTable";
import { PhpCheckChip, PhpCheckStrip } from "../src/PhpCheckChip";
import { phpCheckChipLabel, phpCheckStripText, type LiveWork } from "../src/liveWork";
import type { PhpCheckChip as Chip, PhpCheckJob, PhpCheckQueue } from "../src/phpCheck";
import type { FeedPr } from "../src/liveLists";
import type { TaskRow } from "../src/data/types";

afterEach(cleanup);

const NOW = Date.parse("2026-12-13T03:50:00.000Z"); // 10:50 PM ET, Dec 12
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const job = (o: Partial<PhpCheckJob> & Pick<PhpCheckJob, "key" | "status">): PhpCheckJob => ({ id: 1, pr: null, ticket: null, branch: "b", bot: "hook", since: null, position: null, ...o });
const QUEUE: PhpCheckQueue = { jobs: [
  job({ id: 1, key: "#2315", status: "running", since: ago(3) }),
  job({ id: 2, key: "#2025", status: "queued", since: ago(20), position: 1 }),
  job({ id: 3, key: "ROWS-6810", status: "queued", since: ago(10), position: 2 }),
] };
const chip = (j: PhpCheckJob): Chip => ({ status: j.status, label: phpCheckChipLabel(j, NOW), position: j.position, since: j.since });
const live: LiveWork = { kind: "fixing", bot: "Engineer", label: "Engineer: fixing since 9:40 PM" };

describe("php-check strip", () => {
  it("shows what runs and what waits, in one line", () => {
    render(<PhpCheckStrip queue={QUEUE} now={NOW} />);
    const el = screen.getByRole("status", { name: "php-check queue" });
    expect(el.textContent).toBe("php-check: #2315 running (3m) · queued: #2025, ROWS-6810");
    expect(el.getAttribute("data-php-check-strip")).toBe("running");
    expect(el.className).toContain("pc-running");
  });
  it("is quieter while nothing runs and only jobs wait", () => {
    render(<PhpCheckStrip queue={{ jobs: QUEUE.jobs.slice(1) }} now={NOW} />);
    const el = screen.getByRole("status", { name: "php-check queue" });
    expect(el.textContent).toBe("php-check: queued: #2025, ROWS-6810");
    expect(el.className).toContain("pc-queued");
  });
  it("is not there with no jobs or no queue", () => {
    expect(render(<PhpCheckStrip queue={{ jobs: [] }} now={NOW} />).container.innerHTML).toBe("");
    expect(render(<PhpCheckStrip now={NOW} />).container.innerHTML).toBe("");
    expect(phpCheckStripText([], NOW)).toBe("");
  });
  it("keeps counting with the page's clock", () => {
    render(<PhpCheckStrip queue={QUEUE} now={NOW + 4 * 60_000} />);
    expect(screen.getByRole("status", { name: "php-check queue" }).textContent).toContain("#2315 running (7m)");
  });
});

describe("php-check chip", () => {
  it("renders the server's words with its status", () => {
    const run = render(<PhpCheckChip c={chip(QUEUE.jobs[0])} />);
    expect(run.container.querySelector('[data-php-check="running"]')!.textContent).toBe("php-check: running since 10:47 PM");
    run.unmount();
    const wait = render(<PhpCheckChip c={chip(QUEUE.jobs[2])} />);
    expect(wait.container.querySelector('[data-php-check="queued"]')!.textContent).toBe("php-check: #2 in queue");
    expect(render(<PhpCheckChip c={null} />).container.innerHTML).toBe("");
  });
});

const pr = (n: number, o: Partial<FeedPr> = {}): FeedPr => ({
  repo: "widgets", number: n, title: `Change ${n}`, link: `https://github.com/acme/widgets/pull/${n}`, author: "me", who: "Involves you", state: "ready", ci: "passing",
  my_status: { stage: "ready", blockers: [{ who: "reviewers", label: "Waiting on reviewers" }], stalled: null, unattended: null }, updated_at: new Date().toISOString(), ...o,
});

describe("My PRs", () => {
  it("shows both chips side by side, either one alone, or neither", () => {
    render(<MyPrs items={[pr(1, { live_work: live, php_check: chip(QUEUE.jobs[0]) }), pr(2, { php_check: chip(QUEUE.jobs[1]) }), pr(3, { live_work: live }), pr(4)]} meta={{ fetched_at: "2026-12-13T02:00:00.000Z", github: { ok: true } }} />);
    const at = (n: number) => document.querySelector<HTMLElement>(`[data-pr="widgets/${n}"]`)!;
    expect(within(at(1)).getByText("Engineer: fixing since 9:40 PM")).toBeTruthy();
    expect(within(at(1)).getByText("php-check: running since 10:47 PM")).toBeTruthy();
    expect(at(2).querySelector("[data-live-work]")).toBeNull();
    expect(within(at(2)).getByText("php-check: #1 in queue")).toBeTruthy();
    expect(at(3).querySelector("[data-php-check]")).toBeNull();
    expect(at(3).querySelector("[data-live-work]")).not.toBeNull();
    expect(at(4).querySelector("[data-live-work], [data-php-check]")).toBeNull();
  });
});

const row = (o: Partial<TaskRow> = {}): TaskRow => ({ id: "pr:acme/widgets/1", state: "working", bot: "Engineer", ref: "#1", title: "Change 1", link: "https://github.com/acme/widgets/pull/1", progress: "Verified php -l and pushed", next: null, at: ago(1), ...o });

describe("In flight", () => {
  it("puts the php-check chip beside the live-work chip and the progress text", () => {
    render(<TaskTable rows={[row({ live_work: live, php_check: chip(QUEUE.jobs[0]) })]} now={NOW} />);
    const td = document.querySelector("td.up")!;
    expect(td.querySelector("[data-live-work]")!.textContent).toBe("Engineer: fixing since 9:40 PM");
    expect(td.querySelector("[data-php-check]")!.textContent).toBe("php-check: running since 10:47 PM");
    expect(td.textContent).toContain("Verified php -l and pushed");
  });
  it("shows a ticket row's queue place on its own, with no dash beside it", () => {
    render(<TaskTable rows={[row({ id: "ticket:ROWS-6810", ref: "ROWS-6810", link: null, progress: null, php_check: chip(QUEUE.jobs[2]) })]} now={NOW} />);
    const td = document.querySelector("td.up")!;
    expect(td.textContent).toBe("php-check: #2 in queue");
  });
  it("draws the strip under the table only while a job runs or waits", () => {
    const { rerender } = render(<TaskTable rows={[row()]} phpCheck={QUEUE} now={NOW} />);
    expect(screen.getByRole("status", { name: "php-check queue" }).textContent).toContain("#2315 running (3m)");
    rerender(<TaskTable rows={[row()]} phpCheck={{ jobs: [] }} now={NOW} />);
    expect(screen.queryByRole("status", { name: "php-check queue" })).toBeNull();
    rerender(<TaskTable rows={[row()]} now={NOW} />);
    expect(screen.queryByRole("status", { name: "php-check queue" })).toBeNull();
  });
});
