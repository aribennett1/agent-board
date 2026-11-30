// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardNotification } from "../src/data/types";
import { Notifications, CLEAR_PATH } from "../src/Notifications";
import { createDelivery } from "../src/delivery";
import { memoryStore, setSharedOutbox, unsettled, type OutboxStore } from "../src/outbox";
import { OutboxStrip } from "../src/OutboxStrip";

const now = new Date("2026-11-26T17:13:00.000Z");
const note = (id: number): BoardNotification => ({ id, bot: "Planner", text: `Update ${id}`, next_update: null, link: null, created_at: `2026-11-26T17:0${id}:00.000Z`, cleared_at: null });

let online = false;
let posted: { url: string; body: string }[] = [];
const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
  if (!online) throw new TypeError("network down");
  posted.push({ url: String(url), body: String(init?.body ?? "") });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
});

function setup(store: OutboxStore = memoryStore(), enabled = false) {
  const d = createDelivery({
    fetch: fetchFn as unknown as typeof fetch,
    sleep: async () => undefined,
    storage: window.localStorage,
    enabled, // the webhook is off: dismissals must not need it
    fallbackUrl: "/__ab/webhook",
    outboxStore: store,
    report: () => undefined,
  });
  setSharedOutbox(d.outbox);
  return d;
}
const click = async (el: HTMLElement) => act(async () => void fireEvent.click(el));
const xOf = (id: number) => within(document.querySelector<HTMLElement>(`[data-notice-id='${id}']`)!).getByRole("button", { name: "Clear notification" });
const shown = () => [...document.querySelectorAll<HTMLElement>("[data-notice-id]")].map((r) => r.dataset.noticeId);

beforeEach(() => {
  online = false;
  posted = [];
  fetchFn.mockClear();
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  setSharedOutbox(null);
  vi.unstubAllGlobals();
});

describe("notification dismissals through the outbox", () => {
  it("offline: the X hides the note at once and leaves one queued item; nothing is sent", async () => {
    const d = setup();
    render(<Notifications items={[note(1), note(2)]} now={now} />);
    await click(xOf(1));
    expect(shown()).toEqual(["2"]);
    const items = d.outbox.items();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "dismiss", state: "queued", payload: { ids: [1] } });
    expect(posted).toEqual([]);
  });

  it("reconnect: the flush posts the right body to the clear route (not the webhook) and the item is sent", async () => {
    const d = setup();
    render(<Notifications items={[note(1), note(2)]} now={now} />);
    await click(xOf(2));
    online = true;
    await act(async () => d.flushQueued());
    expect(posted).toEqual([{ url: CLEAR_PATH, body: JSON.stringify({ ids: [2] }) }]);
    expect(d.outbox.items()[0].state).toBe("sent");
    expect(shown()).toEqual(["1"]);
  });

  it("online: the click goes out at once", async () => {
    online = true;
    const d = setup();
    render(<Notifications items={[note(1)]} now={now} />);
    await click(xOf(1));
    await vi.waitFor(() => expect(d.outbox.items()[0]?.state).toBe("sent"));
    expect(posted).toEqual([{ url: CLEAR_PATH, body: JSON.stringify({ ids: [1] }) }]);
  });

  it("Dismiss all queues the exact visible ids as one item", async () => {
    const d = setup();
    render(<Notifications items={[note(3), note(1), note(2)]} now={now} />);
    await click(xOf(2));
    await click(screen.getByRole("button", { name: "Dismiss all" }));
    expect(screen.getByText("No notifications yet.")).toBeTruthy();
    const items = d.outbox.items();
    expect(items.map((i) => i.payload)).toEqual([{ ids: [2] }, { ids: [1, 3] }]);
    online = true;
    await act(async () => d.flushQueued());
    expect(posted.map((p) => p.body)).toEqual([JSON.stringify({ ids: [2] }), JSON.stringify({ ids: [1, 3] })]);
  });

  it("stays hidden after a reload while the dismissal is queued, and once it is sent", async () => {
    const store = memoryStore();
    const d1 = setup(store);
    const first = render(<Notifications items={[note(1), note(2)]} now={now} />);
    await click(xOf(1));
    first.unmount();
    setSharedOutbox(null);
    // A new page over the same store.
    const d2 = setup(store);
    await act(async () => d2.outbox.load());
    render(<Notifications items={[note(1), note(2)]} now={now} />);
    expect(shown()).toEqual(["2"]);
    online = true;
    await act(async () => d2.flushQueued());
    expect(d2.outbox.items()[0].state).toBe("sent");
    expect(shown()).toEqual(["2"]);
    expect(d1).toBeTruthy();
  });

  it("a rejected dismissal ends failed and the note may reappear", async () => {
    fetchFn.mockImplementationOnce(async () => new Response(JSON.stringify({ ok: false }), { status: 400 }));
    const d = setup();
    const view = render(<Notifications items={[note(1)]} now={now} />);
    await click(xOf(1));
    await vi.waitFor(() => expect(d.outbox.items()[0]?.state).toBe("failed"));
    expect(d.outbox.items()[0].kind).toBe("dismiss");
    view.unmount();
    render(<Notifications items={[note(1)]} now={now} />);
    expect(shown()).toEqual(["1"]);
  });

  it("dismissals stay out of the outbox strip", async () => {
    const d = setup();
    render(<Notifications items={[note(1)]} now={now} />);
    await click(xOf(1));
    expect(unsettled(d.outbox.items())).toEqual([]);
    const strip = render(<OutboxStrip items={d.outbox.items()} onDismiss={() => undefined} />);
    expect(strip.container.querySelector(".outbox-strip")).toBeNull();
  });

  it("without a shared outbox it falls back to the direct POST", async () => {
    online = true;
    vi.stubGlobal("fetch", fetchFn);
    render(<Notifications items={[note(1), note(2)]} now={now} />);
    await click(xOf(1));
    expect(posted).toEqual([{ url: CLEAR_PATH, body: JSON.stringify({ id: 1 }) }]);
    expect(shown()).toEqual(["2"]);
  });
});
