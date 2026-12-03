# BRIEF FOR YOUR CODING AGENT — strengthen the music endpoints with the Lenzo Music engine scrapers

You are improving a Node.js music API hosted on Render ("Lenzo API"). Independent testing found
these verified weaknesses. Fix them by porting the battle-tested scrapers below — they come from a
working production app ("Lenzo Music" engine, Railway-hosted) and were verified live the same day.

## Measured problems in the current API (do not trust the docs, verify with curl)

1. `/api/spotify/search` enriches rows by matching Deezer, so unmatched rows (covers, obscure
   tracks) return `album: null, albumType: null, releaseDate: null, explicit: null, artistId: null`.
   Also the ids are DEEZER numeric ids — useless for Spotify artist/album pages.
2. `/api/spotify/download` tunnels had at least one case serving `image/jpeg` (the cover) instead of
   audio. (Fixed with byte-verification, but only verified per-request.)
3. Download tunnel URLs serve `HTTP 200` with NO `accept-ranges`/`content-range` — audio elements
   cannot seek/forward on them. Only `/api/spotify/stream` seeks.
4. `/api/music/playlist` returns `title: null, owner: null, cover: false` (spotmiss/spotsaver chain),
   while tracks still work.
5. Search is tracks-only — no albums/artists sections.
6. The whole chain depends on third-party wrapper sites (spotmp3.net, spotsaver.net, getdl.space,
   loader.to) that can die any day. The scrapers below talk to Spotify's own web-player API
   directly — no wrapper in the middle.

---

## TECHNIQUE 1 — Anonymous Spotify web-player session (no credentials, no API key)

Reference implementation (Node 18+, ESM, zero deps — adapt to your codebase):

