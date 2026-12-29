// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";
import type { PageNote } from "../src/pageNote";
import { NotesTab } from "../src/NotesTab";
import { badgeTitle } from "../src/needsYouBadge";
import { resetLiveFeed } from "../src/useLiveBoard";

const now = new Date("2026-12-08T17:00:00.000Z");
const note = (id: string, extra: Partial<PageNote> = {}): PageNote => ({
  id,
  bot: "Grok Bot",
  title: `Prep notes ${id}`,
  body: "- First topic: waiting on the vendor.\n- Second topic: done.",
  bot_body: "- First topic: waiting on the vendor.\n- Second topic: done.",
  posted_at: "2026-12-08T12:00:00.000Z",
  created_at: "2026-12-08T12:00:00.000Z",
  edited_at: null,
  cleared_at: null,
  ...extra,
});

let calls: { url: string; body: any }[] = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Notes tab: a note is never your turn", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetLiveFeed();
    document.title = badgeTitle.base;
    const icon = document.createElement("link");
    icon.rel = "icon";
    icon.href = badgeTitle.baseIcon;
    document.head.appendChild(icon);
  });
  afterEach(() => {
    resetLiveFeed();
    document.head.querySelector("link[rel='icon']")?.remove();
    window.location.hash = "";
  });

  it("adds a Notes tab under Planner counting live notes only; notes leave Home, the title and favicon alone", async () => {
    const page_notes = [note("grok-a"), note("grok-b"), note("grok-gone", { cleared_at: "2026-12-08T15:00:00.000Z" })];
    const board: Board = { updated_at: "2026-12-08T17:00:00.000Z", decisions: [], glance: { waiting: [], tickets: [] }, page_notes };
    vi.resetModules();
    vi.doMock("../src/data/board", () => ({ board }));
    window.location.hash = "#notes";
    const { default: Tabs } = await import("../src/Tabs");
    render(<Tabs />);
    const nav = screen.getByRole("navigation", { name: "Views" });
    const views = [...nav.querySelectorAll<HTMLElement>("[data-view]")].map((b) => b.dataset.view);
    expect(views.indexOf("notes")).toBe(views.indexOf("planner") + 1);
    const tab = nav.querySelector<HTMLElement>('[data-view="notes"]')!;
    expect(tab.getAttribute("aria-current")).toBe("page");
    // The same nav-count pill My PRs and Planner use; the dismissed note is not counted, and it is never urgent.
    const pill = tab.querySelector<HTMLElement>(".badge.nav-count")!;
    expect(pill.textContent).toBe("2");
    expect(pill.classList.contains("urgent")).toBe(false);
    // Home's "your turn" count and the favicon read cards only.
    expect(nav.querySelector('[data-view="home"] .badge')).toBeNull();
    expect(document.title).toBe(badgeTitle.base);
    expect(document.querySelector("link[rel='icon']")?.getAttribute("href")).toBe(badgeTitle.baseIcon);
    expect(screen.getByRole("heading", { name: "Notes" })).toBeTruthy();
    expect(document.querySelectorAll(".note-card:not(.dismissed)")).toHaveLength(2);
  });

  it("shows the count from any tab and follows notes added, dismissed and cleared", async () => {
    const board: Board = { updated_at: "2026-12-08T17:00:00.000Z", decisions: [], glance: { waiting: [], tickets: [] }, page_notes: [note("grok-a")] };
    vi.resetModules();
    vi.doMock("../src/data/board", () => ({ board }));
    window.location.hash = "#home";
    const { default: Tabs } = await import("../src/Tabs");
    const live = await import("../src/useLiveBoard");
    render(<Tabs />);
    const count = () => screen.getByRole("navigation", { name: "Views" }).querySelector('[data-view="notes"] .nav-count')?.textContent ?? null;
    expect(count()).toBe("1");
    act(() => live.pushBoard({ ...board, page_notes: [note("grok-a"), note("grok-b"), note("grok-c")] }));
    expect(count()).toBe("3");
    act(() => live.pushBoard({ ...board, page_notes: [note("grok-a"), note("grok-b", { cleared_at: "2026-12-08T17:05:00.000Z" }), note("grok-c")] }));
    expect(count()).toBe("2");
    act(() => live.pushBoard({ ...board, page_notes: [note("grok-a", { cleared_at: "2026-12-08T17:06:00.000Z" }), note("grok-c", { cleared_at: "2026-12-08T17:06:00.000Z" })] }));
    expect(count()).toBeNull(); // zero live notes: no pill, like the other tabs
    expect(document.title).toBe(badgeTitle.base);
    expect(document.querySelector("link[rel='icon']")?.getAttribute("href")).toBe(badgeTitle.baseIcon);
  });
});

