import type { Album, Artist, SearchResults, Track } from "@/types";

/**
 * Lenzo API (Render-hosted) — direct Spotify web-player scrapers.
 * Primary source for search + playback; the engine stays as fallback.
 */

export const LENZO_API_BASE = (
  process.env.LENZO_API_BASE || "https://lenzo-api-860w.onrender.com"
).replace(/\/+$/, "");

const SEARCH_TIMEOUT_MS = 12000;
// A lenzo stream probe that hasn't answered in 10 s is almost always a
// cold Render instance grinding through its converter chain — give up and
// let the engine hedge win instead of sitting on a 20 s dead wire.
const PROBE_TIMEOUT_MS = 10000;
const PROBE_RANGE = "bytes=0-2047";

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) throw new Error(`lenzo ${res.status} ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

function parseDuration(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === "string") {
    const parts = value.split(":").map((p) => parseInt(p, 10));
    if (parts.length === 2 && parts.every((n) => Number.isFinite(n))) return parts[0] * 60 + parts[1];
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

export interface LenzoTrackMeta {
  releaseDate?: string;
  albumType?: Track["albumType"];
  trackNumber?: number;
  totalTracks?: number;
  /** Spotify play count (exact integer) when the endpoint reports it. */
  playCount?: number;
  durationMs?: number;
}

/**
 * Full single-track metadata from the lenzo web-player scrapers
 * (/api/spotify/track): Spotify-native EXACT releaseDate, albumType,
 * trackNumber, play count — cached 30 minutes per track on their side.
 * Accepts a bare 22-char track id. Returns null on any failure so callers
 * can treat it as pure enrichment.
 */
export async function lenzoTrackMeta(trackId: string): Promise<LenzoTrackMeta | null> {
  const tid = String(trackId || "").trim();
  if (!/^[A-Za-z0-9]{10,40}$/.test(tid)) return null;
  try {
    const url = `${LENZO_API_BASE}/api/spotify/track?url=${encodeURIComponent(tid)}`;
    const payload = await fetchJson<{ result?: Record<string, unknown> } & Record<string, unknown>>(url, 6000);
    const r = (payload.result ?? payload) as Record<string, unknown>;
    const out: LenzoTrackMeta = {};
    const rd = typeof r.releaseDate === "string" ? r.releaseDate.slice(0, 10) : undefined;
    if (rd && /^\d{4}-\d{2}-\d{2}$/.test(rd)) out.releaseDate = rd;
    const at = typeof r.albumType === "string" ? r.albumType.toLowerCase() : "";
    if (at === "album" || at === "single" || at === "ep") out.albumType = at;
    const tn = typeof r.trackNumber === "number" ? r.trackNumber : 0;
    if (tn > 0) out.trackNumber = tn;
    const tt = typeof r.totalTracks === "number" ? r.totalTracks : 0;
    if (tt > 0) out.totalTracks = tt;
    // Play count arrives as a numeric string ("30528040"); a plain number is accepted too.
    const pcRaw = r.playcount ?? r.playCount;
    const pc = typeof pcRaw === "string" ? parseInt(pcRaw.replace(/[^\d]/g, ""), 10) : typeof pcRaw === "number" ? Math.round(pcRaw) : 0;
    if (Number.isFinite(pc) && pc > 0) out.playCount = pc;
    const dm = typeof r.durationMs === "number" ? Math.round(r.durationMs) : 0;
    if (dm > 0) out.durationMs = dm;
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export function slugifyText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function normalizeReleaseDate(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 1900) return `${Math.floor(value)}-01-01`;
  if (typeof value !== "string" || !value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  if (/^\d{4}$/.test(value)) return `${value}-01-01`;
  return undefined;
}

function albumTypeLower(value: unknown): "album" | "single" | "ep" | "compilation" {
  const v = typeof value === "string" ? value.toLowerCase() : "";
  if (v === "single") return "single";
  if (v === "ep") return "ep";
  if (v === "compilation") return "compilation";
  return "album";
}

interface LenzoSearchRow {
  title?: string | null;
  artist?: string | null;
  artistIds?: (string | null)[] | null;
  album?: string | null;
  albumId?: string | null;
  albumType?: string | null;
  date?: string | null;
  releaseDate?: string | null;
  explicit?: boolean | null;
  duration?: string | null;
  cover?: string | null;
  tid?: string | null;
  spotifyUrl?: string | null;
}

interface LenzoSearchResult {
  tracks?: LenzoSearchRow[] | null;
  albums?: {
    id?: string | null;
    name?: string | null;
    type?: string | null;
    /** Newer payloads send the release kind here ("Album"/"Single"/"EP"). */
    albumType?: string | null;
    year?: string | null;
    image?: string | null;
    artists?: { id?: string | null; name?: string | null }[] | null;
  }[] | null;
  artists?: {
    id?: string | null;
    name?: string | null;
    image?: string | null;
    followers?: number | null;
  }[] | null;
}

interface LenzoSearchResponse {
  ok?: boolean;
  result?: LenzoSearchResult;
}

export async function lenzoSearch(q: string, limit = 24, offset = 0): Promise<SearchResults> {
  const term = (q || "").trim();
  if (!term) return { tracks: [], albums: [], artists: [], playlists: [], podcasts: [], total: 0 };
  // The upstream accepts limit 1-50 and a non-negative offset — clamp so
  // paged callers can never build a 400 URL.
  const capped = Math.min(50, Math.max(1, Math.round(limit)));
  const start = Math.max(0, Math.round(offset) || 0);
  // warm=1: lenzo pre-mints stream links for the top 3 results in the
  // background, so playing one of them right after skips the 5-20s cold
  // resolve and starts in ~1-3s. Costs lenzo nothing at answer time.
  const url = `${LENZO_API_BASE}/api/spotify/search?q=${encodeURIComponent(term)}&limit=${capped}&offset=${start}&warm=1`;
  const payload = await fetchJson<LenzoSearchResponse>(url, SEARCH_TIMEOUT_MS);
  const data = payload?.result ?? {};

  const tracks: Track[] = (data.tracks || [])
    .filter((row) => row && row.tid && row.title)
    .map((row) => {
      const tid = String(row.tid);
      const releaseDate = normalizeReleaseDate(row.releaseDate) ?? normalizeReleaseDate(row.date);
      return {
        id: `tr_sp_${tid}`,
        title: String(row.title),
        artist: row.artist || "Unknown artist",
        artistId: row.artistIds && row.artistIds[0] ? String(row.artistIds[0]) : undefined,
        album: row.album || undefined,
        albumId: row.albumId || undefined,
        duration: parseDuration(row.duration),
        artwork: row.cover || "",
        source: "spotify",
        url: row.spotifyUrl || `https://open.spotify.com/track/${tid}`,
        providerId: tid,
        explicit: Boolean(row.explicit) || undefined,
        releaseDate,
        albumType: row.albumType ? (albumTypeLower(row.albumType) as Track["albumType"]) : undefined,
      } satisfies Track;
    });

  const albums: Album[] = (data.albums || [])
    .filter((row) => row && row.id && row.name)
    .map((row) => {
      const mainArtist = row.artists && row.artists[0] && row.artists[0].name ? String(row.artists[0].name) : "Various Artists";
      const artistId = row.artists && row.artists[0] && row.artists[0].id ? String(row.artists[0].id) : undefined;
      return {
        id: `al_${slugifyText(row.name as string)}-${slugifyText(mainArtist)}`,
        title: String(row.name),
        artist: mainArtist,
        artistId,
        artwork: row.image || "",
        year: row.year ? parseInt(row.year, 10) || undefined : undefined,
        // Older payloads used `type`, newer ones `albumType` (capitalized —
        // albumTypeLower normalizes). Missing both must NOT collapse every
        // EP/single into "Album".
        type: albumTypeLower(row.type ?? row.albumType),
        trackCount: 0,
        duration: 0,
        source: "spotify",
        url: `https://open.spotify.com/album/${row.id}`,
        releaseDate: normalizeReleaseDate(row.year),
      } satisfies Album;
    });

  const artists: Artist[] = (data.artists || [])
    .filter((row) => row && row.id && row.name)
    .map((row) => ({
      id: `ar_sp_${row.id}`,
      name: String(row.name),
      image: row.image || "",
      source: "spotify" as const,
      url: `https://open.spotify.com/artist/${row.id}`,
    }));

  return {
    tracks,
    albums,
    artists,
    playlists: [],
    podcasts: [],
    total: tracks.length + albums.length + artists.length,
  };
}

