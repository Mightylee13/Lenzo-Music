// ============================================================
// SPOTIFY PLAYLIST IMPORTER — reads any public playlist URL and
// returns the REAL title, owner, description and up to 200
// tracks (with Spotify track ids). This replaces spotsaver.net
// and fixes the null title/owner their current chain returns.
// Ported from the Lenzo Music app (src/lib/api/spotifyPlaylist.ts).
// Node 18+, zero deps.
// ============================================================

const PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v1/query";
const PATHFINDER_PLAYLIST_HASH = "86dde7b9d9356e2369414647cf6950cfed96e778e129cfdfc99aea6c1613b3b0";
const SPOTIFY_APP_VERSION = "1.3.3.52.gba294495";
const TOKEN_EMBED_URL = "https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36";
const MAX_TRACKS = 200;
const PAGE_LIMIT = 100;

export class SpotifyImportError extends Error {
  /** true when the playlist itself can't be seen (private/deleted) vs transient */
  constructor(message, permanent) {
    super(message);
    this.name = "SpotifyImportError";
    this.permanent = Boolean(permanent);
  }
}

export function extractPlaylistId(url) {
  const trimmed = String(url || "").trim();
  const match = trimmed.match(/(?:playlist[/:])([A-Za-z0-9]{22})/) ?? trimmed.match(/^([A-Za-z0-9]{22})$/);
  if (!match) throw new SpotifyImportError(`No playlist ID found in: ${trimmed}`, true);
  return match[1];
}

async function fetchText(url, { timeoutMs = 25000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.text();
  } finally { clearTimeout(t); }
}

const NEXT_DATA_RE = /<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;

/**
 * Anonymous web-player token, read from a public track embed's
 * __NEXT_DATA__. No credentials, no TOTP needed for this endpoint.
 */
export async function exchangePathfinderToken() {
  const html = await fetchText(TOKEN_EMBED_URL, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Accept: "text/html,application/xhtml+xml" },
  });
  const match = NEXT_DATA_RE.exec(html);
  if (!match) throw new Error("Spotify page did not expose __NEXT_DATA__ (layout changed).");
  const state = JSON.parse(match[1]);
  const session = state?.props?.pageProps?.state?.settings?.session;
  if (!session?.accessToken) throw new SpotifyImportError("Spotify did not provide a usable public-playlist session.", false);
  return { token: session.accessToken };
}

function playlistQuery(pid, offset, limit) {
  const variables = {
    uri: `spotify:playlist:${pid}`,
    offset,
    limit,
    enableWatchFeedEntrypoint: false,
    includeEpisodeContentRatingsV2: false,
  };
  const params = new URLSearchParams({
    operationName: "fetchPlaylist",
    variables: JSON.stringify(variables),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: PATHFINDER_PLAYLIST_HASH } }),
  });
  return `${PATHFINDER_URL}?${params}`;
}

async function pathfinderPage(pid, offset, limit, session) {
  const url = playlistQuery(pid, offset, limit);
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 30000);
      try {
        res = await fetch(url, {
          headers: {
            accept: "application/json", "accept-language": "en-US,en;q=0.9",
            authorization: `Bearer ${session.token}`,
            "app-platform": "WebPlayer", "spotify-app-version": SPOTIFY_APP_VERSION,
            origin: "https://open.spotify.com", referer: "https://open.spotify.com/",
          },
          signal: ctrl.signal,
        });
      } finally { clearTimeout(t); }
    } catch {
      if (attempt < 2) { Object.assign(session, await exchangePathfinderToken()); continue; }
      throw new SpotifyImportError("Could not reach Spotify (network error). Try again.", false);
    }
    if (res.status === 401 || res.status === 403) {
      if (attempt < 2) { Object.assign(session, await exchangePathfinderToken()); continue; }
      throw new SpotifyImportError("Spotify rejected the anonymous session.", false);
    }
    if (res.status === 429) throw new SpotifyImportError("Spotify is rate-limiting playlist imports — wait a minute and retry.", false);
    if (!res.ok) {
      if (res.status >= 500 && attempt < 2) { Object.assign(session, await exchangePathfinderToken()); continue; }
      throw new SpotifyImportError(`Spotify playlist query failed (${res.status}).`, false);
    }
    const body = await res.json().catch(() => ({}));
    if (body.errors?.length) throw new SpotifyImportError(body.errors.map((e) => e.message ?? "query failed").join("; "), false);
    const entity = body.data?.playlistV2;
    if (!entity) throw new SpotifyImportError("Spotify returned no public playlist data.", false);
    if (entity.__typename === "NotFound") {
      throw new SpotifyImportError("Playlist not found — it may be private, deleted, or region-locked.", true);
    }
    return entity;
  }
  throw new SpotifyImportError("Spotify rate-limited playlist import after retries.", false);
}

