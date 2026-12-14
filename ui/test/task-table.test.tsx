// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nudgePrompt, nextText, TaskTable, titleAfterRef } from "../src/TaskTable";
import { INFLIGHT_KEY } from "../src/inflightHeight";
import type { TaskRow } from "../src/data/types";

// jsdom has no PointerEvent; stand one up on MouseEvent (as in sidebar-resize.test.tsx).
if (typeof window.PointerEvent === "undefined") {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
}

// jsdom lays nothing out: report the drawer body (table, work box, idle line) as CONTENT tall and the band's chrome as 60px.
const CONTENT = 300;
Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
  configurable: true,
  get(this: HTMLElement) { return this.classList.contains("inflight-body") ? CONTENT : this.classList.contains("inflight") ? 60 : 0; },
});

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 1000 });
});
afterEach(() => { cleanup(); document.body.style.userSelect = ""; document.body.style.cursor = ""; });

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

  it("starts the key closed; ? opens it, Got it and Escape dismiss it, and aria-expanded flips", () => {
    render(<TaskTable rows={rows} now={NOW} />);
    const btn = screen.getByRole("button", { name: "What do the state icons mean?" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(btn);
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

  it("is still closed on a fresh mount, and nothing about the key is persisted", () => {
    const first = render(<TaskTable rows={rows} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "What do the state icons mean?" }));
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    first.unmount();
    render(<TaskTable rows={rows} now={NOW} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    const keys = Object.keys(window.localStorage).filter((k) => k !== INFLIGHT_KEY);
    expect(keys).toEqual([]);
  });

  it("closes the key on a click outside it, but not on a click inside it", () => {
    render(<TaskTable rows={rows} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "What do the state icons mean?" }));
    fireEvent.mouseDown(screen.getByRole("dialog"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.mouseDown(within(screen.getByRole("dialog")).getAllByRole("img")[0]);
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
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

  describe("task cell ref", () => {
    const cell = (r: TaskRow) => { const { container } = render(<TaskTable rows={[r]} now={NOW} />); return container.querySelector("td.task")!; };
    it("does not repeat a ref the title already starts with", () => {
      const td = cell(row("a", "working", { ref: "#2095", title: "#2095 review" }));
      expect(td.textContent).toBe("#2095review"); // .num then the stripped title
      expect(td.querySelector(".num")!.textContent).toBe("#2095");
      expect(td.textContent!.match(/#2095/g)).toHaveLength(1);
      expect(td.getAttribute("title")).toBe("#2095 review");
    });
    it("keeps both when the title does not include the ref", () => {
      expect(cell(row("a", "working", { ref: "#2095", title: "review it" })).textContent).toBe("#2095review it");
    });
    it("shows only the styled ref when the title is exactly the ref", () => {
      const td = cell(row("a", "working", { ref: "#2095", title: "#2095" }));
      expect(td.textContent).toBe("#2095");
      expect(td.querySelector(".num")).toBeTruthy();
      expect(td.querySelector("a")?.getAttribute("href")).toBe("https://example.com/pull/101");
    });
    it("titleAfterRef strips case-insensitively with a colon or space, but not a longer ref", () => {
      expect(titleAfterRef("rows-9: Fix it", "ROWS-9")).toBe("Fix it");
      expect(titleAfterRef("#20951 x", "#2095")).toBe("#20951 x");
      expect(titleAfterRef("Fix", null)).toBe("Fix");
    });
  });

  describe("resize handle", () => {
    const handle = () => screen.getByRole("separator", { name: "Resize In flight" });
    const scroll = () => document.querySelector<HTMLElement>(".tasks-scroll");
    const ptr = (type: string, clientY: number) => act(() => {
      handle().dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, clientY, bubbles: true, cancelable: true }));
    });
    const drag = (from: number, to: number) => { ptr("pointerdown", from); ptr("pointermove", to); ptr("pointerup", to); };
    const stored = () => JSON.parse(window.localStorage.getItem(INFLIGHT_KEY)!);

    it("has an accessible horizontal separator and starts at the default (half the viewport), clamped to content", () => {
      render(<TaskTable rows={rows} now={NOW} />);
      expect(handle().getAttribute("aria-orientation")).toBe("horizontal");
      expect(scroll()!.style.maxHeight).toBe(`${CONTENT}px`);
    });

    it("drag up collapses to the header line (handle stays, key still works); drag down grows, clamped to content", () => {
      const { container } = render(<TaskTable rows={rows} idle={["dr eggbot"]} now={NOW} />);
      drag(500, 0);
      expect(scroll()).toBeNull();
      expect(container.querySelector("table")).toBeNull();
      expect(screen.queryByText("Idle")).toBeNull();
      expect(screen.getByText("5 active · 1 just finished")).toBeTruthy();
      expect(handle()).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "What do the state icons mean?" }));
      expect(screen.getByRole("dialog")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Got it" }));

      drag(0, 100);
      expect(scroll()!.style.maxHeight).toBe("100px");
      drag(100, 5000);
      expect(scroll()!.style.maxHeight).toBe(`${CONTENT}px`);
    });

    it("sets ns-resize and is-resizing while dragging, then restores", () => {
      const { container } = render(<TaskTable rows={rows} now={NOW} />);
      ptr("pointerdown", 100);
      expect(container.querySelector(".inflight")!.className).toContain("is-resizing");
      expect(document.body.style.cursor).toBe("ns-resize");
      ptr("pointerup", 100);
      expect(container.querySelector(".inflight")!.className).not.toContain("is-resizing");
      expect(document.body.style.cursor).toBe("");
    });

    it("defaults to half the viewport when the content is taller", () => {
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 400 });
      render(<TaskTable rows={rows} now={NOW} />);
      expect(scroll()!.style.maxHeight).toBe("200px");
    });

    it("caps at what the viewport leaves", () => {
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 300 });
      window.localStorage.setItem(INFLIGHT_KEY, JSON.stringify({ height: 5000, last: 5000 }));
      render(<TaskTable rows={rows} now={NOW} />);
      expect(scroll()!.style.maxHeight).toBe(`${300 - 60 - 8 - 80}px`);
    });

    it("saves only on pointer-up and restores on remount", () => {
      const first = render(<TaskTable rows={rows} now={NOW} />);
      ptr("pointerdown", 500);
      ptr("pointermove", 400);
      expect(window.localStorage.getItem(INFLIGHT_KEY)).toBeNull();
      ptr("pointerup", 400);
      const h = parseInt(scroll()!.style.maxHeight);
      expect(stored()).toEqual({ height: h, last: h });
      first.unmount();
      render(<TaskTable rows={rows} now={NOW} />);
      expect(scroll()!.style.maxHeight).toBe(`${h}px`);
    });

    it("double-click resets a dragged height to the default", () => {
      window.localStorage.setItem(INFLIGHT_KEY, JSON.stringify({ height: 150, last: 150 }));
      render(<TaskTable rows={rows} now={NOW} />);
      expect(scroll()!.style.maxHeight).toBe("150px");
      fireEvent.doubleClick(handle());
      expect(scroll()!.style.maxHeight).toBe(`${CONTENT}px`);
      expect(stored()).toEqual({ height: null, last: 150 });
    });

    it("double-click from collapsed reopens at the default", () => {
      window.localStorage.setItem(INFLIGHT_KEY, JSON.stringify({ height: 0, last: null }));
      render(<TaskTable rows={rows} now={NOW} />);
      expect(scroll()).toBeNull();
      fireEvent.doubleClick(handle());
      expect(scroll()!.style.maxHeight).toBe(`${CONTENT}px`);
    });

    it("the work box and idle line scroll inside the drawer with the table", () => {
      const handedBot = { bot: "Engineer", handed: [{ repo: "rows-backend", pr: 2328, label: "#2328", link: "https://example.com/pull/2328", woken_at: iso(19), waiting_on: { text: "needs 1 human approval", since: iso(19) } }] };
      render(<TaskTable rows={[]} idle={["dr eggbot"]} bots={[handedBot as never]} now={NOW} />);
      const body = scroll()!.querySelector<HTMLElement>(".inflight-body")!;
      expect(body.querySelector(".work-box")).toBeTruthy();
      expect(within(body).getByText("Idle")).toBeTruthy();
    });
  });
  describe("Nudge box", () => {
    const stuck = row("w", "stuck", { id: "wake:pr:Engineer:pr:rows-backend/2095", ref: "#2095", title: "#2095 review", progress: "No reply since the wake", next: { who: "You", label: "Nudge or check" }, at: iso(14 * 60 + 38) });
    afterEach(() => vi.unstubAllGlobals());

    it("prefills the bot, the PR, what is stuck and how long since the wake", () => {
      expect(nudgePrompt(stuck, NOW)).toBe("Engineer: #2095 review has had no reply since the wake, 14h 38m ago. Continue from where you left off, or post an update on the board.");
      const planner = row("t", "stuck", { id: "ticket:ROWS-9001", bot: "Planner", ref: "ROWS-9001", title: "Bank activity", next: { who: "You", label: "Planner was woken 9:05 AM and hasn't replied" }, at: iso(30) });
      expect(nudgePrompt(planner, NOW)).toBe("Planner: ROWS-9001 Bank activity is stuck (Planner was woken 9:05 AM and hasn't replied), last update 30m ago. Continue from where you left off, or post an update on the board.");
    });

    it("a You row shows You, never auto-nudged, even if a stale label slipped onto it", () => {
      expect(nextText({ state: "you", next: { who: "You", label: "auto-nudged 0×, next at 1:15 PM" } })).toBe("You");
      expect(nextText({ state: "you", next: { who: "You", label: "" } })).toBe("You");
      expect(nextText({ state: "working", next: { who: "", label: "auto-nudged 1×, next at 1:15 PM" } })).toBe("auto-nudged 1×, next at 1:15 PM");
      render(<TaskTable rows={[row("q", "you", { title: "5 cards waiting on you", next: { who: "You", label: "auto-nudged 0×, next at 1:15 PM" } })]} now={NOW} />);
      expect(screen.getByText("You")).toBeTruthy();
      expect(screen.queryByText(/auto-nudged/)).toBeNull();
    });

    it("shows Nudge on stuck rows and on wake rows still in automatic re-wakes, not on a failed delivery or a plain working row", () => {
      const auto = row("a", "working", { id: "wake:pr:Engineer:prc:rows-backend/2024:1", ref: "#2024", title: "#2024 comment", progress: "No reply since the wake", next: { who: "", label: "auto-nudged 1×, next at 1:15 PM" } });
      render(<TaskTable rows={[stuck, auto, row("o", "stuck", { id: "outbox:3" }), row("c", "working")]} now={NOW} />);
      expect(screen.getAllByRole("button", { name: "Nudge" })).toHaveLength(2);
      expect(within(screen.getAllByRole("row")[1]).getByRole("button", { name: "Nudge" })).toBeTruthy();
      expect(within(screen.getAllByRole("row")[2]).getByRole("button", { name: "Nudge" })).toBeTruthy();
    });

    it("opens a prefilled box under the row; Cancel closes it; Send posts exactly the edited text and shows the nudge time", async () => {
      const calls: { url: string; body: Record<string, unknown> }[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ ok: true, nudged_at: new Date(NOW).toISOString() }), { status: 200 }); });
      render(<TaskTable rows={[stuck]} now={NOW} />);
      fireEvent.click(screen.getByRole("button", { name: "Nudge" }));
      const box = screen.getByLabelText("Prompt to Engineer") as HTMLTextAreaElement;
      expect(box.value).toBe(nudgePrompt(stuck, NOW));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByLabelText("Prompt to Engineer")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Nudge" }));
      fireEvent.change(screen.getByLabelText("Prompt to Engineer"), { target: { value: "Engineer: my own words" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send to Engineer" })); });
      expect(calls).toEqual([{ url: "/__ab/tasks/nudge", body: { id: stuck.id, text: "Engineer: my own words" } }]);
      expect(screen.queryByLabelText("Prompt to Engineer")).toBeNull();
      expect(screen.getByText("Nudged just now")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Nudge" })).toBeNull();
    });

    it("keeps the box open with the server's error when the nudge is refused", async () => {
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "You can nudge Engineer again at 11:20 AM ET" }), { status: 429 }));
      render(<TaskTable rows={[stuck]} now={NOW} />);
      fireEvent.click(screen.getByRole("button", { name: "Nudge" }));
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send to Engineer" })); });
      expect(screen.getByRole("alert").textContent).toBe("You can nudge Engineer again at 11:20 AM ET");
      expect(screen.getByLabelText("Prompt to Engineer")).toBeTruthy();
    });
  });
});