describe("NotesTab", () => {
  it("shows the bot, the time, the title and the markdown bullets", () => {
    render(<NotesTab notes={[note("grok-a")]} now={now} />);
    const card = document.querySelector<HTMLElement>('[data-note-id="grok-a"]')!;
    expect(card.querySelector(".bot-pill")?.textContent).toBe("Grok Bot");
    expect(card.textContent).toContain("Prep notes grok-a");
    expect(card.querySelector("time")?.textContent).toBe("7:00 AM ET");
    expect([...card.querySelectorAll(".note-body li")].map((li) => li.textContent)).toEqual(["First topic: waiting on the vendor.", "Second topic: done."]);
  });

  it("says so when there are no notes", () => {
    render(<NotesTab notes={[]} now={now} />);
    expect(screen.getByText("No notes.")).toBeTruthy();
  });

  it("Edit then Save sends his text and marks the note edited; Cancel changes nothing", async () => {
    render(<NotesTab notes={[note("grok-a")]} now={now} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const box = screen.getByLabelText("Edit note Prep notes grok-a") as HTMLTextAreaElement;
    expect(box.value).toContain("First topic");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Edit note Prep notes grok-a"), { target: { value: "- My own line." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText("Edited by you")).toBeTruthy());
    expect(calls).toEqual([{ url: "/__ab/notes/edit", body: { id: "grok-a", body: "- My own line." } }]);
    expect(document.querySelector(".note-body")?.textContent).toBe("My own line.");
  });

  it("a failed Save keeps his text in the box and says so", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    render(<NotesTab notes={[note("grok-a")]} now={now} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Edit note Prep notes grok-a"), { target: { value: "- Mine." } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Could not save/));
    expect((screen.getByLabelText("Edit note Prep notes grok-a") as HTMLTextAreaElement).value).toBe("- Mine.");
  });

  it("Dismiss moves the note under Dismissed, and Restore brings it back", async () => {
    render(<NotesTab notes={[note("grok-a")]} now={now} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.getByText("Dismissed (1)")).toBeTruthy());
    expect(calls[0]).toEqual({ url: "/__ab/notes/dismiss", body: { id: "grok-a" } });
    const gone = document.querySelector<HTMLElement>(".note-dismissed")!;
    fireEvent.click(within(gone).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(screen.queryByText(/Dismissed \(/)).toBeNull());
    expect(calls[1]).toEqual({ url: "/__ab/notes/restore", body: { id: "grok-a" } });
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
  });

  it("an edited note whose bot posted again shows his text and offers the bot's newer version", async () => {
    const edited = note("grok-a", { body: "- His text.", edited_at: "2026-12-08T13:00:00.000Z", bot_body: "- The bot's newer text.", posted_at: "2026-12-08T15:00:00.000Z" });
    render(<NotesTab notes={[edited]} now={now} />);
    expect(screen.getByText("Edited by you")).toBeTruthy();
    expect(document.querySelector(".note-body")?.textContent).toBe("His text.");
    const newer = document.querySelector<HTMLElement>(".note-newer")!;
    expect(newer.textContent).toContain("Grok Bot posted a newer version");
    fireEvent.click(within(newer).getByRole("button", { name: "Use Grok Bot's version" }));
    await waitFor(() => expect(screen.queryByText("Edited by you")).toBeNull());
    expect(calls).toEqual([{ url: "/__ab/notes/reset", body: { id: "grok-a" } }]);
    expect(document.querySelector(".note-body")?.textContent).toBe("The bot's newer text.");
    expect(document.querySelector(".note-newer")).toBeNull();
  });

  it("a note he has not edited has no newer-version block", () => {
    render(<NotesTab notes={[note("grok-a")]} now={now} />);
    expect(document.querySelector(".note-newer")).toBeNull();
  });
});
