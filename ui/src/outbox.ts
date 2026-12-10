// One outbox for everything the owner sends: decision answers, notes/messages, review Post / Don't post, and notification dismissals.
// Each item gets a client id (crypto.randomUUID) and its click time the moment he clicks, is stored in IndexedDB so it
// survives a reload, and is sent strictly in click order, one at a time. The server applies a client id once, so a repeat
// after a lost reply is harmless. The state on each item is what the cards show: Queued, Sent, or Not delivered.

// The board's route that clears notifications; dismiss items post here, not to the webhook.
export const NOTIFICATIONS_CLEAR_PATH = "/__ab/notifications/clear";

export type OutboxKind = "answer" | "message" | "review" | "revise" | "dismiss";
// queued: waiting to go out (or being retried). sent: the server took it. closed: the server said the card is closed
// (409 card_closed; a current server delivers such an answer to the owner as a note and replies 200, but items stored
// by an earlier version keep this state until dismissed). failed: the server rejected it for another reason; it is never sent again.
export type OutboxState = "queued" | "sent" | "closed" | "failed";

export type OutboxItem = {
  /** The client id: made at click time, sent with the payload, deduped by the server. */
  id: string;
  /** Click order. Items are sent by ascending seq. */
  seq: number;
  kind: OutboxKind;
  /** What the item is about: the decision id (answer, revise), the message id, or the review key. */
  key: string;
  /** Short text for the outbox strip: the card question or the note. */
  label: string;
  payload: Record<string, unknown>;
  clicked_at: string;
  state: OutboxState;
  attempts: number;
  last_http: number | null;
  last_at: string | null;
  /** The board's own words for why it refused the item (a failed item only). Absent on items stored by an earlier version. */
  reason?: string | null;
};

export type OutboxStore = {
  all(): Promise<OutboxItem[]>;
  put(item: OutboxItem): Promise<void>;
  remove(id: string): Promise<void>;
};

/** The outbox's text for an item, as shown on the card. */
export const OUTBOX_LABEL: Record<OutboxState, string> = {
  queued: "Queued",
  sent: "Sent",
  closed: "Not delivered: card closed",
  failed: "Not delivered",
};

/** What one send attempt came to. */
export type SendOutcome =
  | { kind: "sent"; http: number | null }
  // The server said the card is closed (409 card_closed).
  | { kind: "closed"; http: number }
  // A 4xx that retrying cannot fix.
  | { kind: "rejected"; http: number | null; reason?: string | null }
  // The board never answered: stop here, so what is queued goes out later in the same order.
  | { kind: "offline" }
  // The board answered but the send did not go through (receiver down, no webhook): it stays queued for the next flush.
  | { kind: "retry"; http: number | null };

export type OutboxDeps = {
  store: OutboxStore;
  /** One attempt for one item (the caller does its own retry cycle). */
  send: (item: OutboxItem) => Promise<SendOutcome>;
  now?: () => Date;
  uuid?: () => string;
  /** Runs fn while holding the cross-tab lock. Default: Web Locks when the browser has them, else just fn. */
  lock?: (fn: () => Promise<void>) => Promise<void>;
  /** Sent items beyond this many are dropped, oldest first. */
  keepSent?: number;
};

export const KEEP_SENT = 100;

/** In-memory store: tests, and browsers without IndexedDB (items then last for the page's life only). */
export function memoryStore(initial: OutboxItem[] = []): OutboxStore {
  const m = new Map(initial.map((i) => [i.id, i]));
  return {
    all: async () => [...m.values()].map((i) => ({ ...i })),
    put: async (i) => void m.set(i.id, { ...i }),
    remove: async (id) => void m.delete(id),
  };
}

const DB_NAME = "agent-board";
const STORE_NAME = "outbox";

