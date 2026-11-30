// Offline support. Two caches, both named with VERSION (bump it when this file's rules change):
//  - the app shell: index.html plus the built assets index.html names, filled at install and kept fresh as pages load;
//  - the last good GET /api/* answers (GET, ok, not 206).
// Network first. When a cached copy exists the network gets 6 seconds, then the fetch is aborted and the copy is served.
// /api/version is never cached (it is how the page notices the server is back, or has a new build), and /__ab, /replies,
// /webhooks and anything that is not a GET never touch the cache. A failed cache write never breaks a live response.
const VERSION = "v2";
const SHELL = `agent-board-shell-${VERSION}`;
const API_CACHE = `agent-board-api-${VERSION}`;
const TIMEOUT_MS = 6000;
const NEVER = /^\/(__ab|replies|webhooks)(\/|$)/;

// What index.html loads from this site: scripts, styles, icons, the manifest.
const assetsOf = (html) => [...html.matchAll(/(?:src|href)="(\/[^"/][^"]*)"/g)].map((m) => m[1]);

self.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      const res = await fetch("/", { cache: "reload" });
      if (!res.ok) throw new Error(`index ${res.status}`);
      const html = await res.clone().text();
      await cache.put("/", res);
      // A missing asset must not stop the install: it is cached when the page first asks for it.
      await Promise.all(assetsOf(html).map((u) => cache.add(new Request(u, { cache: "reload" })).catch(() => undefined)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== SHELL && k !== API_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The page found a newer UI build than the one it loaded: forget the shell so the reload fetches it fresh.
self.addEventListener("message", (e) => {
  if (e.data?.type !== "drop-shell") return;
  e.waitUntil(
    caches.delete(SHELL).then((ok) => e.source?.postMessage({ type: "shell-dropped", ok })),
  );
});

async function networkFirst(event, cacheName, key) {
  const req = event.request;
  let cache = null;
  let cached;
  try {
    cache = await caches.open(cacheName);
    cached = await cache.match(key);
  } catch {
    // No cache access: behave like a plain fetch.
  }
  const store = (res) => {
    if (!cache || !res.ok || res.status === 206) return;
    // Clone before the page reads the body; a failed write is swallowed and never reaches the response.
    event.waitUntil(cache.put(key, res.clone()).catch(() => undefined));
  };
  if (!cached) {
    const res = await fetch(req);
    try {
      store(res);
    } catch {
      // ignored
    }
    return res;
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(req, { signal: ctl.signal });
    clearTimeout(timer);
    if (res.status >= 500) return cached; // a proxy answering for a server that is down
    try {
      store(res);
    } catch {
      // ignored
    }
    return res;
  } catch {
    clearTimeout(timer);
    return cached;
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || NEVER.test(url.pathname)) return;
  if (url.pathname === "/api/version") {
    e.respondWith(fetch(new Request(req, { cache: "no-store" })));
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    e.respondWith(networkFirst(e, API_CACHE, req.url));
    return;
  }
  // Page loads share one entry, so "/?x" and "/" both open offline.
  e.respondWith(networkFirst(e, SHELL, req.mode === "navigate" ? "/" : req.url));
});
