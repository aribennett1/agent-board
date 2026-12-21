import { useEffect, useState } from "react";
// IndexedDB disk pre-cache for open card videos (Eric, Dec 21 2026). Planner's videos are saved as Blobs in the
// browser's own disk storage (IndexedDB), not in RAM and not in localStorage, so they play and scrub instantly even
// while the board server is offline. Pure frontend: videos are read from the same /replies/*.mp4 URLs as before.
//
// - Background pre-fetch: whenever the board loads or updates, the videos of the open cards are fetched, 2 at a time.
// - Playback: a mounted <video> gets an object URL for its cached Blob, revoked when it unmounts or changes.
// - Eviction: videos whose card is no longer open are deleted; a 200 MB LRU cap keeps the rest bounded.

export const VIDEO_DB_NAME = "action-board-video-cache";
export const VIDEO_STORE = "videos";
export const VIDEO_CACHE_CAP_BYTES = 200 * 1024 * 1024;
export const VIDEO_PREFETCH_CONCURRENCY = 2;
const CARD_VIDEO = /^\/replies\/[\w.-]+\.mp4$/i;

export type CachedVideo = {
  url: string;
  blob: Blob;
  size: number;
  cardId: string;
  cachedAt: number;
  lastAccessedAt: number;
};

/** An open card's video: its URL and the card it belongs to. */
export type OpenVideo = { url: string; cardId: string };

// ---------- pure logic (unit-tested) ----------

/** The videos of the cards still on his turn, de-duplicated by URL. */
export function openCardVideos(
  decisions: ReadonlyArray<{ id: string; video?: string }>,
  threadVideos: ReadonlyArray<{ url?: string; cardId: string }> = [],
): OpenVideo[] {
  const seen = new Set<string>();
  const out: OpenVideo[] = [];
  for (const v of [...decisions.map((d) => ({ url: d.video, cardId: d.id })), ...threadVideos]) {
    if (typeof v.url !== "string" || !CARD_VIDEO.test(v.url) || seen.has(v.url)) continue;
    seen.add(v.url);
    out.push({ url: v.url, cardId: v.cardId });
  }
  return out;
}

/** URLs to delete: those whose card is no longer open, then the least recently used while over the cap. */
export function planEviction(
  entries: ReadonlyArray<Pick<CachedVideo, "url" | "size" | "lastAccessedAt">>,
  openUrls: ReadonlySet<string>,
  capBytes = VIDEO_CACHE_CAP_BYTES,
): string[] {
  const drop: string[] = [];
  const keep = entries.filter((e) => {
    if (openUrls.has(e.url)) return true;
    drop.push(e.url);
    return false;
  });
  let total = keep.reduce((n, e) => n + e.size, 0);
  const lru = [...keep].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
  for (const e of lru) {
    if (total <= capBytes) break;
    drop.push(e.url);
    total -= e.size;
  }
  return drop;
}

/** A queue that runs at most limit tasks at once; a key already queued or running is not added twice. */
export function createTaskQueue(limit = VIDEO_PREFETCH_CONCURRENCY) {
  const pending: { key: string; run: () => Promise<void> }[] = [];
  const active = new Set<string>();
  let peak = 0;
  const pump = () => {
    while (active.size < limit && pending.length > 0) {
      const t = pending.shift()!;
      active.add(t.key);
      peak = Math.max(peak, active.size);
      void t.run().catch(() => undefined).finally(() => {
        active.delete(t.key);
        pump();
      });
    }
  };
  return {
    add(key: string, run: () => Promise<void>): boolean {
      if (active.has(key) || pending.some((t) => t.key === key)) return false;
      pending.push({ key, run });
      pump();
      return true;
    },
    has: (key: string) => active.has(key) || pending.some((t) => t.key === key),
    stats: () => ({ active: active.size, pending: pending.length, peak }),
  };
}

// ---------- IndexedDB ----------

export interface VideoStore {
  get(url: string): Promise<CachedVideo | undefined>;
  list(): Promise<CachedVideo[]>;
  put(v: CachedVideo): Promise<void>;
  delete(url: string): Promise<void>;
}

const req = <T,>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

export function indexedDbStore(idb: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB): VideoStore | null {
  if (!idb) return null;
  let dbp: Promise<IDBDatabase> | null = null;
  const db = () =>
    (dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
      const open = idb.open(VIDEO_DB_NAME, 1);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(VIDEO_STORE)) open.result.createObjectStore(VIDEO_STORE, { keyPath: "url" });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error("blocked"));
    }).catch((e) => {
      dbp = null;
      throw e;
    }));
  const tx = async <T,>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    req(fn((await db()).transaction(VIDEO_STORE, mode).objectStore(VIDEO_STORE)));
  return {
    get: (url) => tx("readonly", (s) => s.get(url) as IDBRequest<CachedVideo | undefined>),
    list: () => tx("readonly", (s) => s.getAll() as IDBRequest<CachedVideo[]>),
    put: async (v) => void (await tx("readwrite", (s) => s.put(v))),
    delete: async (url) => void (await tx("readwrite", (s) => s.delete(url))),
  };
}