```js
import crypto from "node:crypto";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0";
const SECRET = "376136387538459893883312310911992847112448894410210511297108";
const TOTP_VERSION = 61;
const APP_VERSION = "1.2.92.50.g97692e81";
const FALLBACK_HASHES = [
  "eff59fa0a3d026b88b56fddbcf4bdfa16a186b8175a5c1a358c072e053c2e5b0",
  "21b3fe49546912ba782db5c47e9ef5a7dbd20329520ba0c7d0fcfadee671d24e",
];
const BASE = {
  referer: "https://open.spotify.com/",
  origin: "https://open.spotify.com",
  "user-agent": UA,
  "accept-language": "en",
};

async function tf(url, init = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); } finally { clearTimeout(t); }
}

const S = { token: null, clientToken: null, expires: 0, discoveredHash: null };

function totp(tsms) {
  const counter = Math.floor(tsms / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", Buffer.from(SECRET, "utf8")).update(buf).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, "0");
}

export async function getAuth(force = false) {
  if (!force && S.token && Date.now() < S.expires - 60000) return S;
  const now = Date.now();
  const params = new URLSearchParams({
    reason: "init", productType: "web-player",
    totp: totp(now), totpServer: totp(now), totpVer: String(TOTP_VERSION),
  });
  const token = await (await tf(`https://open.spotify.com/api/token?${params}`, { headers: BASE })).json();
  if (!token?.accessToken) throw new Error("Spotify token request failed");
  const client = await (await tf("https://clienttoken.spotify.com/v1/clienttoken", {
    method: "POST",
    headers: { ...BASE, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_data: {
        client_version: APP_VERSION, client_id: token.clientId,
        js_sdk_data: { device_brand: "unknown", device_model: "unknown", os: "windows", os_version: "NT 10.0", device_id: crypto.randomUUID(), device_type: "computer" },
      },
    }),
  })).json();
  if (!client?.granted_token?.token) throw new Error("Spotify client token failed");
  S.token = token.accessToken;
  S.clientToken = client.granted_token.token;
  S.expires = token.accessTokenExpirationTimestampMs || now + 3000000; // ~50 min
  return S;
}
```

Critical details:
- BOTH `totp` and `totpServer` params must be generated from the SAME timestamp.
- Cache the session; refresh on 401 (call `getAuth(true)`) — do not call it per request.
- WARM IT AT BOOT (call `getAuth(false)` when the server starts). Cold auth = ~20s (TOTP fetch +
  client token). Warmed = first search lands in ~0.8-2s. Measured: 811ms first search after warmup.

## TECHNIQUE 2 — Live persisted-query hash discovery (survives Spotify rotating hashes)

The `searchDesktop` GraphQL query needs a sha256 persisted-query hash. Spotify rotates it. Discovery:
scrape the live web-player bundle and pull the hash out — then always keep 2 known-good fallbacks:

```js
export async function discoverHash() {
  if (S.discoveredHash !== null) return S.discoveredHash || null;
  S.discoveredHash = "";
  try {
    const html = await (await tf("https://open.spotify.com/", { headers: { "user-agent": UA } })).text();
    const mainUrl = (html.match(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/) || [])[0];
    if (!mainUrl) return null;
    const mainJs = await (await tf(mainUrl, { headers: { "user-agent": UA, referer: "https://open.spotify.com/" } })).text();
    const candidates = [...new Set([...mainJs.matchAll(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/[\w.\-]*search[\w.\-]*\.js/g)].map((x) => x[0]))];
    for (const url of candidates) {
      const chunk = await (await tf(url, { headers: { "user-agent": UA, referer: "https://open.spotify.com/" } })).text();
      const hash = (chunk.match(/"searchDesktop","query","([a-f0-9]{64})"/) || [])[1];
      if (hash) { S.discoveredHash = hash; break; }
    }
  } catch { S.discoveredHash = ""; }
  return S.discoveredHash || null;
}
```

Query order: discovered hash first, then the two FALLBACK_HASHES, then retry discovery once.
Retry the whole query once on 401 with a fresh session.

## TECHNIQUE 3 — Real catalogue search (replaces Deezer-matched enrichment)

```js
export async function spotifySearch(term, limit = 20) {
  term = (term || "").trim();
  if (!term) return { tracks: [], albums: [], artists: [] };
  let auth = await getAuth(false);
  const runQuery = async (hash) => {
    const variables = { searchTerm: term, offset: 0, limit, numberOfTopResults: 3, includeAudiobooks: false };
    const params = new URLSearchParams({
      operationName: "searchDesktop",
      variables: JSON.stringify(variables),
      extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }),
    });
    return tf(`https://api-partner.spotify.com/pathfinder/v1/query?${params}`, {
      headers: {
        ...BASE, accept: "application/json", "app-platform": "WebPlayer",
        authorization: `Bearer ${auth.token}`, "client-token": auth.clientToken,
        "spotify-app-version": APP_VERSION,
      },
    }, 12000);
  };
  const tryHashes = async (hashes) => {
    for (const hash of hashes) {
      if (!hash) continue;
      let res = await runQuery(hash);
      if (res.status === 401) { auth = await getAuth(true); res = await runQuery(hash); }
      const json = await res.json().catch(() => null);
      if (json?.data?.searchV2) return json.data.searchV2;
    }
    return null;
  };
  const primary = S.discoveredHash ? [S.discoveredHash, ...FALLBACK_HASHES] : [...FALLBACK_HASHES];
  let data = await tryHashes(primary);
  if (!data) {
    const fresh = await discoverHash();
    if (fresh && !primary.includes(fresh)) data = await tryHashes([fresh]);
  }
  if (!data) throw new Error("Spotify search returned no data");

  const itemsOf = (n) => (Array.isArray(n?.items) ? n.items : []);
  const bigThumb = (s) => (!Array.isArray(s) || !s.length) ? null
    : s.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a), s[0])?.url || null;

  return {
    tracks: itemsOf(data.tracksV2).map((i) => {
      const d = i?.item?.data; if (!d) return null;
      return {
        id: (d.uri || "").split(":")[2] || null,               // SPOTIFY track id
        title: d.name || null,
        artist: (d.artists?.items || []).map((a) => a.profile?.name).filter(Boolean).join(", "),
        artistIds: (d.artists?.items || []).map((a) => (a.uri || "").split(":")[2]).filter(Boolean),
        album: d.albumOfTrack?.name || null,
        albumId: (d.albumOfTrack?.uri || "").split(":")[2] || null,
        albumType: d.albumOfTrack?.type || null,               // can be null on some hash variants — see albums[] below
        year: d.albumOfTrack?.date?.year || null,
        durationMs: d.duration?.totalMilliseconds || 0,
        explicit: d.contentRating?.label === "EXPLICIT",
        thumb: bigThumb(d.albumOfTrack?.coverArt?.sources),
      };
    }).filter(Boolean).slice(0, limit),
    albums: itemsOf(data.albumsV2).map((i) => {
      const d = i?.data; if (!d) return null;
      return {
        id: (d.uri || "").split(":")[2] || null,               // SPOTIFY album id
        name: d.name || null,
        type: d.type || null,                                  // "SINGLE" | "ALBUM" | "EP" | "COMPILATION"
        year: d.date?.year || null,
        image: bigThumb(d.coverArt?.sources),
        artists: (d.artists?.items || []).map((a) => ({ id: (a.uri || "").split(":")[2], name: a.profile?.name })),
      };
    }).filter(Boolean).slice(0, limit),
    artists: itemsOf(data.artists).map((i) => {
      const d = i?.data; if (!d) return null;
      return {
        id: (d.uri || "").split(":")[2] || null,               // SPOTIFY artist id
        name: d.profile?.name || null,
        image: bigThumb(d.visuals?.avatarImage?.sources),
        followers: d.stats?.followers || 0,
      };
    }).filter(Boolean).slice(0, limit),
  };
}
```

Cache results in-process: 5 min for good answers, 30s for failures (so a blip is retried, not sticky).
Keep the existing `{ ok: true, result: { tracks: [...] } }` response shape; ADD `albums` and
`artists` arrays. You may keep Deezer enrichment (label/genres/preview) as an EXTRA merge on top,
but the primary metadata and all ids must be Spotify-native. Note: on some hash variants the
track-level `albumType/year` are null while `albums[].type/year` are populated — merge from the
albums section when needed, never from Deezer matching.

## TECHNIQUE 4 — Playlist import with REAL title/owner (fixes the null-title bug)

Anonymous token comes from a public track embed's `__NEXT_DATA__` (no TOTP needed for this one):

```js
const PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v1/query";
const PATHFINDER_PLAYLIST_HASH = "86dde7b9d9356e2369414647cf6950cfed96e778e129cfdfc99aea6c1613b3b0";
const TOKEN_EMBED_URL = "https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC";

