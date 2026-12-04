import { NextResponse } from "next/server";
import { lenzoSearchSuggest } from "@/lib/api/lenzoApi";

/**
 * Search suggestions, Spotify-style (lenzo /api/spotify/search-suggest):
 * the typed query first, then relevance-ordered entity hits — artists with
 * images and real Spotify ids, tracks, albums, playlists.
 */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams.get("q") ?? "";
  try {
    return NextResponse.json(
      { suggestions: await lenzoSearchSuggest(q) },
      { headers: { "Cache-Control": "public, max-age=120, stale-while-revalidate=600" } },
    );
  } catch {
    return NextResponse.json({ suggestions: [] });
  }
}
