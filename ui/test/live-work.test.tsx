// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MyPrs } from "../src/LiveLists";
import { TaskTable, canNudge, liveLine } from "../src/TaskTable";
import { LiveWorkChip } from "../src/LiveWorkChip";
import { WatcherBanner, watcherBannerText } from "../src/WatcherBanner";
import { clockET, liveWorkClass, type LiveWork, type LiveWorkKind } from "../src/liveWork";
import type { FeedPr } from "../src/liveLists";
import type { TaskRow, BotStatus } from "../src/data/types";

afterEach(cleanup);

const NOW = Date.parse("2026-12-13T03:00:00.000Z"); // 10:00 PM ET, Dec 12
const work = (kind: LiveWorkKind, label: string): LiveWork => ({ kind, bot: "Engineer", label });
const KINDS: [LiveWorkKind, string][] = [
  ["fixing", "Engineer: fixing since 9:40 PM"], ["unpushed", "Engineer: 2 unpushed commits"], ["working", "Engineer: working since 9:30 PM"],
  ["assigned", "Engineer: woken 9:50 PM, not started"], ["not_picked_up", "Not picked up: Engineer woken 8:40 PM, 1h 20m ago"],
];

describe("live work chip", () => {
  it("each kind has its own class, so the states differ in colour", () => {
    const classes = KINDS.map(([k]) => liveWorkClass(k));
    expect(new Set(classes).size).toBe(5);
    expect(liveWorkClass("not_picked_up")).toBe("live-work lw-not-picked-up");
  });
  it("renders the server's words with its kind", () => {
    for (const [k, label] of KINDS) {
      const { container, unmount } = render(<LiveWorkChip w={work(k, label)} />);
      const chip = container.querySelector(`[data-live-work="${k}"]`)!;
      expect(chip.textContent).toBe(label);
      expect(chip.className).toContain(liveWorkClass(k));
      unmount();
    }
    expect(render(<LiveWorkChip w={null} />).container.innerHTML).toBe("");
  });
  it("clockET is New York time, with the weekday only on another day", () => {
    expect(clockET("2026-12-13T02:40:00.000Z", NOW)).toBe("9:40 PM");
    expect(clockET("2026-12-11T15:08:00.000Z", NOW)).toBe("Fri 10:08 AM");
  });
});

const pr = (n: number, live_work?: LiveWork): FeedPr => ({
  repo: "widgets", number: n, title: `Change ${n}`, link: `https://github.com/acme/widgets/pull/${n}`, author: "me", who: "Involves you", state: "ready", ci: "passing",
  my_status: { stage: "ready", blockers: [{ who: "reviewers", label: "Waiting on reviewers" }], stalled: null, unattended: null }, updated_at: new Date().toISOString(), ...(live_work ? { live_work } : {}),
});

describe("My PRs", () => {
  it("shows the chip only on the PR somebody is on", () => {
    render(<MyPrs items={[pr(1, work("fixing", KINDS[0][1])), pr(2)]} meta={{ fetched_at: "2026-12-13T02:00:00.000Z", github: { ok: true } }} />);
    const one = document.querySelector<HTMLElement>('[data-pr="widgets/1"]')!;
    const two = document.querySelector<HTMLElement>('[data-pr="widgets/2"]')!;
    expect(within(one).getByText("Engineer: fixing since 9:40 PM")).toBeTruthy();
    expect(two.querySelector("[data-live-work]")).toBeNull();
    fireEvent.click(within(one).getByRole("button", { name: "Expand" }));
  });
});

const row = (over: Partial<TaskRow> = {}): TaskRow => ({ id: "pr:acme/widgets/1", state: "working", bot: "Engineer", ref: "#1", title: "Change 1", link: "https://github.com/acme/widgets/pull/1", progress: "Verified php -l and pushed", next: null, at: new Date(NOW - 60_000).toISOString(), ...over });

