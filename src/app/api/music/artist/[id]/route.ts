import { NextResponse } from "next/server";
import { artistTracksPage, lookupArtist } from "@/lib/api/music";
import { lenzoArtistBio, lenzoArtistProfile, lenzoSearch, lenzoTrackMeta } from "@/lib/api/lenzoApi";
import { slug } from "@/lib/api/normalizers";
import type { Album, Artist, Track } from "@/types";

/**
 * GET /api/music/artist/[id] — `id` is the app-level artist key
 * (`ar_<slug-of-name>`), so the display name is recoverable. Raw
 * Spotify artist ids (and `ar_sp_<id>` keys) also resolve.
 *
 * Primary path: lenzo `/api/spotify/artist` — ONE request with the
 * official biography, verified flag, avatar + header, monthly
 * listeners + followers + top cities, the Artist Pick, top tracks
 * WITH playcounts, popular releases, latest release and fans-also-
 * like (all cached 1h on their side). The paged catalogue source
 * still provides the continuation rows beyond the top tracks.
 *
 * Fallback path (profile unavailable): the fan-out search + bio
 * endpoint + name-matched avatar resolution.
 */

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/** Album-cover images (ab67616d) must never pose as an artist portrait. */
function looksLikeArtistAvatar(url: string | undefined): boolean {
  if (!url) return false;
  return !/i\.scdn\.co\/image\/ab67616d/.test(url);
}

function appAlbumKey(title: string, artistName: string): string {
  return `al_${slug(`${title}-${artistName}`)}`;
}

function releaseToAlbum(r: { name?: string; type?: string; year?: number; releaseDate?: string; trackCount?: number | null; cover?: string }, artistName: string, artistKey: string): Album | null {
  if (!r.name) return null;
  const rawType = String(r.type ?? "").toLowerCase();
  const type = rawType === "single" || rawType === "ep" || rawType === "compilation" ? rawType : "album";
  return {
    id: appAlbumKey(r.name, artistName),
    title: r.name,
    artist: artistName,
    artistId: artistKey,
    artwork: r.cover || "",
    year: r.year,
    type,
    releaseDate: r.releaseDate,
    trackCount: r.trackCount ?? 0,
    duration: 0,
    source: "spotify",
  };
}

/** Exact play counts for the first few fallback-path tracks, capped so a slow lenzo never holds the page. */
async function playCountsFor(tracks: Track[], count = 5): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const targets = tracks.filter((t) => /^tr_sp_/.test(t.id) && t.providerId).slice(0, count);
  if (!targets.length) return out;
  type Attempt = PromiseSettledResult<{ t: Track; meta: Awaited<ReturnType<typeof lenzoTrackMeta>> }>;
  const empty: Attempt[] = [];
  const results = await Promise.race([
    Promise.allSettled(targets.map(async (t) => ({ t, meta: await lenzoTrackMeta(t.providerId!) }))),
    new Promise<Attempt[]>((r) => setTimeout(() => r(empty), 4000)),
  ]);
  for (const r of results) {
    if (r.status !== "fulfilled" || !r.value.meta?.playCount) continue;
    out[r.value.t.id] = r.value.meta.playCount;
    if (r.value.meta.releaseDate) r.value.t.releaseDate = r.value.meta.releaseDate;
  }
  return out;
}

/**
 * Exact catalogue size per artist — walked once through the paged source
 * (25 per page, capped), deduped across id spaces (engine rows and lenzo
 * rows can carry different ids for the same song: same title + ~same
 * duration collapses), then cached 12h. The first request for an artist
 * races the walk against 7s so the page never stalls; the walk keeps
 * running in the background and a later request serves the cached total.
 */
const totalTracksCache = new Map<string, { at: number; total: number }>();
const TOTAL_TRACKS_TTL = 12 * 60 * 60 * 1000;
const TOTAL_TRACKS_MAX_PAGES = 8;

