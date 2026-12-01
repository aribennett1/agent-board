// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BotStatusStrip } from "../src/BotStatusStrip";
import type { BotStatus } from "../src/data/types";

afterEach(cleanup);

const NOW = Date.parse("2026-11-10T15:00:00.000Z");
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const idle = (bot: string, extra: Partial<BotStatus> = {}): BotStatus => ({ bot, state: "idle", current: null, last_wake: null, last_write: null, ...extra });
const five: BotStatus[] = [
  idle("Grok Bot"),
  idle("Engineer", {
    state: "working",
    current: { title: "Fix cache", link: "#decision/engineer-1", kind: "card", since: iso(120) },
    last_wake: iso(10),
    last_write: { kind: "notice", id: "1", title: "t", at: iso(25), link: null },
  }),
  idle("QA", { last_wake: iso(180), last_write: { kind: "card", id: "q", title: "t", at: iso(180), link: null } }),
  idle("Planner"),
  idle("dr eggbot"),
];

const rows = () => within(screen.getByRole("table")).getAllByRole("row").slice(1);
const cells = (r: HTMLElement) => Array.from(r.children).map((c) => c.textContent);

describe("BotStatusStrip", () => {
  it("has a heading, column headers and one row per bot, working or idle", () => {
    render(<BotStatusStrip items={five} now={NOW} />);
    expect(screen.getByRole("heading", { name: "What each bot is doing" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Bot", "State", "Working on", "Since", "Last woke", "Last wrote"]);
    expect(rows().map((r) => r.getAttribute("data-state"))).toEqual(["idle", "working", "idle", "idle", "idle"]);
    expect(cells(rows()[0])).toEqual(["Grok Bot", "Idle", "—", "—", "—", "—"]);
  });

  it("shows state, the current item, since, last wake and last write", () => {
    render(<BotStatusStrip items={five} now={NOW} />);
    const [, eng, qa] = rows();
    expect(cells(eng)).toEqual(["Engineer", "Working", "Fix cache", "2h ago", "10m ago", "25m ago"]);
    expect(within(eng).getByRole("link", { name: "Fix cache" }).getAttribute("href")).toBe("#decision/engineer-1");
    expect(cells(qa)).toEqual(["QA", "Idle", "—", "—", "3h ago", "3h ago"]);
  });

  it("puts the exact time in a tooltip", () => {
    render(<BotStatusStrip items={five} now={NOW} />);
    const c = within(rows()[1]).getAllByRole("cell");
    for (const i of [2, 3, 4]) expect(c[i].getAttribute("title")).toBeTruthy();
  });

  it("leaves a non-URL link as plain text", () => {
    render(<BotStatusStrip items={[idle("QA", { state: "working", current: { title: "PR 12", link: "javascript:x", kind: "pr", since: iso(1) } })]} now={NOW} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(cells(rows()[0])[2]).toBe("PR 12");
  });

  it("renders nothing without bot_status", () => {
    const { container, rerender } = render(<BotStatusStrip now={NOW} />);
    expect(container.innerHTML).toBe("");
    rerender(<BotStatusStrip items={[]} now={NOW} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows a long title in full, wrapping rather than clipping", () => {
    const title = "A very long card title ".repeat(20).trim();
    render(<BotStatusStrip items={[idle("Engineer", { state: "working", current: { title, link: null, kind: "card", since: iso(5) } })]} now={NOW} />);
    const td = screen.getByText(title);
    expect(td.textContent).toBe(title);
    expect(td.className).toBe("bot-status-on");
  });
});
