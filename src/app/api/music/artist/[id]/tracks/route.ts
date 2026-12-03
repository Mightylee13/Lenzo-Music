import { NextResponse } from "next/server";
import { artistTracksPage } from "@/lib/api/music";

/**
 * GET /api/music/artist/[id]/tracks?offset=25&limit=25 — one "Load more"
 * page of an artist's tracks. `offset` is the RAW lenzo result offset the
 * previous page ended at (returned as `nextOffset`), so filtered pages
 * never skip or repeat source rows.
 */
export async function GET(request: Request, ctx: RouteContext<"/api/music/artist/[id]/tracks">) {
  const { id } = await ctx.params;
  const name = decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " ");
  const url = new URL(request.url);
  const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
  const limit = Math.min(50, Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "25", 10) || 25));

  try {
    const page = await artistTracksPage(name, offset, limit);
    return NextResponse.json(page);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Artist tracks failed" },
      { status: 502 },
    );
  }
}
