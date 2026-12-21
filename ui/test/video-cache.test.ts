import { describe, expect, it } from "vitest";
import {
  createTaskQueue,
  createVideoCache,
  memoryStore,
  openCardVideos,
  planEviction,
  VIDEO_CACHE_CAP_BYTES,
  type CachedVideo,
} from "../src/videoCache";

const MB = 1024 * 1024;
const blob = (n: number) => new Blob([new Uint8Array(n)]);
const entry = (url: string, size: number, lastAccessedAt: number): CachedVideo => ({
  url, blob: blob(0), size, cardId: url, cachedAt: 0, lastAccessedAt,
});

describe("video cache eviction", () => {
  it("removes videos whose card is no longer open", () => {
    const drop = planEviction(
      [entry("/replies/a.mp4", MB, 1), entry("/replies/b.mp4", MB, 2), entry("/replies/c.mp4", MB, 3)],
      new Set(["/replies/b.mp4"]),
    );
    expect(drop.sort()).toEqual(["/replies/a.mp4", "/replies/c.mp4"]);
  });

  it("enforces the 200 MB LRU cap by dropping the least recently used first", () => {
    expect(VIDEO_CACHE_CAP_BYTES).toBe(200 * MB);
    const entries = [
      entry("/replies/old.mp4", 90 * MB, 1),
      entry("/replies/mid.mp4", 90 * MB, 5),
      entry("/replies/new.mp4", 90 * MB, 9),
    ];
    const open = new Set(entries.map((e) => e.url));
    expect(planEviction(entries, open)).toEqual(["/replies/old.mp4"]);
    expect(planEviction(entries, open, 100 * MB)).toEqual(["/replies/old.mp4", "/replies/mid.mp4"]);
  });

  it("collects only board mp4s of open cards, once each", () => {
    expect(
      openCardVideos(
        [{ id: "a", video: "/replies/a.mp4" }, { id: "b" }, { id: "c", video: "https://x.test/c.mp4" }, { id: "d", video: "/replies/a.mp4" }],
        [{ url: "/replies/t.mp4", cardId: "k" }],
      ),
    ).toEqual([{ url: "/replies/a.mp4", cardId: "a" }, { url: "/replies/t.mp4", cardId: "k" }]);
  });
});

describe("pre-fetch queue", () => {
  it("runs at most 2 at a time and never queues the same url twice", async () => {
    const q = createTaskQueue(2);
    let running = 0;
    let peak = 0;
    const started: string[] = [];
    const task = (k: string) => async () => {
      started.push(k);
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
    };
    for (const k of ["a", "b", "c", "d", "e"]) expect(q.add(k, task(k))).toBe(true);
    expect(q.add("c", task("c"))).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(peak).toBe(2);
    expect(started.sort()).toEqual(["a", "b", "c", "d", "e"]);
  });
});

describe("video cache sync", () => {
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it("pre-fetches open card videos, skips cached ones, evicts closed cards, and retries failures later", async () => {
    const store = memoryStore([entry("/replies/closed.mp4", 10, 1)]);
    const calls: string[] = [];
    let fail = true;
    const cache = createVideoCache({
      store,
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === "/replies/flaky.mp4" && fail) throw new Error("offline");
        return new Response(blob(100), { status: 200 });
      },
    });
    await cache.sync([{ url: "/replies/a.mp4", cardId: "a" }, { url: "/replies/flaky.mp4", cardId: "f" }]);
    await tick();
    expect((await store.list()).map((e) => e.url)).toEqual(["/replies/a.mp4"]);
    expect(await cache.getBlob("/replies/a.mp4")).not.toBeNull();
    expect(await cache.getBlob("/replies/closed.mp4")).toBeNull();

    fail = false;
    await cache.sync([{ url: "/replies/a.mp4", cardId: "a" }, { url: "/replies/flaky.mp4", cardId: "f" }]);
    await tick();
    expect(await cache.getBlob("/replies/flaky.mp4")).not.toBeNull();
    expect(calls.filter((c) => c === "/replies/a.mp4")).toHaveLength(1);
  });

  it("does nothing and never throws when IndexedDB is unavailable", async () => {
    const cache = createVideoCache({ store: null });
    await cache.sync([{ url: "/replies/a.mp4", cardId: "a" }]);
    expect(await cache.getBlob("/replies/a.mp4")).toBeNull();
  });
});
