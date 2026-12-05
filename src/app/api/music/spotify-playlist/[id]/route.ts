import { NextResponse } from "next/server";
import { LENZO_API_BASE } from "@/lib/api/lenzoApi";
import { slug } from "@/lib/api/normalizers";
import type { Track } from "@/types";

export const maxDuration = 60;

interface LenzoPlaylistTrack {
  number?: number;
  id?: string | null;
  tid?: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  albumId?: string | null;
  thumbnail?: string | null;
  cover?: string | null;
  duration?: number | null;
  explicit?: boolean | null;
  url?: string | null;
  releaseDate?: string | null;
}

interface LenzoPlaylistResult {
  result?: {
    playlist?: { title?: string; owner?: string; url?: string; thumbnail?: string | null; cover?: string | null };
    title?: string;
    description?: string;
    owner?: string;
    cover?: string | null;
    trackCount?: number;
    tracks?: LenzoPlaylistTrack[];
  };
}

/** Map a lenzo music-playlist track onto the app's player-ready Track. */
function trackFrom(t: LenzoPlaylistTrack): Track | null {
  const tid = t.tid || t.id;
  if (!tid || !t.title) return null;
  return {
    id: `tr_sp_${tid}`,
    title: String(t.title),
    artist: t.artist || "Unknown artist",
    album: t.album || undefined,
    albumId: t.albumId ? `al_${slug(`${t.album}-${(t.artist || "").split(",")[0]}`)}` : undefined,
    duration: typeof t.duration === "number" ? t.duration : 0,
    artwork: t.cover || t.thumbnail || "",
    source: "spotify",
    url: t.url || `https://open.spotify.com/track/${tid}`,
    providerId: tid,
    explicit: Boolean(t.explicit) || undefined,
    releaseDate: t.releaseDate ?? undefined,
  } as unknown as Track;
}

/**
 * GET /api/music/spotify-playlist/[id] — opens a Spotify-made playlist
 * (the radio/chart/mix cards on home) through lenzo's music playlist
 * endpoint, which returns the full track list. Cover art is null for
 * Spotify-made playlists, so the client passes its card image as a
 * fallback via ?cover=.
 */
export async function GET(request: Request, ctx: RouteContext<"/api/music/spotify-playlist/[id]">) {
  const { id } = await ctx.params;
  const clean = /playlist:([A-Za-z0-9]+)/.exec(id)?.[1] ?? id;
  if (!/^[A-Za-z0-9]{16,30}$/.test(clean)) {
    return NextResponse.json({ error: "Not a Spotify playlist id" }, { status: 400 });
  }
  const coverParam = new URL(request.url).searchParams.get("cover");

  let payload: LenzoPlaylistResult | null = null;
  try {
    const res = await fetch(
      `${LENZO_API_BASE}/api/music/playlist?url=${encodeURIComponent(`https://open.spotify.com/playlist/${clean}`)}`,
      { cache: "no-store" },
    );
    if (res.ok) payload = (await res.json()) as LenzoPlaylistResult;
  } catch {
    payload = null;
  }

  // lenzo wraps its answer: { ok, result: { playlist, title, tracks, … } }
  const data = payload?.result ?? null;
  const tracks = (data?.tracks ?? []).map(trackFrom).filter((t): t is Track => Boolean(t));
  if (!tracks.length) {
    return NextResponse.json({ error: "This mix could not be loaded" }, { status: 404 });
  }

  return NextResponse.json({
    playlist: {
      id: clean,
      title: data?.title || data?.playlist?.title || "Spotify mix",
      owner: data?.owner || data?.playlist?.owner || "Spotify",
      description: data?.description || "",
      cover: data?.cover || data?.playlist?.cover || data?.playlist?.thumbnail || coverParam,
      trackCount: data?.trackCount ?? tracks.length,
    },
    tracks,
  });
}