async function totalTracksFor(name: string): Promise<number | null> {
  const q = (name || "").trim();
  const key = slug(q);
  if (!q || !key) return null;
  const hit = totalTracksCache.get(key);
  if (hit && Date.now() - hit.at < TOTAL_TRACKS_TTL) return hit.total;

  const walk = async (): Promise<number | null> => {
    const seenIds = new Set<string>();
    const seenSongs = new Set<string>();
    let offset = 0;
    for (let page = 0; page < TOTAL_TRACKS_MAX_PAGES; page++) {
      const res = await artistTracksPage(q, offset, 25);
      for (const t of res.tracks) {
        if (seenIds.has(t.id)) continue;
        const songKey = `${slug(t.title)}@${Math.round((t.duration || 0) / 3)}`;
        if (seenSongs.has(songKey)) continue;
        seenIds.add(t.id);
        seenSongs.add(songKey);
      }
      if (!res.tracks.length || !res.hasMore || res.nextOffset === null) break;
      offset = res.nextOffset;
    }
    return seenIds.size || null;
  };

  const pending = walk()
    .then((total) => {
      if (total) totalTracksCache.set(key, { at: Date.now(), total });
      return total;
    })
    .catch(() => null);
  return Promise.race([
    pending,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 7000)),
  ]);
}

