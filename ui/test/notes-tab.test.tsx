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
    // Each top-level bullet is its own sub-card (GB-335).
    expect([...card.querySelectorAll(".note-item-title")].map((t) => t.textContent)).toEqual(["First topic: waiting on the vendor.", "Second topic: done."]);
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
    expect(document.querySelector(".note-item-title")?.textContent).toBe("My own line.");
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
    expect(document.querySelector(".note-item-title")?.textContent).toBe("His text.");
    const newer = document.querySelector<HTMLElement>(".note-newer")!;
    expect(newer.textContent).toContain("Grok Bot posted a newer version");
    fireEvent.click(within(newer).getByRole("button", { name: "Use Grok Bot's version" }));
    await waitFor(() => expect(screen.queryByText("Edited by you")).toBeNull());
    expect(calls).toEqual([{ url: "/__ab/notes/reset", body: { id: "grok-a" } }]);
    expect(document.querySelector(".note-item-title")?.textContent).toBe("The bot's newer text.");
    expect(document.querySelector(".note-newer")).toBeNull();
  });

  it("a note he has not edited has no newer-version block", () => {
    render(<NotesTab notes={[note("grok-a")]} now={now} />);
    expect(document.querySelector(".note-newer")).toBeNull();
  });
});

describe("NotesTab sub-cards (GB-335)", () => {
  const PODS = [
    "Updated Dec 29. Two tickets.",
    "",
    "- **Hourly pay rule**",
    "  - Related: [ROWS-9506](https://x/9506).",
    "  - Links: [ROWS-9810](https://x/9810) · [PR #1](https://x/pr/1)",
    "- **Withholding dates**",
    "  - Still open.",
    "  - Links: [ROWS-9229](https://x/9229)",
    "",
    "Closing paragraph.",
  ].join("\n");
  const pods = (extra: Partial<PageNote> = {}) => note("grok-pods", { body: PODS, bot_body: PODS, ...extra });
  const subcards = () => [...document.querySelectorAll<HTMLElement>(".note-item")];

  it("splits the body into one sub-card per bullet with its nested content inside, intro above and trailing text below", () => {
    render(<NotesTab notes={[pods()]} now={now} />);
    const body = document.querySelector<HTMLElement>(".note-items")!;
    const cards = subcards();
    expect(cards.map((c) => c.dataset.itemKey)).toEqual(["ROWS-9810", "ROWS-9229"]);
    expect(cards.map((c) => c.querySelector(".note-item-title")!.textContent)).toEqual(["Hourly pay rule", "Withholding dates"]);
    expect(cards[0].querySelectorAll(".note-item-body li")).toHaveLength(2);
    expect(cards[0].querySelector(".note-item-body")!.textContent).toContain("Related:");
    expect(cards[1].textContent).toContain("Still open.");
    expect(cards[0].textContent).not.toContain("Still open.");
    const kids = [...body.children];
    const intro = kids.findIndex((k) => k.textContent?.includes("Updated Dec 29"));
    const outro = kids.findIndex((k) => k.textContent?.includes("Closing paragraph."));
    expect(intro).toBeGreaterThan(-1);
    expect(intro).toBeLessThan(kids.indexOf(cards[0]));
    expect(outro).toBeGreaterThan(kids.indexOf(cards[1]));
  });

  it("a note without a top-level list renders as before: no sub-cards, no Expand all", () => {
    render(<NotesTab notes={[note("grok-a", { body: "Just a paragraph.\n\n  - indented only", bot_body: "x" })]} now={now} />);
    expect(subcards()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
    expect(document.querySelector(".note-body")?.textContent).toContain("Just a paragraph.");
  });

  it("clicking the header collapses the sub-card and saves it; the flag button toggles important without collapsing", async () => {
    render(<NotesTab notes={[pods()]} now={now} />);
    const [first] = subcards();
    const chevron = within(first).getByRole("button", { name: "Collapse Hourly pay rule" });
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(first.querySelector(".note-item-title")!);
    await waitFor(() => expect(first.querySelector(".note-item-body")).toBeNull());
    expect(first.classList.contains("collapsed")).toBe(true);
    expect(calls).toEqual([{ url: "/__ab/notes/item", body: { id: "grok-pods", key: "ROWS-9810", collapsed: true } }]);
    // The chevron button alone toggles once (not twice via the header).
    fireEvent.click(within(first).getByRole("button", { name: "Expand Hourly pay rule" }));
    await waitFor(() => expect(first.querySelector(".note-item-body")).not.toBeNull());
    expect(calls).toHaveLength(2);

    const flag = within(first).getByRole("button", { name: "Mark important" });
    expect(flag.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(flag);
    await waitFor(() => expect(first.classList.contains("flagged")).toBe(true));
    expect(first.querySelector(".note-item-body")).not.toBeNull();
    expect(within(first).getByRole("button", { name: "Unmark important" }).getAttribute("aria-pressed")).toBe("true");
    expect(calls[2]).toEqual({ url: "/__ab/notes/item", body: { id: "grok-pods", key: "ROWS-9810", flagged: true } });
    expect(subcards()[1].classList.contains("flagged")).toBe(false);
  });

  it("renders saved state from the board on load (flagged accent, collapsed body)", () => {
    render(<NotesTab notes={[pods()]} items={{ "grok-pods": { "ROWS-9229": { flagged: true, collapsed: true } } }} now={now} />);
    const [a, b] = subcards();
    expect(a.classList.contains("flagged")).toBe(false);
    expect(b.classList.contains("flagged")).toBe(true);
    expect(b.querySelector(".note-item-body")).toBeNull();
    expect(a.querySelector(".note-item-body")).not.toBeNull();
  });

  it("Collapse all / Expand all send every item key at once", async () => {
    render(<NotesTab notes={[pods()]} now={now} />);
    expect((screen.getByRole("button", { name: "Expand all" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    await waitFor(() => expect(document.querySelectorAll(".note-item-body")).toHaveLength(0));
    expect(calls).toEqual([{ url: "/__ab/notes/item", body: { id: "grok-pods", keys: ["ROWS-9810", "ROWS-9229"], collapsed: true } }]);
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    await waitFor(() => expect(document.querySelectorAll(".note-item-body")).toHaveLength(2));
  });

  it("a failed save puts the flag back and says so", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    render(<NotesTab notes={[pods()]} now={now} />);
    fireEvent.click(within(subcards()[0]).getByRole("button", { name: "Mark important" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Could not save/));
    expect(subcards()[0].classList.contains("flagged")).toBe(false);
  });

  it("edit mode shows the raw text, not sub-cards", () => {
    render(<NotesTab notes={[pods()]} now={now} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(subcards()).toHaveLength(0);
    expect((screen.getByLabelText("Edit note Prep notes grok-pods") as HTMLTextAreaElement).value).toBe(PODS);
  });
});
