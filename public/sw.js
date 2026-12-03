/* ============================================================
   LENZO MUSIC SERVICE WORKER
   Two independent caches:

   1) DEVICE AUDIO CACHE (audio-cache-v1)
      Once a song has played, its audio bytes are stored on the
      device keyed by stable track id (the resolved CDN links are
      signed and expiring). Replays start instantly — zero network
      — and still work offline (within the cap). Range requests
      are sliced from the stored full response.

   2) OFFLINE NAVIGATION CACHE (lenzo-nav-v1)
      Navigations + Next RSC payloads + immutable /_next/static
      assets are network-first with cache fallback, so routes you
      visited while online still open offline.
      API reads are NOT cached here — the page layer (localStorage
      useApi cache) handles its own offline repaint.

   ============================================================ */

const AUDIO_CACHE = "audio-cache-v1";
const AUDIO_KEY_PREFIX = "/__audio__/";
const AUDIO_MAX_ENTRIES = 250;

const NAV_CACHE = "lenzo-nav-v1";
const NAV_MAX_ENTRIES = 300;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name !== AUDIO_CACHE && name !== NAV_CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })()
  );
});

/* ---------------- helpers: audio cache ---------------- */

/** One background full-file store per track at a time (seeks re-enter here). */
const storeInflight = new Map();

function isStreamRequest(url) {
  return (
    url.pathname === "/api/music/stream" &&
    new URLSearchParams(url.search).get("tid")
  );
}

function audioKey(url) {
  const params = new URLSearchParams(url.search);
  const tid = params.get("tid");
  // The quality preference is part of the identity: a cached 256 kbps
  // copy must never be served when the user switched to 96 (or back).
  const q = params.get("q");
  const suffix = q ? `__q${q}` : "";
  return new URL(AUDIO_KEY_PREFIX + encodeURIComponent(tid) + suffix, self.location.origin).toString();
}

/**
 * The preferred entry first. OFFLINE only: fall back to any stored copy of
 * the same track (bare legacy key or another quality) — a song at the
 * "wrong" bitrate beats no song. Online, a miss is a miss so a quality
 * switch re-downloads at the requested bitrate.
 */
async function audioCacheHit(cache, key, url) {
  const direct = await cache.match(key);
  if (direct) return direct;
  if (self.navigator.onLine === false) {
    const tid = new URLSearchParams(url.search).get("tid");
    if (tid) {
      const prefix = AUDIO_KEY_PREFIX + encodeURIComponent(tid);
      for (const k of await cache.keys()) {
        if (!new URL(k.url).pathname.startsWith(prefix)) continue;
        const hit = await cache.match(k);
        if (hit) return hit;
      }
    }
  }
  return null;
}

async function evictAudioIfNeeded() {
  const cache = await caches.open(AUDIO_CACHE);
  const keys = await cache.keys();
  let extra = keys.length - AUDIO_MAX_ENTRIES;
  for (const key of keys) {
    if (extra <= 0) break;
    await cache.delete(key);
    extra -= 1;
  }
}

/** Slice a cached full response to answer a Range request. */
async function sliceCached(cache, key, request) {
  const hit = await audioCacheHit(cache, key, request.url);
  if (!hit) return null;
  const range = request.headers.get("range");
  if (!range) return hit;

  const buffer = await hit.arrayBuffer();
  const match = /bytes=(\d*)-(\d*)/.exec(range);
  const start = match && match[1] ? Number(match[1]) : 0;
  const end = match && match[2] ? Math.min(Number(match[2]), buffer.byteLength - 1) : buffer.byteLength - 1;
  if (start >= buffer.byteLength || end < start) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${buffer.byteLength}` } });
  }
  return new Response(buffer.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": hit.headers.get("Content-Type") ?? "audio/mpeg",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${buffer.byteLength}`,
      "Content-Length": String(end - start + 1),
      "X-Lenzo-Cache": "hit",
    },
  });
}

/* ---------------- helpers: navigation cache ---------------- */

async function trimCache(name, max) {
  try {
    const cache = await caches.open(name);
    const keys = await cache.keys();
    const excess = keys.length - max;
    for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
  } catch {
    /* best-effort */
  }
}

