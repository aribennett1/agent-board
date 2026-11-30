// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../src/data/types";
import { createDelivery, deliveryMarker, FALLBACK_PATH, loadAnswers, buildPayload, type ReviewPayload } from "../src/delivery";
import { memoryStore, outboxLabel } from "../src/outbox";
import { OfflineBanner } from "../src/OfflineBanner";
import { bannerText, clockET, markReachable, resetOffline, RETRY_MS, SAVED_KEY } from "../src/offline";
import { BOARD_PATH, resetLiveFeed, useLiveBoard } from "../src/useLiveBoard";

const decision = (id: string) => ({ id, card_ref: null, question: `Question ${id}?`, what_happens_after: "x", options: [{ id: "yes", label: "Yes" }], created_at: "2026-11-10T09:00:00.000Z" });
const board = (...ids: string[]): Board => ({ updated_at: "2026-11-10T09:00:00.000Z", decisions: ids.map(decision), glance: { waiting: [], tickets: [] } });
const H = (n: number) => n.toString(16).padStart(64, "0");

function Probe() {
  const b = useLiveBoard(board());
  return (
    <>
      <OfflineBanner />
      <ul>{b.decisions.map((d) => <li key={d.id}>{d.id}</li>)}</ul>
    </>
  );
}
const ids = () => [...document.querySelectorAll("li")].map((l) => l.textContent);
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("saved copy and banner", () => {
  let up = false;
  let served = board("live");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-10T18:00:00.000Z"));
    window.localStorage.clear();
    resetOffline();
    resetLiveFeed();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!up) throw new TypeError("Failed to fetch");
      if (String(url).startsWith("/api/version")) return new Response(JSON.stringify({ version: H(1) }), { status: 200 });
      if (url === BOARD_PATH) return new Response(JSON.stringify(served), { status: 200 });
      throw new Error("unexpected " + url);
    }));
  });
  afterEach(() => {
    cleanup();
    resetLiveFeed();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders the saved board with the offline banner, and drops it on recovery", async () => {
    window.localStorage.setItem(SAVED_KEY, JSON.stringify({ board: board("saved"), project: null }));
    up = false;
    render(<Probe />);
    await advance(0);
    expect(ids()).toEqual(["saved"]);
    expect(screen.getByRole("alert").textContent).toBe("Board offline, retrying"); // never reached the server on this page: no time to show

    up = true;
    await advance(RETRY_MS);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(ids()).toEqual(["live"]);
    expect(JSON.parse(window.localStorage.getItem(SAVED_KEY)!).board.decisions[0].id).toBe("live"); // saved copy follows
  });

  it("names the last time the server answered, in ET", async () => {
    up = true;
    render(<Probe />);
    await advance(0);
    expect(ids()).toEqual(["live"]);
    up = false;
    await advance(10_000);
    expect(screen.getByRole("alert").textContent).toBe("Board offline, last seen 1:00 PM ET, retrying");
  });

  it("retries every 20 seconds while down", async () => {
    render(<Probe />);
    await advance(0);
    const calls = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    const c0 = calls();
    await advance(19_999);
    expect(calls()).toBe(c0);
    await advance(1);
    expect(calls()).toBe(c0 + 1);
    await advance(20_000);
    expect(calls()).toBe(c0 + 2);
    await advance(20_000);
    expect(calls()).toBe(c0 + 3);
  });

  it("retries at once when the window gets focus or the browser comes online", async () => {
    render(<Probe />);
    await advance(0);
    const calls = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    const c0 = calls();
    window.dispatchEvent(new Event("focus"));
    await advance(0);
    expect(calls()).toBe(c0 + 1);
    window.dispatchEvent(new Event("online"));
    await advance(0);
    expect(calls()).toBe(c0 + 2);
  });
});

describe("banner text", () => {
  it("writes the time in New York as ET, winter and summer", () => {
    expect(clockET("2026-11-10T21:12:00.000Z")).toBe("4:12 PM ET");
    expect(clockET("2026-07-10T20:12:00.000Z")).toBe("4:12 PM ET");
    expect(bannerText("2026-11-10T21:12:00.000Z")).toBe("Board offline, last seen 4:12 PM ET, retrying");
    expect(bannerText(null)).toBe("Board offline, retrying");
  });

  it("shows only while offline, with no wake button", () => {
    resetOffline();
    const { container } = render(<OfflineBanner />);
    expect(container.textContent).toBe("");
    act(() => markReachable(false));
    expect(screen.getByRole("alert").textContent).toBe("Board offline, retrying");
    expect(document.querySelector("a, button")).toBeNull();
    cleanup();
  });
});

