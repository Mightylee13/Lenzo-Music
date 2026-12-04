import { NextResponse } from "next/server";
import { artistTracksPage } from "@/lib/api/music";
import { slug } from "@/lib/api/normalizers";

/**
 * GET /api/music/artist-count/[id] — the artist's EXACT song total.
 *
 * Walks the same paged catalogue the artist page paginates through
 * (25 per page, capped at 8 pages = 200), deduped across the two
 * upstream id spaces (engine rows and lenzo rows can carry different
 * ids for one song — same title + ~same duration collapses), and
 * cached 12h per instance.
 *
 * This is its own endpoint with a long budget on purpose: the walk
 * costs several upstream pages, and the FullPlayer fetches it in the
 * background after the page has rendered — nothing else waits on it.
 */
export const maxDuration = 60;

const countCache = new Map<string, { at: number; total: number }>();
const COUNT_TTL = 12 * 60 * 60 * 1000;
const MAX_PAGES = 8;

export async function GET(_request: Request, ctx: RouteContext<"/api/music/artist-count/[id]">) {
  const { id } = await ctx.params;
  const name = decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " ");
  const key = slug(name);
  if (!key) return NextResponse.json({ total: null }, { status: 400 });

  const hit = countCache.get(key);
  if (hit && Date.now() - hit.at < COUNT_TTL) {
    return NextResponse.json({ total: hit.total, cached: true });
  }

  try {
    const seenIds = new Set<string>();
    const seenSongs = new Set<string>();
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await artistTracksPage(name, offset, 25);
      for (const t of res.tracks) {
        if (seenIds.has(t.id)) continue;
        const songKey = `${slug(t.title)}@${Math.round((t.duration || 0) / 3)}`;
        if (seenSongs.has(songKey)) continue;
        seenIds.add(t.id);
        seenSongs.add(songKey);
      }
      if (!res.tracks.length || !res.hasMore || res.nextOffset === null) break;
      offset = res.nextOffset;
    }
    const total = seenIds.size || null;
    if (total) countCache.set(key, { at: Date.now(), total });
    return NextResponse.json({ total });
  } catch (err) {
    return NextResponse.json(
      { total: null, error: err instanceof Error ? err.message : "Count failed" },
      { status: 502 }
    );
  }
}