async function cacheMatchNav(cache, key) {
  // Vary headers (RSC/Next-Router-*) break plain matching — ignore them.
  try {
    return await cache.match(key, { ignoreVary: true });
  } catch {
    return cache.match(key);
  }
}

/**
 * Network-first over a NORMALIZED cache key: `_rsc` values and router
 * headers change on every navigation, so responses are stored (and
 * matched) by path only — offline navigations actually hit the cache.
 */
async function networkFirst(req, key) {
  const cache = await caches.open(NAV_CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      void cache.put(key, res.clone()).then(() => trimCache(NAV_CACHE, NAV_MAX_ENTRIES));
    }
    return res;
  } catch (err) {
    const cached = await cacheMatchNav(cache, key);
    if (cached) return cached;
    // Unknown route offline: serve the cached app shell — the client
    // router renders the page from it.
    const shell = await cacheMatchNav(cache, "/");
    if (shell) return shell;
    throw err;
  }
}

async function cacheFirst(req, key) {
  const cache = await caches.open(NAV_CACHE);
  const cached = await cacheMatchNav(cache, key);
  if (cached) return cached;
  const res = await fetch(req);
  if (res && res.ok) {
    void cache.put(key, res.clone()).then(() => trimCache(NAV_CACHE, NAV_MAX_ENTRIES));
  }
  return res;
}

/** Build a stable per-path cache key for navigation/RSC requests. */
function navKey(url, isRsc) {
  const clean = url.origin + url.pathname + (isRsc ? "?__rsc__" : "");
  return new Request(clean, { method: "GET" });
}

/* ---------------- fetch routing ---------------- */

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // 1) Audio streams: device audio cache (network pass-through + store).
  if (isStreamRequest(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(AUDIO_CACHE);
        const key = audioKey(url);
        const cached = await sliceCached(cache, key, req);
        if (cached) return cached;

        // THE PLAYER GETS ITS STREAM IMMEDIATELY — ranged requests get a
        // real 206 from upstream, so playback starts on the first bytes
        // and seeking never waits for the file. (This handler used to
        // await the cache write before responding, which stalled every
        // first play until the ENTIRE song had downloaded.)
        const live = fetch(req).catch(() => fetch(url.toString()));

        // Background device copy — tuned so it never competes with the
        // music. Running a full-file download alongside the live stream
        // starved the stream on mobile connections: songs cracked, and
        // navigating to another page (whose fetches joined the race)
        // stopped playback outright.
        //
        // - Range-less request (downloads, cache warm-up): the live
        //   response IS the full file — store a clone, no second fetch.
        // - Ranged media request: the element asks for slices, so a
        //   separate range-less fetch is unavoidable — but it waits
        //   20 s, so the listener's first half-minute of streaming and
        //   any immediate navigation happen uncontended.
        const AUDIO_STORE_DELAY_MS = 20000;
        const rangeHeader = req.headers.get("range");

        let store;
        if (!rangeHeader) {
          store = live
            .then(async (full) => {
              if (full.ok && !full.headers.get("content-range")) {
                await cache.put(key, full.clone());
                await evictAudioIfNeeded();
              }
            })
            .catch(() => {});
        } else {
          const existing = storeInflight.get(key);
          if (existing) {
            store = existing;
          } else {
            const job = new Promise((resolve) => setTimeout(resolve, AUDIO_STORE_DELAY_MS))
              .then(() => fetch(url.toString(), { cache: "no-store" }))
              .then(async (full) => {
                if (full.ok) {
                  await cache.put(key, full);
                  await evictAudioIfNeeded();
                }
              })
              .finally(() => storeInflight.delete(key))
              .catch(() => {});
            storeInflight.set(key, job);
            store = job;
          }
        }
        event.waitUntil(store);

        return live;
      })()
    );
    return;
  }

  // 2) Same-origin navigation/static caching (offline route access).
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/_next/image")) {
    event.respondWith(cacheFirst(req, req.url));
    return;
  }

  const isNavigation = req.mode === "navigate";
  const isRsc = !isNavigation && (url.searchParams.has("_rsc") || req.headers.get("RSC") === "1");
  if (isNavigation || isRsc) {
    event.respondWith(networkFirst(req, navKey(url, isRsc)));
  }
});
