import { NextResponse } from "next/server";
import { artistTracksPage, lookupArtist } from "@/lib/api/music";
import { lenzoArtistBio } from "@/lib/api/lenzoApi";
import { slug } from "@/lib/api/normalizers";

/**
 * GET /api/music/artist/[id] — `id` is the app-level artist key
 * (`ar_<slug-of-name>`) produced by the normalizers, so the display
 * name is recoverable and a targeted re-search builds the profile.
 *
 * Tracks come from the SAME paged lenzo source the "Load more" button
 * uses, so page 2 continues exactly where page 1 stopped. If lenzo is
 * down, the fan-out search (engine fallbacks) still fills the page —
 * just without a continuation.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/music/artist/[id]">) {
  const { id } = await ctx.params;
  const name = decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " ");

  try {
    const [lookup, bio] = await Promise.all([
      lookupArtist(name),
      lenzoArtistBio(name).catch(() => null),
    ]);

    const artist =
      lookup.artists.find((a) => a.id === (id.startsWith("ar_") ? id : `ar_${slug(id)}`)) ??
      lookup.artists[0] ??
      null;

    // Enrich the artist card with the lenzo biography (TheAudioDB →
    // Wikipedia) when the catalogue source didn't provide one — plus
    // the genre label the artist page shows under the listener count.
    const enriched =
      artist && bio && (!artist.bio || !artist.genre)
        ? { ...artist, bio: artist.bio || bio.biography, genre: artist.genre || bio.genre }
        : artist;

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

    return NextResponse.json({
      artist: enriched,
      tracks,
      albums: ownAlbums,
      related,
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