/** The browser's IndexedDB store, or the memory store when there is no IndexedDB. */
export function idbStore(idb: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB): OutboxStore {
  if (!idb) return memoryStore();
  let opened: Promise<IDBDatabase> | null = null;
  const db = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(DB_NAME, 1);
      req.onupgradeneeded = () => void req.result.createObjectStore(STORE_NAME, { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const d = await db();
    return new Promise<T>((resolve, reject) => {
      const tx = d.transaction(STORE_NAME, mode);
      const req = fn(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    all: () => run("readonly", (s) => s.getAll() as IDBRequest<OutboxItem[]>),
    put: (i) => run("readwrite", (s) => s.put(i)).then(() => undefined),
    remove: (id) => run("readwrite", (s) => s.delete(id)).then(() => undefined),
  };
}

const webLock = (fn: () => Promise<void>): Promise<void> =>
  typeof navigator !== "undefined" && navigator.locks ? (navigator.locks.request("agent-board-outbox", fn) as unknown as Promise<void>) : fn();

export function createOutbox(deps: OutboxDeps) {
  const now = deps.now ?? (() => new Date());
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const lock = deps.lock ?? webLock;
  const keepSent = deps.keepSent ?? KEEP_SENT;
  let items = new Map<string, OutboxItem>();
  let snapshot: readonly OutboxItem[] = [];
  let counter = 0;
  const listeners = new Set<() => void>();

  const publish = () => {
    snapshot = [...items.values()].sort((a, b) => a.seq - b.seq);
    for (const fn of listeners) fn();
  };
  // Load once; every later write goes to memory and the store together.
  let loaded: Promise<void> | null = null;
  const load = () =>
    (loaded ??= deps.store.all().then(
      (all) => {
        for (const i of all) if (!items.has(i.id)) items.set(i.id, i);
        publish();
      },
      () => undefined, // an unreadable store: the outbox works for this page only
    ));
  const save = async (item: OutboxItem) => {
    items.set(item.id, item);
    publish();
    try {
      await deps.store.put(item);
    } catch {
      // Still in memory: it goes out this session even if it could not be saved.
    }
  };

  // Click order that survives a reload and two tabs: the click time in ms, then a counter for the same millisecond.
  const nextSeq = () => now().getTime() * 1000 + (counter++ % 1000);

  async function enqueue(entry: { kind: OutboxKind; key: string; label?: string; payload: Record<string, unknown>; clicked_at?: string; id?: string }): Promise<OutboxItem> {
    await load();
    const item: OutboxItem = {
      id: entry.id ?? uuid(),
      seq: nextSeq(),
      kind: entry.kind,
      key: entry.key,
      label: entry.label ?? "",
      payload: entry.payload,
      clicked_at: entry.clicked_at ?? now().toISOString(),
      state: "queued",
      attempts: 0,
      last_http: null,
      last_at: null,
    };
    await save(item);
    return item;
  }

  let flushing: Promise<void> | null = null;

  /** Sends the queued items in order, one at a time. Calls while a flush runs share it (no double send). */
  function flush(): Promise<void> {
    if (flushing) return flushing;
    const run = (async () => {
      await load();
      await lock(async () => {
        // Another tab may have sent some while this one waited for the lock.
        try {
          for (const i of await deps.store.all()) {
            const mine = items.get(i.id);
            if (!mine || (mine.state === "queued" && i.state !== "queued")) items.set(i.id, i);
          }
          publish();
        } catch {
          // keep what is in memory
        }
        // Each item gets one try per flush; one that did not go through waits for the next flush while the rest go on.
        const tried = new Set<string>();
        for (;;) {
          const next = [...items.values()].filter((i) => i.state === "queued" && !tried.has(i.id)).sort((a, b) => a.seq - b.seq)[0];
          if (!next) break;
          tried.add(next.id);
          const out = await deps.send(next);
          const at = now().toISOString();
          const base = { ...next, attempts: next.attempts + 1, last_at: at };
          if (out.kind === "offline") {
            await save({ ...base, attempts: next.attempts });
            break;
          }
          if (out.kind === "sent") await save({ ...base, state: "sent", last_http: out.http });
          else if (out.kind === "closed") await save({ ...base, state: "closed", last_http: out.http });
          else if (out.kind === "rejected") await save({ ...base, state: "failed", last_http: out.http, reason: out.reason ?? null });
          else await save({ ...base, last_http: out.http });
        }
        await prune();
      });
    })().finally(() => {
      flushing = null;
    });
    flushing = run;
    return run;
  }

  async function prune() {
    const sent = [...items.values()].filter((i) => i.state === "sent").sort((a, b) => a.seq - b.seq);
    for (const i of sent.slice(0, Math.max(0, sent.length - keepSent))) {
      items.delete(i.id);
      try {
        await deps.store.remove(i.id);
      } catch {
        // ignored
      }
    }
    publish();
  }

  /** Forget an item (a closed or failed one he has seen). */
  async function dismiss(id: string) {
    items.delete(id);
    publish();
    try {
      await deps.store.remove(id);
    } catch {
      // ignored
    }
  }

  return {
    enqueue,
    flush,
    dismiss,
    load,
    get: (id: string) => items.get(id),
    items: () => snapshot,
    subscribe: (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn)),
  };
}

export type Outbox = ReturnType<typeof createOutbox>;

/** The page's outbox, shared by the delivery code and the cards. */
let shared: Outbox | null = null;
const sharedListeners = new Set<() => void>();
let sharedSnapshot: readonly OutboxItem[] = [];

export function setSharedOutbox(box: Outbox | null) {
  shared = box;
  sharedSnapshot = box?.items() ?? [];
  for (const fn of sharedListeners) fn();
  box?.subscribe(() => {
    if (shared !== box) return;
    sharedSnapshot = box.items();
    for (const fn of sharedListeners) fn();
  });
  void box?.load();
}
export const getSharedOutbox = () => shared;

/** For the useOutboxItems hook (ui/src/useOutboxItems.ts): subscribe to the shared outbox and read its items. No React here. */
export const subscribeShared = (fn: () => void) => (sharedListeners.add(fn), () => void sharedListeners.delete(fn));
export const getSharedSnapshot = (): readonly OutboxItem[] => sharedSnapshot;

/** The newest outbox item for a key (decision id, message id, review key), if any. */
export function latestFor(items: readonly OutboxItem[], key: string, kinds?: OutboxKind[]): OutboxItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].key === key && (!kinds || kinds.includes(items[i].kind))) return items[i];
  return undefined;
}

