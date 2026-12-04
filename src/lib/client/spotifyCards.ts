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

/** In-app link for a card: artists open their page, albums their release. */
export function spotifyCardHref(card: SpotifyCard): string | null {
  if (card.type === "artist" && card.id) return `/artists/${card.id}`;
  if (card.type === "album" || card.type === "single" || card.type === "ep") {
    // The catalogue keys releases by slug(title-artist); without the
    // artist in the subtitle the key cannot be trusted — search instead.
    if (card.subtitle) return `/albums/al_${slug(`${card.title}-${card.subtitle}`)}`;
    return `/search?q=${encodeURIComponent(card.title)}`;
  }
  return null;
}