describe("review answers through the outbox", () => {
  const review = (n: number): ReviewPayload => ({ event: "review.answer", decision_id: `review:app#${n}:c1`, repo: "app", pr: n, comment_id: "c1", action: "skip", answered_at: `2026-11-10T1${n}:00:00.000Z` });
  function setup() {
    const mem = new Map<string, string>();
    const sent: { body: any; id: string }[] = [];
    let mode: "offline" | "ok" | "reject" | "closed" = "offline";
    const delivery = createDelivery({
      fetch: (async (_u: string, init: { body: string; headers: Record<string, string> }) => {
        if (mode === "offline") throw new TypeError("Failed to fetch");
        sent.push({ body: JSON.parse(init.body), id: init.headers["X-Client-Id"] });
        if (mode === "closed") return new Response(JSON.stringify({ error: "card_closed" }), { status: 409 });
        return new Response(JSON.stringify({ status: mode === "ok" ? 200 : 400 }), { status: 200 });
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) },
      outboxStore: memoryStore(),
      fallbackUrl: FALLBACK_PATH,
      report: () => undefined,
    });
    return { delivery, sent, set: (m: typeof mode) => (mode = m) };
  }

  it("queues while offline with its original timestamp, flushes in order once, with one client id each", async () => {
    const t = setup();
    const r1 = await t.delivery.review(review(1));
    await t.delivery.review(review(2));
    expect(r1).toMatchObject({ ok: false, queued: true });
    expect(t.sent).toEqual([]);
    expect(t.delivery.outbox.items().map((i) => [i.state, i.clicked_at])).toEqual([["queued", "2026-11-10T11:00:00.000Z"], ["queued", "2026-11-10T12:00:00.000Z"]]);

    t.set("ok");
    await Promise.all([t.delivery.flushQueued(), t.delivery.flushQueued()]); // a second flush at the same time sends nothing extra
    expect(t.sent.map((p) => [p.body.pr, p.body.answered_at])).toEqual([[1, "2026-11-10T11:00:00.000Z"], [2, "2026-11-10T12:00:00.000Z"]]);
    expect(new Set(t.sent.map((p) => p.id)).size).toBe(2);
    expect(t.delivery.outbox.items().map((i) => i.state)).toEqual(["sent", "sent"]);
    await t.delivery.flushQueued();
    expect(t.sent).toHaveLength(2);
  });

  it("keeps everything queued while still offline", async () => {
    const t = setup();
    await t.delivery.review(review(1));
    await t.delivery.flushQueued();
    expect(t.delivery.outbox.items().map((i) => i.state)).toEqual(["queued"]);
  });

  it("a 4xx rejection ends as failed, is tried once, and never resent", async () => {
    const t = setup();
    await t.delivery.review(review(1));
    t.set("reject");
    await t.delivery.flushQueued();
    expect(t.delivery.outbox.items()[0]).toMatchObject({ state: "failed", last_http: 400 });
    expect(t.sent).toHaveLength(1);
    t.set("ok");
    await t.delivery.flushQueued();
    expect(t.sent).toHaveLength(1);
  });

  it("409 card_closed becomes Not delivered: card closed, and is not resent", async () => {
    const t = setup();
    await t.delivery.review(review(1));
    t.set("closed");
    await t.delivery.flushQueued();
    expect(t.delivery.outbox.items()[0]).toMatchObject({ state: "closed", last_http: 409 });
    t.set("ok");
    await t.delivery.flushQueued();
    expect(t.sent).toHaveLength(1);
  });
});

describe("an answer given offline", () => {
  const dec = { ...decision("d1"), options: [{ id: "yes", label: "Yes" }] } as any;
  function setup(reply: () => Response) {
    const mem = new Map<string, string>();
    let down = true;
    const delivery = createDelivery({
      fetch: (async () => {
        if (down) throw new TypeError("Failed to fetch");
        return reply();
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) },
      outboxStore: memoryStore(),
      fallbackUrl: FALLBACK_PATH,
      report: () => undefined,
    });
    const marker = () => deliveryMarker(loadAnswers({ getItem: (k) => mem.get(k) ?? null, setItem: () => undefined }), true, false);
    return { delivery, marker, up: () => (down = false) };
  }

  it("after reconnect the outbox item is Sent and the header marker is gone", async () => {
    const t = setup(() => new Response(JSON.stringify({ status: 200 }), { status: 200 }));
    await t.delivery.answer(buildPayload(dec, "yes", new Date("2026-11-10T18:00:00Z")));
    expect(t.delivery.outbox.items().map((i) => i.state)).toEqual(["queued"]);
    t.up();
    await t.delivery.flushQueued();
    expect(t.delivery.outbox.items().map((i) => i.state)).toEqual(["sent"]);
    expect(t.marker()).toBeNull();
  });

  it("when the board took it but the receiver did not, strip and marker agree: not delivered", async () => {
    const t = setup(() => new Response(JSON.stringify({ status: null }), { status: 502 }));
    await t.delivery.answer(buildPayload(dec, "yes", new Date("2026-11-10T18:00:00Z")));
    t.up();
    await t.delivery.flushQueued();
    const item = t.delivery.outbox.items()[0];
    expect(t.marker()).toBe("1 answer not delivered");
    expect(item.state).toBe("queued");
    expect(outboxLabel(item)).toBe("Not delivered, will retry");
  });
});

describe("banner offset", () => {
  it("pushes the page down while the banner shows and removes the offset after", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    resetOffline();
    render(<OfflineBanner />);
    expect(document.body.classList.contains("has-offline-banner")).toBe(false);
    act(() => markReachable(false));
    expect(document.body.classList.contains("has-offline-banner")).toBe(true);
    act(() => markReachable(true));
    expect(document.body.classList.contains("has-offline-banner")).toBe(false);
    cleanup();
    vi.useRealTimers();
  });
});