export async function GET(_request: Request, ctx: RouteContext<"/api/music/artist/[id]">) {
  const { id } = await ctx.params;
  const name = decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " ");
  const nameSlug = slug(name);
  const expectedId = id.startsWith("ar_") ? id : `ar_${slug(id)}`;

  try {
    // ---- Resolve the Spotify artist id (profile endpoint needs it) ----
    let spotifyId: string | null = null;
    const bare = id.startsWith("ar_sp_") ? id.slice(6) : id;
    if (SPOTIFY_ID.test(bare)) {
      spotifyId = bare;
    } else if (name) {
      const rows = await lenzoSearch(name, 6)
        .then((r) => r.artists)
        .catch(() => []);
      // lenzoSearch rows are app-mapped (`ar_sp_<id>`) — strip back to the raw id.
      spotifyId = rows.find((a) => slug(a.name) === nameSlug && a.id)?.id.replace(/^ar_sp_/, "") || null;
    }

    const profile = spotifyId ? await lenzoArtistProfile(spotifyId) : null;

    if (profile) {
      const artistName = profile.name;
      const artistKey = `ar_${slug(artistName)}`;
      const topTracks: Track[] = (profile.topTracks ?? [])
        .filter((t) => t.id && t.title)
        .map((t) => ({
          id: `tr_sp_${t.id}`,
          title: t.title,
          artist: t.artist || artistName,
          artistId: artistKey,
          album: undefined,
          albumId: t.albumId || undefined,
          duration: t.durationMs ? Math.round(t.durationMs / 1000) : 0,
          artwork: t.cover || "",
          source: "spotify",
          url: t.url || `https://open.spotify.com/track/${t.id}`,
          providerId: t.id,
          explicit: t.explicit || undefined,
        } satisfies Track));
      const playCounts: Record<string, number> = {};
      for (const t of profile.topTracks ?? []) {
        const pc = typeof t.playcount === "string" ? parseInt(t.playcount.replace(/[^\d]/g, ""), 10) : typeof t.playcount === "number" ? t.playcount : 0;
        if (Number.isFinite(pc) && pc > 0) playCounts[`tr_sp_${t.id}`] = pc;
      }

      // Continuation rows from the paged catalogue source (deep catalog
      // beyond the 10 top tracks) — deduped against the top tracks.
      let extra: Track[] = [];
      let hasMore = false;
      let nextOffset: number | null = null;
      try {
        const page = await artistTracksPage(name, 0, 25);
        const seen = new Set(topTracks.map((t) => t.id));
        extra = page.tracks.filter((t) => !seen.has(t.id));
        hasMore = page.hasMore;
        nextOffset = page.nextOffset;
      } catch {
        /* continuation unavailable — top tracks still serve */
      }

      const seenAlbum = new Set<string>();
      const albums: Album[] = [];
      for (const r of [profile.latestRelease, ...(profile.popularReleases ?? [])]) {
        if (!r?.name) continue;
        const al = releaseToAlbum(r, artistName, artistKey);
        if (!al || seenAlbum.has(al.id)) continue;
        seenAlbum.add(al.id);
        albums.push(al);
      }

      const related: Artist[] = (profile.fansAlsoLike ?? [])
        .filter((a) => a?.id && a?.name)
        .map((a) => ({
          id: `ar_${slug(a.name)}`,
          name: a.name,
          image: a.image || "",
          source: "spotify" as const,
          url: a.url,
        }));

      const totalTracks = await totalTracksFor(name).catch(() => null);

      return NextResponse.json({
        artist: {
          id: expectedId,
          name: artistName,
          image: profile.avatar || "",
          verified: profile.verified || undefined,
          bio: profile.biography || undefined,
          source: "spotify",
          url: profile.artistId ? `https://open.spotify.com/artist/${profile.artistId}` : undefined,
        },
        profile: {
          source: "spotify",
          monthlyListeners: profile.stats?.monthlyListeners,
          followers: profile.stats?.followers,
          worldRank: profile.stats?.worldRank || undefined,
          topCities: (profile.stats?.topCities ?? []).slice(0, 5),
          externalLinks: profile.externalLinks ?? undefined,
          header: profile.header || undefined,
        },
        pick: profile.pick ?? null,
        latestRelease: profile.latestRelease
          ? releaseToAlbum(profile.latestRelease, artistName, artistKey)
          : null,
        topTracks,
        tracks: [...topTracks, ...extra],
        totalTracks: totalTracks ?? undefined,
        albums,
        related,
        playCounts,
        hasMore,
        nextOffset,
      });
    }

    // ---- Fallback path: fan-out search + bio + avatar resolution ----
    const [lookup, bio] = await Promise.all([
      lookupArtist(name),
      lenzoArtistBio(name).catch(() => null),
    ]);

    const artist =
      lookup.artists.find((a) => a.id === expectedId) ??
      lookup.artists.find((a) => slug(a.name) === nameSlug) ??
      lookup.artists[0] ??
      null;

    // Real artist portrait: name-matched avatar row (lenzo/engine artist
    // sections carry genuine Spotify artist photos) → Deezer portrait from
    // the bio endpoint → whatever the catalogue row had.
    const avatarRows = await lenzoSearch(name, 6)
      .then((r) => r.artists)
      .catch(() => []);
    const avatarRow = avatarRows.find((a) => slug(a.name) === nameSlug && looksLikeArtistAvatar(a.image))
      ?? lookup.artists.find((a) => slug(a.name) === nameSlug && looksLikeArtistAvatar(a.image));
    const image =
      avatarRow?.image ||
      (looksLikeArtistAvatar(bio?.deezerPicture) ? bio?.deezerPicture : undefined) ||
      (looksLikeArtistAvatar(bio?.thumbnail) ? bio?.thumbnail : undefined) ||
      artist?.image ||
      "";

    const card: Artist | null = artist
      ? {
          ...artist,
          id: artist.id === expectedId ? artist.id : expectedId,
          image,
          verified: artist.verified,
          bio: artist.bio || bio?.biography || undefined,
          genre: artist.genre || bio?.genre || undefined,
        }
      : null;

    const related = lookup.artists.filter((a) => a.id !== artist?.id).slice(0, 12);
    const ownAlbums = lookup.albums
      .filter((a) => a.artistId === artist?.id || slug(a.artist.split(",")[0]) === slug(name))
      .sort(
        (a, b) =>
          (b.year ?? 0) - (a.year ?? 0) ||
          (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
          a.title.localeCompare(b.title)
      );

    let tracks: Track[] = [];
    let hasMore = false;
    let nextOffset: number | null = null;
    try {
      const page = await artistTracksPage(name, 0, 25);
      tracks = page.tracks;
      hasMore = page.hasMore;
      nextOffset = page.nextOffset;
    } catch {
      tracks = lookup.tracks.filter(
        (t) => (artist && t.artistId === artist?.id) || slug(t.artist.split(",")[0]) === slug(name)
      );
      tracks = tracks.slice(0, 25);
    }

    const playCounts = await playCountsFor(tracks);

    return NextResponse.json({
      artist: card,
      profile: {
        source: "bio",
        monthlyListeners: bio?.spotifyMonthlyListeners,
        followers: bio?.spotifyFollowers ?? bio?.fans,
        country: bio?.country,
        artistType: bio?.artistType,
        formedYear: bio?.formedYear,
        genres: bio?.genres,
        externalLinks: bio?.socialLinks,
        header: bio?.banner || undefined,
      },
      pick: null,
      latestRelease: ownAlbums[0] ?? null,
      tracks,
      totalTracks: (await totalTracksFor(name).catch(() => null)) ?? undefined,
      albums: ownAlbums,
      related,
      playCounts,
      hasMore,
      nextOffset,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Artist lookup failed" },
      { status: 502 }
    );
  }
}