async function exchangePathfinderToken() {
  const html = await (await fetch(TOKEN_EMBED_URL, { headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" } })).text();
  const state = JSON.parse(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)[1]);
  const session = state?.props?.pageProps?.state?.settings?.session;
  if (!session?.accessToken) throw new Error("no public-playlist session");
  return { token: session.accessToken };
}

function playlistQuery(pid, offset, limit) {
  const variables = { uri: `spotify:playlist:${pid}`, offset, limit, enableWatchFeedEntrypoint: false, includeEpisodeContentRatingsV2: false };
  const params = new URLSearchParams({
    operationName: "fetchPlaylist",
    variables: JSON.stringify(variables),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: PATHFINDER_PLAYLIST_HASH } }),
  });
  return `${PATHFINDER_URL}?${params}`;
}
```

Paging rules (verified):
- Page 1 gives `name`, `description`, `ownerV2.data.name`, `content.totalCount` — capture them once.
- Then page by 100 (`offset += rows.length`) until `offset >= totalCount` or a short page. Cap at 200 tracks.
- Track row shape: `row.itemV2.data` with `name`, `uri`, `artists.items[].profile.name`,
  `albumOfTrack.{name, uri, coverArt.sources}`, `trackDuration.totalMilliseconds`,
  `contentRating.label`.
- On 401/403/5xx: refresh the token and retry the SAME page (up to 3 attempts).
- `__typename === "NotFound"` = private/deleted/region-locked → permanent 404 to the caller.
- Verified live: Today's Top Hits → title "Today's Top Hits", owner "Spotify", 50 tracks, 1.5s.

## TECHNIQUE 5 — Range support for range-less upstreams (fixes seek/forward)

Their tunnels (yt1s-worker*.dlsrv.online) serve plain 200 with no Range. Proxy through your server
and slice bytes locally when the upstream ignores the header:

```js
import { Readable } from "node:stream";

function parseRange(header) {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const end = m[2] === "" ? undefined : parseInt(m[2], 10);
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== undefined && end < start) return null;
  return { start, end };
}

function sliceStream(body, start, length) {   // body: web ReadableStream
  let skipped = 0, sent = 0;
  const t = new TransformStream({
    transform(chunk, controller) {
      if (length !== undefined && sent >= length) { controller.terminate(); return; }
      let piece = chunk;
      if (skipped < start) {
        const need = start - skipped;
        if (piece.length <= need) { skipped += piece.length; return; }
        piece = piece.subarray(need); skipped = start;
      }
      if (length !== undefined && piece.length > length - sent) piece = piece.subarray(0, length - sent);
      sent += piece.length; controller.enqueue(piece);
      if (length !== undefined && sent >= length) controller.terminate();
    },
  });
  return body.pipeThrough(t);
}

