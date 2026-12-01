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

describe("BotStatusStrip", () => {
  it("shows one line per bot, working or idle", () => {
    render(<BotStatusStrip items={five} now={NOW} />);
    const lines = within(screen.getByLabelText("Bot status")).getAllByRole("listitem");
    expect(lines.map((l) => l.getAttribute("data-state"))).toEqual(["idle", "working", "idle", "idle", "idle"]);
    expect(lines[0].textContent).toBe("Grok Botidlewoke —wrote —");
  });

  it("shows the current item, since, last wake and last write compactly", () => {
    render(<BotStatusStrip items={five} now={NOW} />);
    const [, eng, qa] = screen.getAllByRole("listitem");
    expect(eng.textContent).toContain("on Fix cache");
    expect(eng.textContent).toContain("for 2h");
    expect(eng.textContent).toContain("woke 10m ago");
    expect(eng.textContent).toContain("wrote 25m ago");
    expect(within(eng).getByRole("link", { name: "Fix cache" }).getAttribute("href")).toBe("#decision/engineer-1");
    expect(qa.textContent).toContain("idle");
    expect(qa.textContent).toContain("woke 3h ago");
  });

  it("leaves a non-URL link as plain text and labels a PR", () => {
    render(<BotStatusStrip items={[idle("QA", { state: "working", current: { title: "PR 12", link: "javascript:x", kind: "pr", since: iso(1) } })]} now={NOW} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getAllByRole("listitem")[0].textContent).toContain("on PR 12");
  });

  it("renders nothing without bot_status", () => {
    const { container, rerender } = render(<BotStatusStrip now={NOW} />);
    expect(container.innerHTML).toBe("");
    rerender(<BotStatusStrip items={[]} now={NOW} />);
    expect(container.innerHTML).toBe("");
  });

  it("clips a long title on one line and keeps the full text as a tooltip", () => {
    const title = "A very long card title ".repeat(20).trim();
    render(<BotStatusStrip items={[idle("Engineer", { state: "working", current: { title, link: null, kind: "card", since: iso(5) } })]} now={NOW} />);
    const on = screen.getByTitle(title);
    expect(on.className).toBe("bot-status-on");
  });
});