function normalizeTrack(row) {
  const track = row?.itemV2?.data;
  if (!track?.name || !track.uri) return null;
  const artistNames = (track.artists?.items ?? []).map((a) => a.profile?.name).filter(Boolean);
  const artist = artistNames.join(", ");
  if (!artist) return null;
  const album = track.albumOfTrack ?? {};
  const coverSources = (album.coverArt?.sources ?? []).filter((s) => s?.url);
  const artwork = coverSources.sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url ?? null;
  const trackId = track.uri.split(":").pop();
  if (!trackId) return null;
  const durationMs = track.trackDuration?.totalMilliseconds ?? 0;
  return {
    id: trackId,
    title: track.name,
    artist,
    artistIds: (track.artists?.items ?? []).map((a) => (a.uri || "").split(":")[2]).filter(Boolean),
    album: album.name || null,
    albumId: (album.uri || "").split(":")[2] || null,
    durationMs,
    duration: durationMs > 0 ? fmtDuration(durationMs) : null,
    artwork,
    explicit: track.contentRating?.label === "EXPLICIT",
    url: `https://open.spotify.com/track/${trackId}`,
  };
}

function fmtDuration(ms) {
  const t = Math.floor(ms / 1000);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

/**
 * Import a public Spotify playlist.
 * @returns {{name, owner, description, totalCount, tracks:Array}}
 */
export async function importSpotifyPlaylist(url) {
  const pid = extractPlaylistId(url);
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetchViaPathfinder(pid);
    } catch (err) {
      lastError = err;
      if (err instanceof SpotifyImportError && err.permanent) break;
    }
  }
  throw lastError ?? new SpotifyImportError("Spotify import failed.", false);
}

async function fetchViaPathfinder(pid) {
  const session = await exchangePathfinderToken();
  let offset = 0;
  let total = 0;
  const tracks = [];
  let name = "";
  let owner = null;
  let description = null;

  while (tracks.length < MAX_TRACKS) {
    const limit = Math.min(PAGE_LIMIT, MAX_TRACKS - tracks.length);
    const entity = await pathfinderPage(pid, offset, limit, session);
    const rows = entity.content?.items ?? [];

    if (!name) {
      name = entity.name ?? "";
      owner = entity.ownerV2?.data?.name ?? entity.ownerV2?.data?.display_name ?? null;
      description = entity.description ?? null;
      total = entity.content?.totalCount ?? 0;
    }
    for (const row of rows) {
      const track = normalizeTrack(row);
      if (track && !tracks.some((t) => t.id === track.id)) tracks.push(track);
      if (tracks.length >= MAX_TRACKS) break;
    }
    offset += rows.length;
    if (!rows.length || (total && offset >= total) || rows.length < limit) break;
  }

  if (!tracks.length) throw new SpotifyImportError("This playlist has no importable songs or is not public.", true);
  return { name: name || "Imported playlist", owner, description, totalCount: total || tracks.length, tracks };
}