export async function proxyWithRange(upstreamUrl, req, res, contentType = "audio/mpeg") {
  const range = parseRange(req.headers.range);
  const headers = { "user-agent": "Mozilla/5.0", accept: "*/*" };
  if (range) headers.range = `bytes=${range.start}-${range.end ?? ""}`;
  const upstream = await fetch(upstreamUrl, { headers, redirect: "follow" });
  if (!upstream.ok && upstream.status !== 206) { res.status(502).end(`upstream ${upstream.status}`); return; }

  const totalLen = parseInt(upstream.headers.get("content-length") || "", 10) || null;
  const type = upstream.headers.get("content-type") || contentType;
  if (type.startsWith("image/")) { res.status(502).end("upstream served an image, not audio"); return; }  // cover-art guard
  const supportsRange = upstream.status === 206 || upstream.headers.get("accept-ranges") === "bytes";

  if (!range) {
    res.writeHead(200, { "content-type": type, ...(totalLen ? { "content-length": String(totalLen) } : {}), "accept-ranges": "bytes" });
    Readable.fromWeb(upstream.body).pipe(res); return;
  }
  const end = range.end ?? (totalLen ? totalLen - 1 : undefined);
  if (supportsRange) {   // forward the upstream's own 206
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes",
      "content-range": upstream.headers.get("content-range") ?? `bytes ${range.start}-${end ?? "*"}/${totalLen ?? "*"}` });
    Readable.fromWeb(upstream.body).pipe(res); return;
  }
  // upstream ignored Range: body starts at 0 — slice off the head locally, emit synthetic 206
  const sliceLen = end !== undefined ? end - range.start + 1 : undefined;
  res.writeHead(206, { "content-type": type, "accept-ranges": "bytes",
    "content-range": `bytes ${range.start}-${end ?? "*"}/${totalLen ?? "*"}` });
  Readable.fromWeb(sliceStream(upstream.body, range.start, sliceLen)).pipe(res);
}
```

Verified against a range-less upstream: no-range → 200 full body with `accept-ranges: bytes`;
`bytes=100-199` → 206 with exactly 100 bytes; `bytes=999000-` of a 1,000,000-byte file → 206,
`content-range: bytes 999000-999999/1000000`. Point `/api/spotify/stream` at it (accept a Spotify
track URL: resolve through your existing download chain, then proxy; or accept a direct tunnel URL).

## BOOT WARMUP (do this in the server entry file)

```js
getAuth(false).then(() => console.log("[spotify] session warmed")).catch(() => {});
discoverHash().then((h) => console.log("[spotify] hash", h ? "ok" : "fallbacks"));
```

## ACCEPTANCE CHECKLIST (run these after implementing, from a cold boot)

1. `curl "https://<your-api>/api/spotify/search?q=water%20tyla&limit=6"` — HTTP 200 < 3s warm;
   row 1 = title "Water", artist "Tyla", tid `5aIVCx5tnk0ntmdiinnYvw` (Spotify id, base62, 22 chars),
   albumId `22sXXkKgjEuawIFL1e1tRw`, explicit false, cover on i.scdn.co.
2. Same for `q=picanto` — row 1 = "PICANTO" by "ODUMODUBLVCK, Zlatan, ECko Miles", explicit true.
3. `curl ".../api/music/playlist?url=https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"`
   — title "Today's Top Hits", owner "Spotify", 50 tracks, every track has a Spotify id.
4. `curl -H "Range: bytes=0-65535" -o /dev/null -D - ".../api/spotify/stream?url=<track-url>"`
   — HTTP 206, `content-type: audio/mpeg`, `accept-ranges: bytes`, `content-range` present.
5. `curl -H "Range: bytes=4000000-4065535" ...` — HTTP 206 with 65,536 bytes (seek works).
6. Kill the network to spotmp3.net/spotsaver.net (or block them) — search and playlist MUST still
   work (that is the whole point of the direct scrapers).

## PRIORITY ORDER

1. TECHNIQUE 3 search (biggest user-visible win, removes the null-metadata + Deezer-id problem)
2. TECHNIQUE 4 playlist metadata
3. TECHNIQUE 5 stream Range
4. TECHNIQUE 1+2 session/hash infra (prerequisite for 3)
Keep existing endpoints' paths and response shapes so clients do not break.
