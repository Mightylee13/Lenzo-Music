import { NextResponse } from "next/server";
import { lenzoArtistProfile } from "@/lib/api/lenzoApi";

export const maxDuration = 30;

/**
 * GET /api/music/artist-verified?ids=<spotifyId,spotifyId,…>
 *
 * Confirms which of up to five artists carry Spotify's verified badge, so
 * search rows can show the tick without dragging the heavy artist fan-out
 * into the search path. lenzo caches each profile for an hour on its side.
 * Never fails: unknown artists are simply absent from the answer.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const ids = [...new Set((url.searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9]{22}$/.test(s)))].slice(0, 5);

  if (!ids.length) return NextResponse.json({ verified: {} });

  const verified: Record<string, boolean> = {};
  await Promise.allSettled(
    ids.map(async (id) => {
      try {
        const profile = await lenzoArtistProfile(id);
        if (profile) verified[id] = Boolean(profile.verified);
      } catch {
        /* unknown — absent from the answer */
      }
    }),
  );

  return NextResponse.json(
    { verified },
    { headers: { "Cache-Control": "public, max-age=600, stale-while-revalidate=3600" } },
  );
}
