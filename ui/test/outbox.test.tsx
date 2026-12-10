// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createDelivery, FALLBACK_PATH, QUEUE_KEY } from "../src/delivery";
import { messageStatusText } from "../src/MessageAssistant";
import { buildPayload } from "../src/delivery";
import { createOutbox, latestFor, memoryStore, outboxNote, OUTBOX_LABEL, unsettled, type OutboxItem, type SendOutcome } from "../src/outbox";
import { OutboxStrip } from "../src/OutboxStrip";

afterEach(cleanup);

const T0 = new Date("2026-11-10T12:00:00.000Z");
let clock = T0.getTime();
const tick = () => new Date((clock += 1000));
const ids = (() => { let n = 0; return () => `id-${++n}`; })();

function box(send: (i: OutboxItem) => Promise<SendOutcome>, store = memoryStore()) {
  return createOutbox({ store, send, now: tick, uuid: ids, lock: (fn) => fn() });
}
const entry = (key: string, kind: "answer" | "message" | "review" | "revise" = "answer") => ({ kind, key, label: key, payload: { key } });

describe("outbox ordering and dedupe", () => {
  it("gives every click its own client id and click time, and sends strictly in click order, one at a time", async () => {
    const order: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const o = box(async (i) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 1));
      order.push(i.key);
      running--;
      return { kind: "sent", http: 200 };
    });
    const a = await o.enqueue(entry("a"));
    const b = await o.enqueue(entry("b", "message"));
    const c = await o.enqueue(entry("c", "review"));
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(a.clicked_at < b.clicked_at && b.clicked_at < c.clicked_at).toBe(true);
    await o.flush();
    expect(order).toEqual(["a", "b", "c"]);
    expect(maxRunning).toBe(1);
    expect(o.items().map((i) => i.state)).toEqual(["sent", "sent", "sent"]);
  });

  it("concurrent flushes share one run: nothing is sent twice", async () => {
    const sent: string[] = [];
    const o = box(async (i) => (sent.push(i.key), { kind: "sent", http: 200 }));
    await o.enqueue(entry("a"));
    await o.enqueue(entry("b"));
    await Promise.all([o.flush(), o.flush(), o.flush()]);
    await o.flush();
    expect(sent).toEqual(["a", "b"]);
  });

  it("an item added while a flush runs is sent by that same flush, after the earlier ones", async () => {
    const sent: string[] = [];
    let o!: ReturnType<typeof box>;
    o = box(async (i) => {
      sent.push(i.key);
      if (i.key === "a") await o.enqueue(entry("late"));
      return { kind: "sent", http: 200 };
    });
    await o.enqueue(entry("a"));
    await o.flush();
    expect(sent).toEqual(["a", "late"]);
  });

  it("offline stops the flush and keeps every item queued in order; the next flush sends them", async () => {
    let up = false;
    const sent: string[] = [];
    const o = box(async (i) => (up ? (sent.push(i.key), { kind: "sent", http: 200 }) : { kind: "offline" }));
    await o.enqueue(entry("a"));
    await o.enqueue(entry("b"));
    await o.flush();
    expect(o.items().map((i) => [i.key, i.state, i.attempts])).toEqual([["a", "queued", 0], ["b", "queued", 0]]);
    up = true;
    await o.flush();
    expect(sent).toEqual(["a", "b"]);
  });

  it("maps outcomes to states: sent, closed, failed, and a retry stays queued while the others go on", async () => {
    const out: Record<string, SendOutcome> = {
      ok: { kind: "sent", http: 200 },
      shut: { kind: "closed", http: 409 },
      bad: { kind: "rejected", http: 400 },
      later: { kind: "retry", http: 502 },
    };
    const o = box(async (i) => out[i.key]);
    for (const k of Object.keys(out)) await o.enqueue(entry(k));
    await o.flush();
    expect(Object.fromEntries(o.items().map((i) => [i.key, i.state]))).toEqual({ ok: "sent", shut: "closed", bad: "failed", later: "queued" });
    expect(Object.fromEntries(OUTBOX_LABEL ? Object.entries(OUTBOX_LABEL) : [])).toEqual({ queued: "Queued", sent: "Sent", closed: "Not delivered: card closed", failed: "Not delivered" });
    expect(unsettled(o.items()).map((i) => i.key)).toEqual(["shut", "bad", "later"]);
    expect(latestFor(o.items(), "shut")?.state).toBe("closed");
  });

  it("survives a reload: a new outbox on the same store sends what was queued, with the same id and click time", async () => {
    const store = memoryStore();
    const first = box(async () => ({ kind: "offline" }), store);
    const item = await first.enqueue(entry("a"));
    const seen: OutboxItem[] = [];
    const second = box(async (i) => (seen.push(i), { kind: "sent", http: 200 }), store);
    await second.flush();
    expect(seen.map((i) => [i.id, i.clicked_at])).toEqual([[item.id, item.clicked_at]]);
  });

  it("an unreadable store still sends this session's items", async () => {
    const broken = { all: async () => { throw new Error("blocked"); }, put: async () => { throw new Error("blocked"); }, remove: async () => undefined };
    const sent: string[] = [];
    const o = box(async (i) => (sent.push(i.key), { kind: "sent", http: 200 }), broken);
    await o.enqueue(entry("a"));
    await o.flush();
    expect(sent).toEqual(["a"]);
  });
});