/* ============================================================
   LYRICS — lenzo /api/spotify/lyrics (LRCLIB via their server:
   a different IP for when LRCLIB rate-limits ours)
   ============================================================ */

export interface LenzoLyrics {
  synced: string | null;
  plain: string | null;
}

interface LenzoLyricsResult {
  available?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

/** LRCLIB lyrics (plain + synced) via the lenzo API. Throws on failure. */
export async function lenzoLyrics(title: string, artist: string): Promise<LenzoLyrics> {
  const url = `${LENZO_API_BASE}/api/spotify/lyrics?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`;
  const payload = await fetchJson<{ result?: LenzoLyricsResult }>(url, 12000);
  const r = payload?.result;
  if (!r?.available) throw new Error("lenzo lyrics: none available");
  return {
    synced: typeof r.syncedLyrics === "string" && r.syncedLyrics.trim() ? r.syncedLyrics : null,
    plain: typeof r.plainLyrics === "string" && r.plainLyrics.trim() ? r.plainLyrics : null,
  };
}

/* ============================================================
   ARTIST PROFILE — lenzo /api/spotify/artist: everything Spotify
   shows on an artist profile in one request (web-player API):
   official biography + social links, the Artist Pick, follower +
   monthly-listener counts, world rank + top cities, avatar +
   header images, top tracks with playcounts, popular releases,
   latest release, fans-also-like. Cached 1 hour per artist on
   their side. Accepts an artist URL/id or a track URL/id.
   ============================================================ */

export interface LenzoArtistPick {
  type?: string;
  kind?: string;
  title?: string;
  subtitle?: string;
  comment?: string;
  id?: string;
  url?: string;
  image?: string;
}

export interface LenzoRelease {
  id?: string;
  name?: string;
  type?: string;
  year?: number;
  releaseDate?: string;
  label?: string | null;
  trackCount?: number | null;
  cover?: string;
  url?: string;
}

export interface LenzoArtistProfile {
  artistId: string;
  name: string;
  verified: boolean;
  avatar?: string;
  header?: string;
  biography?: string;
  externalLinks?: { name: string; url: string }[];
  pick?: LenzoArtistPick | null;
  stats?: {
    followers?: number;
    monthlyListeners?: number;
    worldRank?: number;
    topCities?: { city: string; country: string; listeners: number }[];
  };
  topTracks?: {
    id: string;
    title: string;
    artist: string;
    albumId?: string;
    durationMs?: number;
    explicit?: boolean;
    playcount?: number | string;
    cover?: string;
    url?: string;
  }[];
  popularReleases?: LenzoRelease[];
  latestRelease?: LenzoRelease | null;
  appearsOn?: LenzoRelease[];
  fansAlsoLike?: { id: string; name: string; image?: string; url?: string }[];
}

/** Lenzo release dates arrive non-padded ("2025-3-31") — normalise or drop. */
function padLenzoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(value.trim());
  if (m) {
    const [, y, mo, d] = m;
    return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  return undefined;
}

function mapLenzoRelease(r: LenzoRelease): LenzoRelease {
  return { ...r, releaseDate: padLenzoDate(r.releaseDate) };
}

/** Full Spotify artist profile. Null on any failure so callers can fall back. */
export async function lenzoArtistProfile(artistIdOrUrl: string): Promise<LenzoArtistProfile | null> {
  const key = String(artistIdOrUrl || "").trim();
  if (!key || !/^[A-Za-z0-9:/.\-?=&]{10,120}$/.test(key)) return null;
  try {
    const url = `${LENZO_API_BASE}/api/spotify/artist?url=${encodeURIComponent(key)}`;
    const payload = await fetchJson<{ result?: LenzoArtistProfile } & Partial<LenzoArtistProfile>>(url, 15000);
    const r = (payload?.result ?? (payload as unknown)) as LenzoArtistProfile;
    if (!r?.artistId || !r?.name) return null;
    return {
      ...r,
      pick: r.pick ? { ...r.pick, image: r.pick.image || undefined } : null,
      latestRelease: r.latestRelease ? mapLenzoRelease(r.latestRelease) : null,
      popularReleases: (r.popularReleases ?? []).filter((x) => x && x.name).map(mapLenzoRelease),
      appearsOn: (r.appearsOn ?? []).filter((x) => x && x.name).map(mapLenzoRelease),
    };
  } catch {
    return null;
  }
}

/* ============================================================
   ARTIST BIO — lenzo /api/music/artist-bio (now anchored on the
   OFFICIAL Spotify biography, with real follower + monthly-listener
   counts and social links; Deezer/MusicBrainz fill the rest)
   ============================================================ */

export interface LenzoArtistBio {
  name: string;
  biography: string;
  /** "spotify" when the official profile bio came through. */
  biographySource?: string;
  genre?: string;
  thumbnail?: string;
  /** Artist photo from Deezer (real artist portrait, 500x500). */
  deezerPicture?: string;
  banner?: string;
  website?: string;
  country?: string;
  /** "Person" | "Group" — from MusicBrainz. */
  artistType?: string;
  formedYear?: number;
  genres?: string[];
  /** Deezer fan count — a real, live follower-style statistic. */
  fans?: number;
  deezerAlbums?: number;
  spotifyUrl?: string;
  /** Real Spotify counts (name lookup). */
  spotifyFollowers?: number;
  spotifyMonthlyListeners?: number;
  socialLinks?: { name: string; url: string }[];
}

/** In-process memo (30 min) so artist page views don't re-hit the API. */
const bioMemo = new Map<string, { value: LenzoArtistBio | null; expires: number }>();

/** Biography + genre for an artist name. Null when nothing found. */
export async function lenzoArtistBio(name: string): Promise<LenzoArtistBio | null> {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  const hit = bioMemo.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  try {
    const url = `${LENZO_API_BASE}/api/music/artist-bio?artist=${encodeURIComponent(name.trim())}`;
    const payload = await fetchJson<{
      result?: {
        name?: string | null;
        biography?: string | null;
        biographySource?: string | null;
        genre?: string | null;
        thumbnail?: string | null;
        banner?: string | null;
        website?: string | null;
        country?: string | null;
        artistType?: string | null;
        formedYear?: number | null;
        genres?: string[] | null;
        spotifyUrl?: string | null;
        spotifyFollowers?: number | null;
        spotifyMonthlyListeners?: number | null;
        socialLinks?: { name?: string | null; url?: string | null }[] | null;
        deezer?: { fans?: number | null; albums?: number | null; picture?: string | null } | null;
      };
    }>(url, 12000);
    const r = payload?.result;
    const biography = r?.biography && r.biography.trim() ? r.biography : undefined;
    const deezerPicture = r?.deezer?.picture || undefined;
    const thumbnail = r?.thumbnail || undefined;
    // Biography is the anchor, but a picture-only hit is still valuable
    // for the artist card — return it rather than dropping everything.
    const value: LenzoArtistBio | null =
      biography || thumbnail || deezerPicture
        ? {
            name: r?.name || name,
            biography: biography || "",
            biographySource: r?.biographySource || undefined,
            genre: r?.genre || undefined,
            thumbnail,
            deezerPicture,
            banner: r?.banner || undefined,
            website: r?.website || undefined,
            country: r?.country || undefined,
            artistType: r?.artistType || undefined,
            formedYear: typeof r?.formedYear === "number" && r.formedYear > 1900 ? r.formedYear : undefined,
            genres: Array.isArray(r?.genres) ? r.genres.filter((g): g is string => Boolean(g)).slice(0, 4) : undefined,
            fans: typeof r?.deezer?.fans === "number" && r.deezer.fans > 0 ? r.deezer.fans : undefined,
            deezerAlbums: typeof r?.deezer?.albums === "number" && r.deezer.albums > 0 ? r.deezer.albums : undefined,
            spotifyUrl: r?.spotifyUrl || undefined,
            spotifyFollowers: typeof r?.spotifyFollowers === "number" && r.spotifyFollowers > 0 ? r.spotifyFollowers : undefined,
            spotifyMonthlyListeners:
              typeof r?.spotifyMonthlyListeners === "number" && r.spotifyMonthlyListeners > 0 ? r.spotifyMonthlyListeners : undefined,
            socialLinks: Array.isArray(r?.socialLinks)
              ? r.socialLinks
                  .filter((l): l is { name: string; url: string } => Boolean(l?.url))
                  .map((l) => ({ name: l.name || "Link", url: l.url }))
                  .slice(0, 6)
              : undefined,
          }
        : null;
    bioMemo.set(key, { value, expires: Date.now() + 30 * 60 * 1000 });
    return value;
  } catch {
    // Do not memo failures — the next view retries (the API may have been cold).
    return null;
  }
}

/* ============================================================
   PLAYLIST IMPORT — lenzo /api/music/playlist (direct web-player
   API on their side: real title/owner, up to 200 tracks)
   ============================================================ */

export interface LenzoPlaylistTrack {
  tid?: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  albumId?: string | null;
  cover?: string | null;
  thumbnail?: string | null;
  duration?: number | string | null;
  explicit?: boolean | null;
  spotifyUrl?: string | null;
}

export interface LenzoPlaylist {
  title: string;
  owner: string | null;
  description: string | null;
  cover: string | null;
  tracks: Track[];
}

/** Import a Spotify playlist with real metadata via the lenzo API. Throws on failure. */
export async function lenzoPlaylist(url: string): Promise<LenzoPlaylist> {
  const pid = extractSpotifyPlaylistId(url);
  const res = await fetchJson<{ result?: { title?: string | null; owner?: string | null; description?: string | null; cover?: string | boolean | null; tracks?: LenzoPlaylistTrack[] | null } }>(
    `${LENZO_API_BASE}/api/music/playlist?url=${encodeURIComponent(`https://open.spotify.com/playlist/${pid}`)}`,
    30000,
  );
  const r = res?.result;
  const rows = r?.tracks ?? [];
  if (!r || rows.length === 0) throw new Error("lenzo playlist: no tracks");

  const tracks: Track[] = rows
    .filter((row) => row && row.tid && row.title)
    .map((row) => {
      const tid = String(row.tid);
      return {
        id: `tr_sp_${tid}`,
        title: String(row.title),
        artist: row.artist || "Unknown artist",
        album: row.album || undefined,
        albumId: row.albumId || undefined,
        duration: parseDuration(row.duration),
        artwork: row.cover || row.thumbnail || "",
        source: "spotify",
        url: row.spotifyUrl || `https://open.spotify.com/track/${tid}`,
        providerId: tid,
        explicit: Boolean(row.explicit) || undefined,
      } satisfies Track;
    });
  if (!tracks.length) throw new Error("lenzo playlist: no usable tracks");

  return {
    title: r.title || "Imported playlist",
    owner: typeof r.owner === "string" && r.owner ? r.owner : null,
    description: typeof r.description === "string" && r.description ? r.description : null,
    cover: typeof r.cover === "string" && r.cover ? r.cover : null,
    tracks,
  };
}

/** Bare playlist id from any Spotify playlist URL/URI/id (lenzo needs a URL). */
export function extractSpotifyPlaylistId(url: string): string {
  const match = url.trim().match(/(?:playlist[/:])([A-Za-z0-9]{22})/) ?? url.trim().match(/^([A-Za-z0-9]{22})$/);
  if (!match) throw new Error(`No playlist ID found in: ${url}`);
  return match[1];
}
/** Best-effort Spotify URL for a track (lenzo stream needs one). */
export function spotifyUrlForTrack(track: Track): string | null {
  if (track.url && /^https:\/\/open\.spotify\.com\/(intl-[a-z]+\/)?track\//.test(track.url)) return track.url;
  const fromId = /^tr_sp_(.+)$/.exec(track.id);
  if (fromId) return `https://open.spotify.com/track/${fromId[1]}`;
  if (track.providerId && /^[A-Za-z0-9]{22}$/.test(track.providerId)) {
    return `https://open.spotify.com/track/${track.providerId}`;
  }
  return null;
}

export interface ResolvedViaLenzo {
  audioUrl: string;
  duration?: number;
  quality: string;
  provider: "lenzo";
}

/**
 * Failure-triggered warm kicks, deduped per track (30s window): a lenzo
 * stream 502 means their conversion for this track is cold/starting — the
 * stream endpoint does not wait for the job. Kicking the warm job at that
 * moment keeps lenzo converting server-side, so the next attempt (the
 * client's leash retry ~14s later, or the user's next tap) finds a warm
 * link instead of failing into the same cold window again. This is the
 * difference between "plays after a long time" and "plays on the retry".
 */
const warmKicks = new Map<string, number>();

function kickLenzoWarm(sp: string, q: string): void {
  if (warmKicks.size > 200) warmKicks.clear();
  const last = warmKicks.get(sp) ?? 0;
  if (Date.now() - last < 30_000) return;
  warmKicks.set(sp, Date.now());
  void warmLenzoTrack(sp, q).catch(() => undefined);
}

/**
 * Resolve a Spotify track through lenzo-api's stream endpoint.
 * Probes the first bytes to confirm real audio before returning the URL.
 * Throws on failure so hedgedResolve falls through to the engine/backup.
 */
export async function resolveViaLenzo(track: Track, quality = "256"): Promise<ResolvedViaLenzo> {
  const sp = spotifyUrlForTrack(track);
  if (!sp) throw new Error("lenzo: no spotify url for track");
  // quality: lenzo serves the same track at 320/256/96/64 kbps (each
  // cached separately on their side) — the app's quality preference
  // picks the bitrate (default 256, set in the profile).
  const q = quality === "320" || quality === "96" || quality === "64" ? quality : "256";
  const streamUrl = `${LENZO_API_BASE}/api/spotify/stream?url=${encodeURIComponent(sp)}&quality=${q}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(streamUrl, { headers: { Range: PROBE_RANGE }, signal: ctrl.signal });
    if (res.status !== 200 && res.status !== 206) {
      if (res.status >= 500 || res.status === 429) kickLenzoWarm(sp, q);
      throw new Error(`lenzo stream ${res.status}`);
    }
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (!type.startsWith("audio/")) {
      throw new Error(`lenzo stream content-type ${type || "unknown"}`);
    }
    // Length band: their converter chain sometimes answers with a 15-30s
    // clip or preview. The headers still say audio/mpeg, but the byte
    // count cannot lie — even at the lowest served bitrate (64 kbps =
    // 8000 B/s) a full-length file out-sizes any clip. A 206's total comes
    // from content-range; a 200's content-length IS the total.
    const contentLen = parseInt(res.headers.get("content-length") || "", 10);
    const rangeTotal = /^bytes \d+-\d+\/(\d+)$/.exec(res.headers.get("content-range") || "")?.[1];
    const totalBytes = rangeTotal ? Number(rangeTotal) : res.status === 200 ? contentLen : NaN;
    if (track.duration && Number.isFinite(totalBytes) && totalBytes > 0) {
      const estMaxSec = totalBytes / 8000;
      if (estMaxSec < track.duration * 0.7) {
        throw new Error(`lenzo stream is a clip (${Math.round(estMaxSec)}s max, song is ${track.duration}s)`);
      }
    }
    // A ranged 206 legitimately carries a small content-length (the probe
    // asks for 2 KiB) — only guard FULL 200 responses against error pages.
    if (res.status === 200 && Number.isFinite(contentLen) && contentLen < 4096) {
      throw new Error("lenzo stream too small, likely not audio");
    }
    try {
      await res.body?.cancel();
    } catch {
      // body already consumed or unavailable — the probe result still stands
    }
    return {
      audioUrl: streamUrl,
      duration: track.duration,
      quality: "MP3",
      provider: "lenzo",
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================
   HOME FEED — lenzo /api/spotify/home (v1.17): Spotify's own
   home arrangement in one call — greeting note plus every
   section in Spotify's order (Trending songs, Popular artists,
   Popular albums and singles, Popular radio, Featured Charts),
   unified cards {type,id,title,subtitle,image,explicit,url}.
   Cached 1h on their side.
   ============================================================ */

export interface LenzoHomeCard {
  type: string;
  id: string;
  title: string;
  subtitle?: string | null;
  image?: string | null;
  explicit?: boolean;
  url?: string | null;
}

export interface LenzoHomeSection {
  title: string;
  items: LenzoHomeCard[];
}

export interface LenzoHome {
  greeting?: string;
  note?: string;
  sections: LenzoHomeSection[];
}

/** Spotify's home feed. Null on any failure so callers can fall back. */
export async function lenzoHome(): Promise<LenzoHome | null> {
  try {
    const payload = await fetchJson<{ result?: LenzoHome } & Partial<LenzoHome>>(
      `${LENZO_API_BASE}/api/spotify/home`,
      20000,
    );
    const r = (payload?.result ?? (payload as unknown)) as LenzoHome;
    if (!r || !Array.isArray(r.sections) || r.sections.length === 0) return null;
    return {
      greeting: r.greeting,
      note: r.note,
      sections: r.sections
        .filter((s) => s && Array.isArray(s.items) && s.items.length > 0)
        .map((s) => ({ title: String(s.title ?? ""), items: s.items.filter((i) => i && i.id && i.title) })),
    };
  } catch {
    return null;
  }
}

/* ============================================================
   SEARCH SUGGEST — lenzo /api/spotify/search-suggest (v1.15,
   cleaned up in v1.16): Spotify's own dropdown — the typed
   query first, then relevance-ordered entity hits (artists with
   images and real Spotify ids, tracks, albums, playlists…).
   Cached 10min per query on their side, ~0.5s warm.
   ============================================================ */

export interface LenzoSuggestion {
  /** "query" completions + entity types ("artist", "track", "album", …). */
  type: string;
  text: string;
  sub?: string | null;
  id?: string | null;
  image?: string | null;
  url?: string | null;
}

/** Spotify-style search suggestions. Empty array on any failure. */
export async function lenzoSearchSuggest(q: string): Promise<LenzoSuggestion[]> {
  const term = String(q || "").trim();
  if (term.length < 2) return [];
  try {
    const payload = await fetchJson<{ result?: { suggestions?: LenzoSuggestion[] } }>(
      `${LENZO_API_BASE}/api/spotify/search-suggest?q=${encodeURIComponent(term)}`,
      10000,
    );
    const list = payload?.result?.suggestions;
    if (!Array.isArray(list)) return [];
    return list.filter((s) => s && typeof s.text === "string" && s.text.trim()).slice(0, 10);
  } catch {
    return [];
  }
}

/* ============================================================
   WARM — lenzo /api/spotify/warm: pre-mint a track's stream
   link in the background so the first play starts in ~1-3s
   instead of 5-20s. Link only, no audio bytes. The link lives
   ~80s; the winning video id is remembered ~6h.
   ============================================================ */

/**
 * Pre-mint the stream link for one track. `url` must be a full
 * open.spotify.com/track/… link (lenzo rejects bare ids here).
 * Resolves true when lenzo accepted the warm job; never throws.
 */
export async function warmLenzoTrack(url: string, quality = "256"): Promise<boolean> {
  const target = String(url || "").trim();
  if (!/^https:\/\/open\.spotify\.com\/track\//.test(target)) return false;
  const q = quality === "320" || quality === "96" || quality === "64" ? quality : "256";
  try {
    await fetchJson(
      `${LENZO_API_BASE}/api/spotify/warm?url=${encodeURIComponent(target)}&quality=${q}`,
      6000,
    );
    return true;
  } catch {
    return false;
  }
}
