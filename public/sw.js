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

const AUDIO_CACHE = "audio-cache-v2";
const AUDIO_KEY_PREFIX = "/__audio__/";
const AUDIO_MAX_ENTRIES = 250;

const NAV_CACHE = "lenzo-nav-v1";
const NAV_MAX_ENTRIES = 60;

/* Audio retention, controlled by the page (CACHE_MODE message):
   "on"  — played songs are kept until the 250-entry cap evicts them.
   "24h" — played songs are deleted 24h after they were stored (the age
           is stamped on each entry as x-lenzo-cached-at). Tracks the user
           explicitly DOWNLOADED (keepIds) are exempt in both modes. */
let cacheMode = "24h";
const keepIds = new Set();
const RETENTION_MS = 24 * 60 * 60 * 1000;

/* NO unconditional skipWaiting, NO clients.claim. When a new worker takes
   control mid-session, every in-flight response the previous worker was
   piping is orphaned — the live audio stream dies with the page still
   showing "playing". Instead the PAGE promotes a waiting worker through
   the SKIP_WAITING message, but only while no music is playing (see
   ServiceWorkerBoot). Cache eviction still runs here, and the caches are
   shared between versions, so nothing is lost by waiting. */

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
  if (event.data && event.data.type === "CACHE_MODE") {
    cacheMode = event.data.mode === "on" ? "on" : "24h";
    keepIds.clear();
    for (const id of event.data.keep ?? []) keepIds.add(String(id));
    event.waitUntil(purgeExpiredAudio());
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name !== AUDIO_CACHE && name !== NAV_CACHE) await caches.delete(name);
      }
      await purgeExpiredAudio();
    })()
  );
});

/* ---------------- helpers: audio cache ---------------- */

/**
 * Live audio byte-pipes. While a song streams, page traffic shares the
 * phone's thin pipe with it — enough navigation traffic stalls the
 * stream, the element goes silent and the OS hands the now-playing slot
 * to another app. Two mitigations live in this worker:
 *   - image fetches yield briefly while audio bytes are in flight;
 *   - a range-less full-file copy (download / post-song cache warm)
 *     waits out the live stream before starting.
 */
let rangedAudioInFlight = 0;
let audioBytesInFlight = 0;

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

/**
 * 24h-mode purge: delete played songs older than a day (or stored before
 * age stamping existed). Explicitly downloaded tracks are exempt — the
 * page sends their ids with every CACHE_MODE message.
 */