describe("In flight", () => {
  it("shows the chip beside the progress text, and a chip alone when there is no text", () => {
    const { container } = render(<TaskTable rows={[row({ live_work: work("not_picked_up", KINDS[4][1]) }), row({ id: "b", ref: "#2", progress: null, live_work: work("fixing", KINDS[0][1]) })]} now={NOW} />);
    const cells = [...container.querySelectorAll("td.up")];
    expect(cells[0].textContent).toBe(`${KINDS[4][1]}Verified php -l and pushed`);
    expect(cells[1].textContent).toBe(KINDS[0][1]);
  });
  it("lists bots with a live run in their own green line, from bot_status", () => {
    const b: BotStatus = { bot: "Engineer", state: "working", last_wake: null, last_write: null, current: { title: "Fixing 2 PRs: #77, #10", link: null, kind: "pr", since: "2026-12-13T02:40:00.000Z" } };
    expect(liveLine(b, NOW)).toBe("Engineer: Fixing 2 PRs: #77, #10 since 9:40 PM");
    const { container } = render(<TaskTable rows={[]} live={[b]} now={NOW} />);
    expect(container.querySelector('[data-live-bot="Engineer"]')!.className).toContain("lw-fixing");
  });
  it("the green pill gives each run its own elapsed time, not one 'since' for all of them", () => {
    const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
    const run = (pr: number | null, min: number, ticket: string | null = null) => ({ launch_id: `r${pr ?? ticket}`, bot: "Engineer", pr, ticket, title: null, link: null, branch: null, since: at(min) });
    const b: BotStatus = { bot: "Engineer", state: "working", last_wake: null, last_write: null, current: { title: "Fixing 4 PRs", link: null, kind: "pr", since: at(60) }, live: [run(2095, 2), run(2328, 35), run(2315, 42), run(null, 60, "ROWS-6810")] };
    const text = "Engineer: Fixing 4 PRs: #2095 (2m), #2328 (35m), #2315 (42m), ROWS-6810 (no PR, 1h)";
    expect(liveLine(b, NOW)).toBe(text);
    const { container } = render(<TaskTable rows={[]} live={[b]} now={NOW} />);
    expect(container.querySelector('[data-live-bot="Engineer"]')!.textContent).toBe(text);
    expect(container.textContent).not.toContain("since");
    expect(liveLine({ ...b, live: [run(2095, 0)] }, NOW)).toBe("Engineer: Fixing #2095 (<1m)");
  });
  it("the watcher-down row is stuck and has no Nudge button", () => {
    const w = row({ id: "watcher:down", state: "stuck", ref: null, title: "PR watcher down", link: null, progress: "PR watcher down since 9:13 PM, 24 events unsent", next: { who: "You", label: "Restart or fix pr-watch" }, unsent: 24 });
    expect(canNudge(w)).toBe(false);
    render(<TaskTable rows={[w]} now={NOW} />);
    expect(screen.queryByRole("button", { name: "Nudge" })).toBeNull();
    expect(screen.getByText("PR watcher down since 9:13 PM, 24 events unsent")).toBeTruthy();
  });
});

describe("watcher banner", () => {
  it("is a red alert with the time and the unsent count, and nothing when the watcher is up", () => {
    const since = "2026-12-13T02:13:00.000Z";
    expect(watcherBannerText({ since, unsent: 24 }, NOW)).toBe("PR watcher down since 9:13 PM, 24 events unsent");
    expect(watcherBannerText({ since, unsent: 1 }, NOW)).toBe("PR watcher down since 9:13 PM, 1 event unsent");
    expect(watcherBannerText({ since, unsent: 0 }, NOW)).toBe("PR watcher down since 9:13 PM");
    expect(watcherBannerText({ since, unsent: null }, NOW)).toBe("PR watcher down since 9:13 PM");
    const { container } = render(<WatcherBanner down={{ since, unsent: 24 }} now={NOW} />);
    expect(container.querySelector('.watcher-banner[role="alert"]')!.textContent).toContain("PR watcher down since 9:13 PM, 24 events unsent");
    cleanup();
    expect(render(<WatcherBanner down={null} now={NOW} />).container.innerHTML).toBe("");
  });
});
