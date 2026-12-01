// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TaskTable } from "../src/TaskTable";
import type { TaskRow } from "../src/data/types";

afterEach(cleanup);

const NOW = Date.parse("2026-11-10T15:00:00.000Z");
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const row = (id: string, state: TaskRow["state"], extra: Partial<TaskRow> = {}): TaskRow => ({
  id, state, bot: "Engineer", ref: "#101", title: `Task ${id}`, link: "https://example.com/pull/101", progress: "Midway", next: null, at: iso(5), ...extra,
});
const rows: TaskRow[] = [
  row("a", "stuck", { bot: "Grok Bot", ref: null }),
  row("b", "you", { bot: "Planner", ref: "ROWS-9001", next: { who: "You", label: "approve" }, link: "#decision/x" }),
  row("c", "working"),
  row("d", "ci", { draft: true }),
  row("e", "reviewer"),
  row("f", "done"),
];

describe("TaskTable", () => {
  it("renders aligned columns with the six headers and a state icon per row", () => {
    render(<TaskTable rows={rows} now={NOW} />);
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["State", "Bot", "Task", "Where it's up to", "Next / blocked on", "Updated"]);
    const body = within(table).getAllByRole("row").slice(1);
    expect(body.map((r) => r.getAttribute("data-state"))).toEqual(["stuck", "you", "working", "ci", "reviewer", "done"]);
    const labels = body.map((r) => within(r).getByRole("img").getAttribute("aria-label"));
    expect(labels[0]).toMatch(/^Stuck/);
    expect(labels[1]).toBe("Waiting on you");
    expect(body[0].className).toContain("stuck");
    expect(body[5].className).toContain("done");
    expect(within(body[1]).getByText("ROWS-9001")).toBeTruthy();
    expect(within(body[3]).getByText("draft")).toBeTruthy();
    expect(within(body[1]).getByText("You — approve")).toBeTruthy();
    expect(screen.getByText("5 active · 1 just finished")).toBeTruthy();
  });

  it("shows relative updated time with the exact ET time as the tooltip, and a dash for no progress", () => {
    render(<TaskTable rows={[row("a", "working", { progress: null, at: iso(41) })]} now={NOW} />);
    const cell = screen.getByText("41m");
    expect(cell.getAttribute("title")).toMatch(/ET$/);
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("opens the key on first render; Got it and Escape dismiss it; ? reopens it and aria-expanded flips", () => {
    render(<TaskTable rows={rows} now={NOW} />);
    const btn = screen.getByRole("button", { name: "What do the state icons mean?" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getAllByRole("img")).toHaveLength(6);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(btn);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is open again on a fresh mount (nothing is persisted)", () => {
    const first = render(<TaskTable rows={rows} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    first.unmount();
    render(<TaskTable rows={rows} now={NOW} />);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("links https and # only; an unsafe link is plain text", () => {
    render(<TaskTable rows={[row("a", "working", { title: "Safe", link: "https://example.com/x" }), row("b", "you", { title: "Local", link: "#decision/q" }), row("c", "ci", { title: "Bad", link: "javascript:alert(1)" })]} now={NOW} />);
    expect(screen.getByText("Safe").closest("a")?.getAttribute("href")).toBe("https://example.com/x");
    expect(screen.getByText("Local").closest("a")?.getAttribute("href")).toBe("#decision/q");
    expect(screen.getByText("Bad").closest("a")).toBeNull();
  });

  it("shows the idle line, and 'Nothing in flight' with no table when there are no rows", () => {
    const { container } = render(<TaskTable rows={[]} idle={["dr eggbot"]} now={NOW} />);
    expect(screen.getByText("Nothing in flight")).toBeTruthy();
    expect(container.querySelector("table")).toBeNull();
    expect(screen.getByText("Idle")).toBeTruthy();
    expect(screen.getByText("dr eggbot")).toBeTruthy();
  });
});
