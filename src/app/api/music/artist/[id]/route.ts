import { NextResponse } from "next/server";
import { artistTracksPage, lookupArtist } from "@/lib/api/music";
import { lenzoArtistBio, lenzoSearch, lenzoTrackMeta } from "@/lib/api/lenzoApi";
import { slug } from "@/lib/api/normalizers";
import type { Track } from "@/types";

/**
 * GET /api/music/artist/[id] — `id` is the app-level artist key
 * (`ar_<slug-of-name>`) produced by the normalizers, so the display
 * name is recoverable and a targeted re-search builds the profile.
 *
 * Tracks come from the SAME paged lenzo source the "Show more" button
 * uses, so page 2 continues exactly where page 1 stopped. If lenzo is
 * down, the fan-out search (engine fallbacks) still fills the page —
 * just without a continuation.
 *
 * The artist PHOTO is resolved from real artist-portrait sources in
 * priority order — search-result avatar rows whose name matches
 * (lenzo/engine artist sections carry Spotify `ab676161` avatars),
 * then the Deezer artist portrait from the bio endpoint — never a
 * track/album cover.
 */

/** Album-cover images (ab67616d) must never pose as an artist portrait. */
function looksLikeArtistAvatar(url: string | undefined): boolean {
  if (!url) return false;
  return !/i\.scdn\.co\/image\/ab67616d/.test(url);
}

/** Exact play counts for the first few tracks, capped so a slow lenzo never holds the page. */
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
    // Fold exact dates / track numbers the cheap way while we are here.
    if (r.value.meta.releaseDate) r.value.t.releaseDate = r.value.meta.releaseDate;
    if (r.value.meta.trackNumber) (r.value.t as Track & { trackNumber?: number }).trackNumber = r.value.meta.trackNumber;
  }
  return out;
}

export async function GET(_request: Request, ctx: RouteContext<"/api/music/artist/[id]">) {
  const { id } = await ctx.params;
  const name = decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " ");

  try {
    const [lookup, bio, avatarSearch] = await Promise.all([
      lookupArtist(name),
      lenzoArtistBio(name).catch(() => null),
      lenzoSearch(name, 6)
        .then((r) => r.artists)
        .catch(() => []),
    ]);

    const nameSlug = slug(name);
    const expectedId = id.startsWith("ar_") ? id : `ar_${slug(id)}`;
    const artist =
      lookup.artists.find((a) => a.id === expectedId) ??
      lookup.artists.find((a) => slug(a.name) === nameSlug) ??
      lookup.artists[0] ??
      null;

    // Real artist portrait: name-matched avatar row (lenzo/engine artist
    // sections carry genuine Spotify artist photos) → Deezer portrait from
    // the bio endpoint → whatever the catalogue row had.
    const avatarRow = avatarSearch.find((a) => slug(a.name) === nameSlug && looksLikeArtistAvatar(a.image))
      ?? lookup.artists.find((a) => slug(a.name) === nameSlug && looksLikeArtistAvatar(a.image));
    const image =
      avatarRow?.image ||
      (looksLikeArtistAvatar(bio?.deezerPicture) ? bio?.deezerPicture : undefined) ||
      (looksLikeArtistAvatar(bio?.thumbnail) ? bio?.thumbnail : undefined) ||
      artist?.image ||
      "";

    const card = artist
      ? {
          ...artist,
          // The app-key `ar_<slug>` stays canonical (session follow state and
          // every in-app link use it); only the display data is upgraded.
          id: artist.id === expectedId ? artist.id : expectedId,
          image,
          verified: artist.verified,
          bio: artist.bio || bio?.biography || undefined,
          genre: artist.genre || bio?.genre || undefined,
        }
      : null;

    const related = lookup.artists.filter((a) => a.id !== artist?.id).slice(0, 12);
    // Spotify presents an artist's discography newest-first; search results
    // arrive in relevance order, which scatters releases unpredictably.
    const ownAlbums = lookup.albums
      .filter((a) => a.artistId === artist?.id || slug(a.artist.split(",")[0]) === slug(name))
      .sort(
        (a, b) =>
          (b.year ?? 0) - (a.year ?? 0) ||
          (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") ||
          a.title.localeCompare(b.title)
      );

    let tracks: Awaited<ReturnType<typeof artistTracksPage>>["tracks"] = [];
    let hasMore = false;
    let nextOffset: number | null = null;
    try {
      const page = await artistTracksPage(name, 0, 25);
      tracks = page.tracks;
      hasMore = page.hasMore;
      nextOffset = page.nextOffset;
    } catch {
      // lenzo paging unavailable — fall back to the merged fan-out rows
      // so the page still renders; continuation stays disabled.
      tracks = lookup.tracks.filter(
        (t) => (artist && t.artistId === artist?.id) || slug(t.artist.split(",")[0]) === slug(name)
      );
      tracks = tracks.slice(0, 25);
    }

    const playCounts = await playCountsFor(tracks);

    return NextResponse.json({
      artist: card,
      profile: {
        banner: bio?.banner || undefined,
        website: bio?.website || undefined,
        country: bio?.country || undefined,
        artistType: bio?.artistType || undefined,
        formedYear: bio?.formedYear || undefined,
        genres: bio?.genres || undefined,
        fans: bio?.fans || undefined,
        deezerAlbums: bio?.deezerAlbums || undefined,
      },
      tracks,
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