/** In-memory store, for tests and as a harmless stand-in when IndexedDB is missing (nothing persists, nothing breaks). */
export function memoryStore(seed: CachedVideo[] = []): VideoStore {
  const m = new Map(seed.map((v) => [v.url, v]));
  return {
    get: async (url) => m.get(url),
    list: async () => [...m.values()],
    put: async (v) => void m.set(v.url, v),
    delete: async (url) => void m.delete(url),
  };
}

type Listener = (url: string) => void;

export function createVideoCache(opts: {
  store: VideoStore | null;
  fetchImpl?: (url: string) => Promise<Response>;
  capBytes?: number;
  concurrency?: number;
  now?: () => number;
}) {
  const store = opts.store;
  const queue = createTaskQueue(opts.concurrency ?? VIDEO_PREFETCH_CONCURRENCY);
  const listeners = new Set<Listener>();
  const now = opts.now ?? (() => Date.now());
  const cap = opts.capBytes ?? VIDEO_CACHE_CAP_BYTES;
  let openUrls = new Set<string>();

  const fetchVideo = async (v: OpenVideo) => {
    if (!store) return;
    try {
      if (await store.get(v.url)) return;
      const f = opts.fetchImpl ?? ((u: string) => fetch(u));
      const res = await f(v.url);
      if (!res.ok) return;
      const blob = await res.blob();
      if (blob.size === 0) return;
      const t = now();
      await store.put({ url: v.url, blob, size: blob.size, cardId: v.cardId, cachedAt: t, lastAccessedAt: t });
      for (const l of listeners) l(v.url);
      await evict();
    } catch {
      // Offline or storage refused: try again on the next board refresh.
    }
  };

  const evict = async () => {
    if (!store) return;
    try {
      const all = await store.list();
      for (const url of planEviction(all, openUrls, cap)) await store.delete(url);
    } catch {
      // ignore
    }
  };

  return {
    /** Board loaded or updated: remember which videos are open, drop closed ones, pre-fetch missing ones. */
    async sync(open: OpenVideo[]) {
      if (!store) return;
      openUrls = new Set(open.map((v) => v.url));
      await evict();
      let cached = new Set<string>();
      try {
        cached = new Set((await store.list()).map((e) => e.url));
      } catch {
        return;
      }
      for (const v of open) if (!cached.has(v.url)) queue.add(v.url, () => fetchVideo(v));
    },
    /** The cached Blob for a URL (marks it recently used), or null. */
    async getBlob(url: string): Promise<Blob | null> {
      if (!store) return null;
      try {
        const hit = await store.get(url);
        if (!hit) return null;
        void store.put({ ...hit, lastAccessedAt: now() }).catch(() => undefined);
        return hit.blob;
      } catch {
        return null;
      }
    },
    onCached(fn: Listener) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    queueStats: () => queue.stats(),
    store,
  };
}

export type VideoCache = ReturnType<typeof createVideoCache>;

let shared: VideoCache | null = null;
export function videoCache(): VideoCache {
  return (shared ??= createVideoCache({ store: indexedDbStore() }));
}

/**
 * The src a <video> should use: an object URL of the cached Blob when the video is on disk, else the normal URL.
 * Switches to the cached copy only if it lands before playback starts, so a video being watched never restarts.
 * The object URL is revoked when the video unmounts or its source changes, so no Blob stays pinned in RAM.
 */
export function useCachedVideoSrc(src: string, el: () => HTMLVideoElement | null, cache: VideoCache = videoCache()): string {
  const [local, setLocal] = useState<{ src: string; url: string } | null>(null);
  useEffect(() => {
    let gone = false;
    let made: string | null = null;
    const use = (blob: Blob) => {
      if (gone || made || typeof URL.createObjectURL !== "function") return;
      made = URL.createObjectURL(blob);
      setLocal({ src, url: made });
    };
    void cache.getBlob(src).then((blob) => {
      if (blob) use(blob);
    });
    const off = cache.onCached((url) => {
      if (url !== src || made) return;
      const v = el();
      if (v && (!v.paused || v.currentTime > 0)) return; // watching it: keep streaming, use disk next time
      void cache.getBlob(src).then((blob) => {
        if (blob) use(blob);
      });
    });
    return () => {
      gone = true;
      off();
      if (made) URL.revokeObjectURL(made);
      setLocal(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, cache]);
  return local && local.src === src ? local.url : src;
}
