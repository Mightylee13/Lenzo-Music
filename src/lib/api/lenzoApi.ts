import type { Album, Artist, SearchResults, Track } from "@/types";

/**
 * Lenzo API (Render-hosted) — direct Spotify web-player scrapers.
 * Primary source for search + playback; the engine stays as fallback.
 */

export const LENZO_API_BASE = (
  process.env.LENZO_API_BASE || "https://lenzo-api-860w.onrender.com"
).replace(/\/+$/, "");

const SEARCH_TIMEOUT_MS = 12000;
const PROBE_TIMEOUT_MS = 20000;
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

export function slugifyText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function normalizeReleaseDate(value: unknown): string | undefined {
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

export async function lenzoSearch(q: string, limit = 24): Promise<SearchResults> {
  const term = (q || "").trim();
  if (!term) return { tracks: [], albums: [], artists: [], playlists: [], podcasts: [], total: 0 };
  const url = `${LENZO_API_BASE}/api/spotify/search?q=${encodeURIComponent(term)}&limit=${limit}`;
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
        type: albumTypeLower(row.type),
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
 * Resolve a Spotify track through lenzo-api's stream endpoint.
 * Probes the first bytes to confirm real audio before returning the URL.
 * Throws on failure so hedgedResolve falls through to the engine/backup.
 */
export async function resolveViaLenzo(track: Track): Promise<ResolvedViaLenzo> {
  const sp = spotifyUrlForTrack(track);
  if (!sp) throw new Error("lenzo: no spotify url for track");
  const streamUrl = `${LENZO_API_BASE}/api/spotify/stream?url=${encodeURIComponent(sp)}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(streamUrl, { headers: { Range: PROBE_RANGE }, signal: ctrl.signal });
    if (res.status !== 200 && res.status !== 206) {
      throw new Error(`lenzo stream ${res.status}`);
    }
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (!type.startsWith("audio/")) {
      throw new Error(`lenzo stream content-type ${type || "unknown"}`);
    }
    // A ranged 206 legitimately carries a small content-length (the probe
    // asks for 2 KiB) — only guard FULL 200 responses against error pages.
    const contentLen = parseInt(res.headers.get("content-length") || "", 10);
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
