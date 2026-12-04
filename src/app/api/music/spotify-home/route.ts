import { NextResponse } from "next/server";
import { lenzoHome } from "@/lib/api/lenzoApi";

/**
 * Spotify's own home feed (lenzo /api/spotify/home): greeting + every
 * section in Spotify's order with unified cards. The client renders it
 * directly; when it fails the home page falls back to the admin shelves.
 */
export async function GET() {
  const feed = await lenzoHome();
  if (!feed) {
    return NextResponse.json({ error: "Home feed unavailable" }, { status: 502 });
  }
  return NextResponse.json(feed, {
    headers: { "Cache-Control": "public, max-age=300, stale-while-revalidate=1800" },
  });
}