async function purgeExpiredAudio() {
  if (cacheMode !== "24h") return;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    for (const key of await cache.keys()) {
      const url = new URL(key.url);
      if (!url.pathname.startsWith(AUDIO_KEY_PREFIX)) continue;
      const tid = decodeURIComponent(url.pathname.slice(AUDIO_KEY_PREFIX.length)).split("__")[0];
      if (tid && keepIds.has(tid)) continue;
      const hit = await cache.match(key);
      const at = Number((hit && hit.headers.get("x-lenzo-cached-at")) || 0);
      if (!at || Date.now() - at > RETENTION_MS) await cache.delete(key);
    }
  } catch {
    /* best-effort — retention is a nicety, never a failure */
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
 * RSC requests never get the "/" app-shell fallback: the router would
 * parse a foreign flight payload and force a full page reload — the
 * reload that used to kill a playing song. A miss rethrows instead, and
 * Next.js handles the failed prefetch itself.
 */
async function networkFirst(req, key, noShellFallback) {
  const cache = await caches.open(NAV_CACHE);
  const putIfOk = (res) => {
    if (res && res.ok) {
      void cache.put(key, res.clone()).then(() => trimCache(NAV_CACHE, NAV_MAX_ENTRIES));
    }
  };
  try {
    const res = await fetch(req);
    putIfOk(res);
    return res;
  } catch (err) {
    // One quick retry: on flaky mobile networks a big slice of these
    // failures are transient, and a second failure is what pushes Next
    // into its MPA fallback (full page reload — the one that kills a
    // playing song). Half a second costs nothing and halves the rate.
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const res = await fetch(req);
      putIfOk(res);
      return res;
    } catch {
      const cached = await cacheMatchNav(cache, key);
      if (cached) return cached;
      if (noShellFallback) throw err;
      // Unknown route offline: serve the cached app shell — the client
      // router renders the page from it.
      const shell = await cacheMatchNav(cache, "/");
      if (shell) return shell;
      throw err;
    }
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

/** Build a stable per-URL cache key for navigation/RSC requests.
 * Strip ONLY the volatile `_rsc` cache-buster — real query strings
 * (`/search?q=…`) must keep differentiating their cache entries, both
 * for navigations and for their RSC counterparts (marked `__rsc__`). */
function navKey(url, isRsc) {
  const clean = new URL(url);
  clean.searchParams.delete("_rsc");
  if (isRsc) clean.searchParams.set("__rsc__", "1");
  return new Request(clean, { method: "GET" });
}

/* ---------------- helpers: api payload micro-cache ---------------- */

const API_MICRO_TTL_MS = 30000;

function isArtistAlbumApi(url) {
  return (
    url.pathname.startsWith("/api/music/artist/") ||
    url.pathname.startsWith("/api/music/album/")
  );
}

/**
 * 30-second copy of an artist/album payload. The page warm-up (touch/hover
 * on a link) populates it; the navigation's own request then costs zero
 * bytes. Catalogue data only — no user state — so 30s of staleness is
 * invisible, and the server cache underneath is 5 minutes anyway.
 */
async function apiMicroCache(req, url) {
  const cacheKey = url.pathname + url.search;
  try {
    const cache = await caches.open(NAV_CACHE);
    const hit = await cacheMatchNav(cache, cacheKey);
    if (hit) {
      const at = Number(hit.headers.get("x-sw-cached-at") || 0);
      if (at && Date.now() - at < API_MICRO_TTL_MS) return hit;
    }
    const res = await fetch(req);
    if (res && res.ok && (res.headers.get("content-type") || "").includes("application/json")) {
      const bytes = await res.arrayBuffer();
      const headers = new Headers(res.headers);
      headers.set("x-sw-cached-at", String(Date.now()));
      headers.set("content-length", String(bytes.byteLength));
      void cache
        .put(cacheKey, new Response(bytes.slice(0), { status: 200, headers }))
        .then(() => trimCache(NAV_CACHE, NAV_MAX_ENTRIES))
        .catch(() => {});
      return new Response(bytes, { status: 200, headers });
    }
    return res;
  } catch {
    return fetch(req).catch(() => new Response(JSON.stringify({ error: "offline" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    }));
  }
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
        const rangeHeader = req.headers.get("range");

        // A range-less full-file copy while a song streams (the next-track
        // preload, the 15s post-song cache warm, the download button)
        // waits a beat so the live stream keeps first claim on the pipe.
        // The next-track preload (?pre=1) waits less: it races the end of
        // the current song, and every second of delay makes the next
        // track "load" when it kicks in.
        const isPreload = new URLSearchParams(url.search).get("pre") === "1";
        if (!rangeHeader && rangedAudioInFlight > 0) {
          await new Promise((resolve) => setTimeout(resolve, isPreload ? 1200 : 4000));
        }

        audioBytesInFlight++;
        if (rangeHeader) rangedAudioInFlight++;
        // Range-less fetches run DECOUPLED from the page's abort signal:
        // when a song ends and the player swaps tracks it aborts its
        // in-flight preload fetch — a signal-coupled fetch would abort the
        // device-cache store with it, and the next track would kick in
        // uncached and "load". Ranged element requests stay coupled so a
        // skipped track really stops downloading.
        const live = (rangeHeader ? fetch(req) : fetch(req.url, { headers: req.headers }))
          .catch(() => fetch(url.toString()))
          .finally(() => {
            audioBytesInFlight--;
            if (rangeHeader) rangedAudioInFlight--;
          });

        // NO background full-file download while the song streams. A
        // second download of the same file alongside the live stream
        // starved playback on mobile data: songs cracked, and navigating
        // to another page (whose fetches joined the race) stopped the
        // song outright. Songs land in the device cache from the PLAYER
        // instead — a range-less fetch once the track has finished (see
        // cacheTrackAudio) — and range-less requests right here (the
        // download button, that same warm-up) still store their own
        // response: the live body IS the full file, no second fetch.
        let store;
        if (!rangeHeader) {
          store = live
            .then(async (full) => {
              if (full.ok && !full.headers.get("content-range")) {
                // Stamp the stored copy with its age so the 24h retention
                // mode can tell old entries from fresh ones. The page's
                // copy stays untouched (the stamped response is built from
                // a clone's body).
                const clone = full.clone();
                const stamped = new Headers(clone.headers);
                stamped.set("x-lenzo-cached-at", String(Date.now()));
                await cache.put(key, new Response(clone.body, { status: clone.status, headers: stamped }));
                await evictAudioIfNeeded();
                if (cacheMode === "24h") await purgeExpiredAudio();
              }
            })
            .catch(() => {});
          event.waitUntil(store);
        }

        return live;
      })()
    );
    return;
  }

  // 2) Images yield to the music: while song bytes are being piped
  //     through this worker, hold image fetches for a beat — navigation
  //     artwork otherwise shares the phone's thin pipe with the stream
  //     and stalls it (this is how songs died on artist pages).
  if (req.destination === "image" && audioBytesInFlight > 0 && !isStreamRequest(url)) {
    const nextImage = url.origin === self.location.origin && url.pathname.startsWith("/_next/image");
    event.respondWith(
      new Promise((resolve) => {
        setTimeout(() => {
          resolve(nextImage ? cacheFirst(req, req.url) : fetch(req));
        }, 900);
      })
    );
    return;
  }

  // 3) Same-origin navigation/static caching (offline route access).
  if (url.origin !== self.location.origin) return;

  // 3.5) Artist/album payloads: the link warm-up fetches these a beat
  //     before the tap commits, so a short-lived worker copy makes the
  //     page's own request a zero-byte hit — one download instead of two
  //     on the phone's pipe, and the audio stream keeps the bandwidth.
  if (isArtistAlbumApi(url)) {
    event.respondWith(apiMicroCache(req, url));
    return;
  }

  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/_next/image")) {
    event.respondWith(cacheFirst(req, req.url));
    return;
  }

  const isNavigation = req.mode === "navigate";
  const isRsc = !isNavigation && (url.searchParams.has("_rsc") || req.headers.get("RSC") === "1");
  if (isNavigation || isRsc) {
    event.respondWith(networkFirst(req, navKey(url, isRsc), isRsc));
  }
});
