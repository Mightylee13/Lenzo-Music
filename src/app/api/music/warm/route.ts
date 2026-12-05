import { NextResponse } from "next/server";
import { warmLenzoTrack } from "@/lib/api/lenzoApi";

/**
 * GET /api/music/warm?url=<open.spotify.com/track/…>&q=<320|256|96|64>
 *
 * Pre-mints lenzo's stream link for a track (link only, no audio bytes) so
 * the first play starts in ~1-3s instead of 5-20s. Fire-and-forget from the
 * client — this route never errors and never costs the UI a wait.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const target = url.searchParams.get("url") ?? "";
  const q = url.searchParams.get("q") ?? "256";
  const ok = await warmLenzoTrack(target, q);
  return NextResponse.json({ ok });
}