describe("delivery through the outbox", () => {
  const decision = { id: "d1", card_ref: null, question: "Merge?", what_happens_after: "x", options: [{ id: "yes", label: "Yes" }], created_at: "2026-11-10T09:00:00.000Z" };
  function setup(reply: (n: number, id: string) => Response | "offline") {
    const mem = new Map<string, string>();
    const seen: { id: string; body: any }[] = [];
    const delivery = createDelivery({
      fetch: (async (_u: string, init: { body: string; headers: Record<string, string> }) => {
        const r = reply(seen.length, init.headers["X-Client-Id"]);
        if (r === "offline") throw new TypeError("Failed to fetch");
        seen.push({ id: init.headers["X-Client-Id"], body: JSON.parse(init.body) });
        return r;
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) },
      outboxStore: memoryStore(),
      fallbackUrl: FALLBACK_PATH,
      report: () => undefined,
      now: () => T0,
    });
    return { delivery, seen, mem };
  }
  const ok = () => new Response(JSON.stringify({ status: 200 }), { status: 200 });

  it("an answer made offline is Queued with its click time, then Sent once on reconnect, with the same client id", async () => {
    let up = false;
    const t = setup(() => (up ? ok() : "offline"));
    await t.delivery.answer(buildPayload(decision, "yes", T0));
    expect(t.delivery.outbox.items()).toMatchObject([{ kind: "answer", key: "d1", state: "queued", clicked_at: T0.toISOString() }]);
    const id = t.delivery.outbox.items()[0].id;
    up = true;
    await Promise.all([t.delivery.flushQueued(), t.delivery.deliverPendingMessages()]);
    await t.delivery.flushQueued();
    expect(t.seen.map((s) => s.id)).toEqual([id]);
    expect(t.seen[0].body.answered_at).toBe(T0.toISOString()); // the original click time, not the send time
    expect(t.delivery.outbox.items()[0].state).toBe("sent");
  });

  it("a 409 card_closed answer is Not delivered: card closed, never retried, and dismissing it frees the card", async () => {
    const t = setup(() => new Response(JSON.stringify({ error: "card_closed" }), { status: 409 }));
    await t.delivery.answer(buildPayload(decision, "yes", T0));
    const item = t.delivery.outbox.items()[0];
    expect(item.state).toBe("closed");
    expect(OUTBOX_LABEL[item.state]).toBe("Not delivered: card closed");
    await t.delivery.flushQueued();
    await t.delivery.deliver("d1");
    expect(t.seen).toHaveLength(1);
    await t.delivery.dismiss(item.id);
    expect(t.delivery.outbox.items()).toEqual([]);
    expect(JSON.parse(t.mem.get("action-board:app-answers")!)).toEqual({});
  });

  it("a refused answer keeps the board's reason, and the strip says it with what to do instead of a bare Not delivered", async () => {
    const t = setup(() => new Response(JSON.stringify({ status: null, error: "github_send_failed", message: "GitHub refused it: line moved" }), { status: 422 }));
    await t.delivery.answer(buildPayload(decision, "yes", T0));
    const item = t.delivery.outbox.items()[0];
    expect(item.state).toBe("failed");
    expect(item.reason).toBe("GitHub refused it: line moved");
    render(<OutboxStrip items={[item]} onDismiss={() => undefined} />);
    expect(screen.getByText("GitHub refused it: line moved. Tap the card's button again, or Dismiss this.")).toBeTruthy();
  });

  it("a refusal with no stated reason still says what to do", () => {
    expect(outboxNote({ state: "failed", kind: "answer", reason: null })).toBe("The board did not accept it. Tap the card's button again, or Dismiss this.");
    expect(outboxNote({ state: "queued", kind: "answer", reason: null })).toBeNull();
  });

  it("moves the old localStorage review queue into the outbox, once", async () => {
    const t = setup(() => ok());
    const payload = { event: "review.answer", decision_id: "review:app#1:c1", repo: "app", pr: 1, comment_id: "c1", action: "skip", answered_at: "2026-11-09T10:00:00.000Z" };
    t.mem.set(QUEUE_KEY, JSON.stringify([{ client_id: "old", payload }]));
    await t.delivery.flushQueued();
    await t.delivery.flushQueued();
    expect(t.seen.map((s) => s.body.answered_at)).toEqual(["2026-11-09T10:00:00.000Z"]);
    expect(t.mem.get(QUEUE_KEY)).toBe("[]");
  });

  it("a note shows the outbox state on its line", () => {
    const rec = { payload: { sent_at: T0.toISOString() }, status: "pending", attempts: 1, last_http: null, last_at: null } as any;
    expect(messageStatusText(rec, true, true)).toBe("Queued");
    expect(messageStatusText(rec, true, false, { state: "closed" })).toBe("Not delivered: card closed");
  });
});

describe("outbox strip", () => {
  const item = (state: OutboxItem["state"], label: string): OutboxItem => ({ id: label, seq: 1, kind: "answer", key: label, label, payload: {}, clicked_at: "x", state, attempts: 0, last_http: null, last_at: null });

  it("lists what is queued or not delivered, with its state, and hides what was Sent", () => {
    render(<OutboxStrip items={[item("queued", "Merge it?"), item("closed", "Ship it?"), item("sent", "Done one")]} onDismiss={() => undefined} />);
    expect(screen.getByText("Merge it?")).toBeTruthy();
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.getByText("Not delivered: card closed")).toBeTruthy();
    expect(screen.queryByText("Done one")).toBeNull();
    expect(screen.getAllByText("Dismiss")).toHaveLength(1); // only the one that will never go out
  });

  it("renders nothing when everything was sent", () => {
    const { container } = render(<OutboxStrip items={[item("sent", "a")]} onDismiss={() => undefined} />);
    expect(container.textContent).toBe("");
  });
});
