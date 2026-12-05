import { NextResponse } from "next/server";
import { callUpstream } from "@/lib/api/client";
import { albumsFromTracks, normalizeSpotifyTracks, slug } from "@/lib/api/normalizers";
import { engineAlbumTracks, engineSearchRaw, engineTrackToTrack } from "@/lib/server/spotifyEngine";
import type { Album } from "@/types";

/**
 * GET /api/music/album/[id] — `id` is the app-level album key
 * (`al_<slug(album)-<slug(artist)>>`) produced by albumsFromTracks.
 * We re-search the Spotify engine with the decoded slug as the query,
 * regroup the returned tracks into albums, and return the matching group
 * so every album page is backed by real, playable tracks from the same
 * catalogue. The mirror API is the fallback when the engine is down.
 *
 * Set-style ids (title + SoundCloud uploader) never exist verbatim on
 * Spotify, so when no exact id matches we fall back to the release whose
 * title the query slug contains — longest title first, most tracks on a
 * tie — instead of dead-ending on a 404.
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/music/album/[id]">) {
  const { id } = await ctx.params;
  const query = decodeURIComponent(id.startsWith("al_") ? id.slice(3) : id).replace(/-/g, " ");

  const pick = (albums: Album[]) => {
    const exact = albums.find((a) => a.id === id);

    const qSlug = slug(query);
    const byTitle = albums
      .filter((a) => {
        const t = slug(a.title);
        return t.length >= 4 && qSlug.includes(t);
      })
      .sort(
        (a, b) => slug(b.title).length - slug(a.title).length || b.trackCount - a.trackCount,
      );
    return exact ?? byTitle[0] ?? null;
  };

  let albums: Album[] = [];
  let nativeAlbumIds = new Map<string, string>();
  const errors: string[] = [];

  // Raw Spotify album ids (the suggest endpoint's entity rows carry these,
  // e.g. /albums/5KRoyDBAT9stJPcQiWesRW) never exist in the al_<slug>
  // catalogue — searching FOR the id as text finds nothing and 404s. Pull
  // the real release straight from the embed page instead.
  if (/^[0-9A-Za-z]{22}$/.test(id)) {
    try {
      const full = await engineAlbumTracks(id);
      if (full?.length) {
        const tracks = full.map(engineTrackToTrack);
        const name = tracks[0].album || id;
        const mainArtist = (tracks[0].artist || "Unknown artist").split(",")[0].trim();
        return NextResponse.json({
          album: {
            id: `al_${slug(`${name}-${mainArtist}`)}`,
            title: name,
            artist: mainArtist,
            artistId: `ar_${slug(mainArtist)}`,
            artwork: tracks[0].artwork || "",
            year: tracks[0].releaseDate ? Number(tracks[0].releaseDate.slice(0, 4)) : undefined,
            releaseDate: tracks[0].releaseDate,
            type: tracks[0].albumType || "album",
            trackCount: tracks.length,
            duration: tracks.reduce((acc, t) => acc + (t.duration || 0), 0),
            source: "spotify",
            tracks,
          },
        });
      }
      errors.push("embed: no tracklist for this spotify id");
    } catch (err) {
      errors.push(`embed: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }

  // Engine first — real catalogue grouping at web-player latency.
  try {
    const found = await engineSearchRaw(query, 30);
    const grouped = albumsFromTracks(found.tracks.map(engineTrackToTrack));
    // The search window only surfaces a slice of most albums — remember the
    // real Spotify album id per card so the full tracklist can be pulled below.
    nativeAlbumIds = new Map(found.albums.map((a) => [`al_${slug(`${a.name}-${a.mainArtist}`)}`, a.id]));
    // Fold the catalogue's real release type/year over the grouped cards.
    const native = found.albums;
    if (native.length) {
      const byId = new Map(native.map((a) => [`al_${slug(`${a.name}-${a.mainArtist}`)}`, a]));
      for (const g of grouped) {
        const n = byId.get(g.id);
        if (!n) continue;
        if (n.type) g.type = n.type;
        if (n.year) {
          g.year = n.year;
          g.releaseDate = String(n.year);
        }
      }
    }
    albums = grouped;
  } catch (err) {
    errors.push(`engine: ${err instanceof Error ? err.message : "unknown"}`);
  }

  // Mirror-API fallback — only when the engine failed or found nothing.
  if (!albums.length) {
    try {
      const raw = await callUpstream({ endpoint: "search.spotify", params: { query } });
      albums = albumsFromTracks(normalizeSpotifyTracks(raw));
    } catch (err) {
      errors.push(`upstream: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }

  const album = pick(albums);

  if (!album) {
    console.error(`[album] ${id} not found (${errors.join(" | ") || "empty catalogue"})`);
    return NextResponse.json({ error: "Album not found in catalogue" }, { status: 404 });
  }

  // The search-derived grouping only carries the tracks the search returned
  // (a 31-track double album showed 14). The card's real Spotify album id
  // pulls the complete tracklist from the public embed page instead.
  const spotifyAlbumId = nativeAlbumIds.get(album.id);
  if (spotifyAlbumId) {
    try {
      const full = await engineAlbumTracks(spotifyAlbumId);
      const mapped = full?.map(engineTrackToTrack) ?? [];
      if (mapped.length > (album.tracks?.length ?? 0)) {
        return NextResponse.json({
          album: {
            ...album,
            tracks: mapped,
            trackCount: mapped.length,
            duration: mapped.reduce((acc, t) => acc + (t.duration || 0), 0),
          },
        });
      }
    } catch {
      /* embed fetch failed — the search-derived list still serves */
    }
  }

  return NextResponse.json({ album });
}
