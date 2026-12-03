// ============================================================
// EXPRESS ROUTES — drop-in replacements for the Lenzo API's
// music endpoints, powered by the Lenzo Music engine scrapers.
//
//   GET /api/spotify/search?q=&limit=   — real Spotify catalogue
//   GET /api/spotify/album?id=          — album tracks (Spotify id)
//   GET /api/music/playlist?url=&mode=  — title/owner/cover FIXED
//   GET /api/spotify/stream?url=        — Range-capable MP3 proxy
//
// Response shape matches the existing API: { ok, result }.
// Mount:  app.use(scraperRoutes)   — see README.
// Node 18+, zero dependencies beyond express itself.
// ============================================================
import { Router } from "express";
import { spotifySearch, warmScraper } from "./spotifySearch.js";
import { importSpotifyPlaylist, SpotifyImportError } from "./spotifyPlaylist.js";
import { proxyWithRange } from "./streamProxy.js";

export const scraperRoutes = Router();

// Warm the Spotify session + persisted-query hash at boot so the
// first request is fast (~1-2s instead of ~20s cold).
warmScraper();

const SPOTIFY_URL_RE = /open\.spotify\.com\/(track|album|playlist)\/([A-Za-z0-9]{22})/;

function trackIdFromUrl(url) {
  const m = SPOTIFY_URL_RE.exec(String(url || ""));
  return m && m[1] === "track" ? m[2] : null;
}

function fmtDuration(ms) {
  const t = Math.floor((ms || 0) / 1000);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

/* ------------------------------------------------------------
   GET /api/spotify/search?q=water%20tyla&limit=8
   Real Spotify web-player search. Every row: title, artist,
   album, albumType, releaseYear, durationMs, explicit, cover,
   tid (SPOTIFY track id), artistIds/albumId (SPOTIFY ids),
   spotifyUrl. Merge your Deezer enrichment on top for
   label/genres/preview if you still want them.
   ------------------------------------------------------------ */
scraperRoutes.get("/api/spotify/search", async (req, res) => {
  const q = String(req.query.q ?? req.query.query ?? "").trim();
  if (!q) return res.status(400).json({ ok: false, error: "q is required" });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
  try {
    const found = await spotifySearch(q, limit);
    res.json({
      ok: true,
      result: {
        count: found.tracks.length,
        tracks: found.tracks.map((t) => ({
          title: t.title,
          artist: t.artist,
          album: t.album,
          duration: fmtDuration(t.durationMs),
          durationMs: t.durationMs,
          cover: t.thumb,
          year: t.year,
          tid: t.id,
          spotifyUrl: t.id ? `https://open.spotify.com/track/${t.id}` : null,
          albumType: t.albumType,
          releaseYear: t.year,
          explicit: t.explicit,
          artistId: t.artistIds?.[0] ?? null,
          artistIds: t.artistIds ?? [],
          albumId: t.albumId,
          source: "spotify-web-player",
        })),
        albums: found.albums,
        artists: found.artists,
      },
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message || "spotify search failed" });
  }
});

/* ------------------------------------------------------------
   GET /api/spotify/album?id=<22-char spotify album id>
   Album page data via the catalogue search (same regrouping the
   Lenzo Music app uses): search the album name + main artist and
   return that release's tracks. No invented GraphQL hashes.
   ------------------------------------------------------------ */
scraperRoutes.get("/api/spotify/album", async (req, res) => {
  const id = String(req.query.id ?? "").trim();
  if (!/^[A-Za-z0-9]{22}$/.test(id)) return res.status(400).json({ ok: false, error: "a 22-char spotify album id is required" });
  try {
    // 1) locate the album via its share URL oEmbed (title + artist)
    const oe = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/album/${id}`)
      .then((r) => (r.ok ? r.json() : null));
    const title = oe?.title || "";
    // oEmbed title is the album name; search it and pick the release
    // whose tracks dominate the result set.
    const found = await spotifySearch(title, 40);
    const groups = new Map();
    for (const t of found.tracks) {
      const key = `${(t.album || "").toLowerCase()}::${(t.artistIds?.[0] || t.artist || "").toLowerCase()}`;
      if (!groups.has(key)) groups.set(key, { album: t.album, albumId: t.albumId, albumType: t.albumType, year: t.year, artist: t.artist, cover: t.thumb, tracks: [] });
      groups.get(key).tracks.push(t);
    }
    const best =
      [...groups.values()].find((g) => g.albumId === id) ??
      [...groups.values()].sort((a, b) => b.tracks.length - a.tracks.length)[0] ??
      null;
    if (!best) return res.status(404).json({ ok: false, error: "album not found in catalogue search" });
    res.json({
      ok: true,
      result: {
        id: best.albumId || id,
        name: best.album,
        artist: best.artist,
        albumType: best.albumType,
        year: best.year,
        cover: best.cover,
        totalTracks: best.tracks.length,
        tracks: best.tracks,
      },
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message || "album lookup failed" });
  }
});

/* ------------------------------------------------------------
   GET /api/music/playlist?url=<open.spotify.com/playlist/...>
   Fixes the null title/owner/cover: real metadata straight from
   Spotify's pathfinder API, up to 200 tracks, Spotify ids.
   ------------------------------------------------------------ */
scraperRoutes.get("/api/music/playlist", async (req, res) => {
  const url = String(req.query.url ?? "").trim();
  if (!url) return res.status(400).json({ ok: false, error: "url is required" });
  try {
    const imported = await importSpotifyPlaylist(url);
    res.json({
      ok: true,
      result: {
        title: imported.name,
        owner: imported.owner,
        description: imported.description,
        totalCount: imported.totalCount,
        tracks: imported.tracks.map((t) => ({
          id: t.id,
          title: t.title,
          artist: t.artist,
          album: t.album,
          duration: t.duration,
          durationMs: t.durationMs,
          thumbnail: t.artwork,
          explicit: t.explicit,
          spotifyUrl: t.url,
        })),
      },
    });
  } catch (err) {
    const status = err instanceof SpotifyImportError && err.permanent ? 404 : 502;
    res.status(status).json({ ok: false, error: err.message || "playlist import failed", permanent: err instanceof SpotifyImportError ? err.permanent : false });
  }
});

/* ------------------------------------------------------------
   GET /api/spotify/stream?url=<spotify track url or tunnel url>
   Full MP3 with REAL Range support (206 + Accept-Ranges), so
   <audio> elements can seek. Accepts either a Spotify track URL
   (resolves through your existing download chain) or a direct
   tunnel/MP3 url from /api/spotify/download.
   ------------------------------------------------------------ */
scraperRoutes.get("/api/spotify/stream", async (req, res) => {
  const raw = String(req.query.url ?? "").trim();
  if (!raw) return res.status(400).json({ ok: false, error: "url is required" });

  let target = raw;
  const tid = trackIdFromUrl(raw);
  if (tid) {
    // Resolve through THIS server's own download endpoint (internal
    // fetch, keeps your existing chain + verification in place).
    const base = `${req.protocol}://${req.get("host")}`;
    try {
      const r = await fetch(`${base}/api/spotify/download?url=${encodeURIComponent(raw)}`);
      const j = await r.json().catch(() => null);
      const dl = j?.result?.download;
      if (!dl) return res.status(502).json({ ok: false, error: "download chain returned no url" });
      target = dl;
    } catch (err) {
      return res.status(502).json({ ok: false, error: `resolve failed: ${err.message}` });
    }
  }
  await proxyWithRange(target, req, res);
});
