// ============================================================
// SPOTIFY CATALOGUE SEARCH — real web-player searchDesktop query.
// Returns tracks / albums / artists with SPOTIFY ids and full
// metadata (album, albumType, year, durationMs, explicit, art).
// This replaces Deezer-matched enrichment: nothing here is null
// when Spotify itself has the row, and the ids are Spotify ids
// usable for artist/album pages.
// Ported from the Lenzo Music engine. Node 18+, zero deps.
// ============================================================
import { getAuth, discoverHash, FALLBACK_HASHES, BASE, APP_VERSION, tf } from "./spotifySession.js";

const SEARCH_TTL_OK = 5 * 60 * 1000;   // good answers cached 5 min
const SEARCH_TTL_FAIL = 30 * 1000;     // failures retried after 30s
const searchCache = new Map();

function evict(m, max = 200) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function bigThumb(sources) {
  if (!Array.isArray(sources) || !sources.length) return null;
  return sources.reduce((a, b) => (((b.width || 0) > (a.width || 0)) ? b : a), sources[0])?.url || null;
}

/**
 * Search the real Spotify catalogue.
 * @returns {{tracks:Array, albums:Array, artists:Array}}
 */
export async function spotifySearch(term, limit = 20) {
  term = (term || "").trim();
  if (!term) return { tracks: [], albums: [], artists: [] };
  const key = `${term.toLowerCase()}::${limit}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.ts < (hit.ok ? SEARCH_TTL_OK : SEARCH_TTL_FAIL)) {
    if (!hit.ok) throw new Error(hit.error || "spotify search failed");
    return hit.value;
  }

  try {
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

    // Session is pre-warmed at boot (see warmScraper) so the FIRST search
    // skips the ~20s cold path (TOTP + bundle scrape).
    const primary = discoverCacheValue() ? [discoverCacheValue(), ...FALLBACK_HASHES] : [...FALLBACK_HASHES];
    let data = await tryHashes(primary);
    if (!data) {
      const fresh = await discoverHash();
      if (fresh) noteDiscovered(fresh);
      if (fresh && !primary.includes(fresh)) data = await tryHashes([fresh]);
    }
    if (!data) throw new Error("Spotify search returned no data");

    const itemsOf = (n) => (Array.isArray(n?.items) ? n.items : []);
    const value = {
      tracks: itemsOf(data.tracksV2).map((i) => {
        const d = i?.item?.data; if (!d) return null;
        const id = (d.uri || "").split(":")[2] || null;
        return {
          id, title: d.name || null,
          artist: (d.artists?.items || []).map((a) => a.profile?.name).filter(Boolean).join(", "),
          artistIds: (d.artists?.items || []).map((a) => (a.uri || "").split(":")[2]).filter(Boolean),
          album: d.albumOfTrack?.name || null,
          albumId: (d.albumOfTrack?.uri || "").split(":")[2] || null,
          albumType: d.albumOfTrack?.type || null,
          year: d.albumOfTrack?.date?.year || null,
          durationMs: d.duration?.totalMilliseconds || 0,
          explicit: d.contentRating?.label === "EXPLICIT",
          thumb: bigThumb(d.albumOfTrack?.coverArt?.sources),
        };
      }).filter(Boolean).slice(0, limit),
      albums: itemsOf(data.albumsV2).map((i) => {
        const d = i?.data; if (!d) return null;
        const id = (d.uri || "").split(":")[2] || null;
        return {
          id, name: d.name || null, type: d.type || null, year: d.date?.year || null,
          image: bigThumb(d.coverArt?.sources),
          artists: (d.artists?.items || []).map((a) => ({ id: (a.uri || "").split(":")[2], name: a.profile?.name })),
        };
      }).filter(Boolean).slice(0, limit),
      artists: itemsOf(data.artists).map((i) => {
        const d = i?.data; if (!d) return null;
        const id = (d.uri || "").split(":")[2] || null;
        return { id, name: d.profile?.name || null, image: bigThumb(d.visuals?.avatarImage?.sources), followers: d.stats?.followers || 0 };
      }).filter(Boolean).slice(0, limit),
    };
    evict(searchCache);
    searchCache.set(key, { ts: Date.now(), ok: true, value });
    return value;
  } catch (err) {
    evict(searchCache);
    searchCache.set(key, { ts: Date.now(), ok: false, value: { tracks: [], albums: [], artists: [] }, error: err.message });
    throw err;
  }
}

// discovered-hash mirror so searchRaw doesn't re-scrape the bundle on
// every call when discovery already succeeded.
let _discovered = null;
export function noteDiscovered(hash) { if (hash) _discovered = hash; }
function discoverCacheValue() { return _discovered; }

/** Warm the session + hash at process boot — call once in your server file. */
export async function warmScraper() {
  try { await getAuth(false); console.log("[spotify] session warmed"); } catch (e) { console.error("[spotify] warm auth failed:", e.message); }
  try { noteDiscovered(await discoverHash()); console.log("[spotify] search hash", _discovered ? "discovered" : "not found — fallbacks in use"); } catch {}
}