/** Items the owner still needs to see: waiting to go out, or not delivered. Dismissals are not cards; they only hide notifications. */
export const unsettled = (items: readonly OutboxItem[]) => items.filter((i) => i.state !== "sent" && i.kind !== "dismiss");

/** Notification ids the owner dismissed that the board may not show as cleared yet: dismiss items that are queued or sent. */
export function dismissedIds(items: readonly OutboxItem[]): Set<number> {
  const out = new Set<number>();
  for (const i of items) {
    if (i.kind !== "dismiss" || (i.state !== "queued" && i.state !== "sent")) continue;
    const ids = (i.payload as { ids?: unknown }).ids;
    if (Array.isArray(ids)) for (const n of ids) if (typeof n === "number") out.add(n);
  }
  return out;
}

/** What the card and strip say for an item. Queued after a counted attempt (offline tries do not count) means the board replied but the
 * receiver did not take it: that is not "waiting for the network", so it reads as a failed delivery that will retry. */
export const outboxLabel = (item: Pick<OutboxItem, "state" | "attempts">): string =>
  item.state === "queued" && item.attempts > 0 ? "Not delivered, will retry" : OUTBOX_LABEL[item.state];

/** One plain line under a refused item: the board's reason, then what to do. Null for anything not refused. */
export function outboxNote(item: Pick<OutboxItem, "state" | "kind" | "reason">): string | null {
  if (item.state !== "failed") return null;
  const why = (item.reason ?? "").trim().replace(/[.\s]+$/, "");
  const todo = item.kind === "answer" ? "Tap the card's button again, or Dismiss this." : "Send it again, or Dismiss this.";
  return `${why || "The board did not accept it"}. ${todo}`;
}
