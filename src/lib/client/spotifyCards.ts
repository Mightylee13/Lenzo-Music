import type { Track } from "@/types";
import { slug } from "@/lib/api/normalizers";

/**
 * Cards straight from lenzo's Spotify surfaces (home feed, search
 * suggest) carry Spotify ids. These helpers turn them into things the
 * app already plays or opens — the player store resolves catalogue
 * tracks itself, artist pages accept raw Spotify ids, and album keys
 * follow the same al_<slug(title-artist)> shape used everywhere.
 */

export interface SpotifyCard {
  type?: string;
  id: string;
  title: string;
  subtitle?: string | null;
  image?: string | null;
  explicit?: boolean;
  url?: string | null;
}

/** Build a player-ready Track for a Spotify track card. */
export function spotifyCardTrack(card: SpotifyCard): Track {
  return {
    id: `tr_sp_${card.id}`,
    title: card.title,
    artist: card.subtitle ?? "",
    artwork: card.image ?? "",
    source: "spotify",
    url: card.url ?? undefined,
    providerId: card.id,
    explicit: card.explicit,
  } as unknown as Track;
}

/** In-app link for a card: artists open their page, albums their release,
    Spotify-made playlists (radio/chart mixes) their mix page. */
export function spotifyCardHref(card: SpotifyCard): string | null {
  if (card.type === "artist" && card.id) return `/artists/${card.id}`;
  if (card.type === "album" || card.type === "single" || card.type === "ep") {
    // Home-feed subtitles read "Morgan Wallen • Album" — the artist is the
    // part before the bullet; the suffix would poison the catalogue key.
    const artist = card.subtitle?.includes("•")
      ? (card.subtitle.split("•")[0] ?? "").trim()
      : card.subtitle;
    if (artist) return `/albums/al_${slug(`${card.title}-${artist}`)}`;
    return `/search?q=${encodeURIComponent(card.title)}`;
  }
  if (card.type === "playlist") {
    // Radio/chart cards are real Spotify playlists — lenzo's music playlist
    // endpoint serves their full track lists, so they open, not search.
    const fromUrl = /playlist\/([A-Za-z0-9]+)/.exec(card.url ?? "")?.[1];
    const id = fromUrl ?? (card.id ? normalizePlaylistId(card.id) : null);
    if (id) return `/mix/${id}`;
  }
  return null;
}

/** Spotify playlist ids are 22-char base62; accept spotify:playlist: uris too. */
function normalizePlaylistId(id: string): string | null {
  const m = /playlist:([A-Za-z0-9]+)/.exec(id);
  const candidate = m?.[1] ?? id;
  return /^[A-Za-z0-9]{16,30}$/.test(candidate) ? candidate : null;
}
