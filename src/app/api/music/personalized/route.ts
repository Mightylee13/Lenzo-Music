import { NextResponse } from "next/server";
import type { Artist, Track } from "@/types";

/**
 * GET /api/music/personalized?artists=ar_a,ar_b,…
 *
 * Turns the artists the user PICKED (onboarding / Settings) into real
 * home rows, the way Spotify builds its feed from those choices:
 *
 *   - Made for you: rotating picks from each artist's catalogue
 *   - Recommended for today: the next slice of that rotation (changes
 *     with the day, so the shelf stays fresh without any fake data)
 *   - More of what you like: deeper cuts beyond the headline tracks
 *   - Fans also like: the related artists lenzo reports for the picks
 *
 * Every row is assembled from the live artist payloads — no invented
 * content. Fan-out runs 4-wide with a per-instance 30-minute memo, and
 * empty/failed artists are skipped, never faked.
 */

interface ArtistPayload {
  artist: { id: string; name: string; image?: string } | null;
  tracks?: Track[];
  albums?: Array<{ id: string; title: string; artwork: string; artist: string; year?: number; type?: string }>;
  related?: Artist[];
}

interface PersonalizedRow {
  id: string;
  title: string;
  kind: "tracks" | "artists";
  tracks?: Track[];
  artists?: Artist[];
}

const memo = new Map<string, { at: number; value: { rows: PersonalizedRow[] } }>();
const MEMO_TTL = 30 * 60_000;
const MAX_ARTISTS = 12;

/** Day-stable rotation: the same list reads differently every day. */
function rotate<T>(arr: T[], by: number): T[] {
  if (!arr.length) return arr;
  const n = ((by % arr.length) + arr.length) % arr.length;
  return [...arr.slice(n), ...arr.slice(0, n)];
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const raw = (url.searchParams.get("artists") ?? "").slice(0, 1200);
  // Two id shapes reach this route: the app's `ar_<slug>` keys AND the raw
  // Spotify artist ids the onboarding picker saves (22-char base62). Both
  // resolve through /api/music/artist/[id] — rejecting either shape silently
  // emptied the whole personalized feed for those users.
  const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => /^ar_[a-z0-9-]{1,80}$/.test(s) || /^[A-Za-z0-9]{22}$/.test(s)))].slice(0, MAX_ARTISTS);
  if (!ids.length) return NextResponse.json({ rows: [] });

  const cacheKey = ids.join(",");
  const hit = memo.get(cacheKey);
  if (hit && Date.now() - hit.at < MEMO_TTL) {
    return NextResponse.json(hit.value, { headers: { "Cache-Control": "private, max-age=300" } });
  }

  const base = url.origin;
  const payloads: (ArtistPayload | null)[] = new Array(ids.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const i = cursor++;
      try {
        const res = await fetch(`${base}/api/music/artist/${encodeURIComponent(ids[i])}`, {
          headers: { "x-lenzo-internal": "1" },
        });
        if (res.ok) payloads[i] = (await res.json()) as ArtistPayload;
      } catch {
        /* skip this artist — never fake it */
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  const valid = payloads.filter((p): p is ArtistPayload => Boolean(p?.artist));
  const day = Math.floor(Date.now() / 86_400_000);

  const madeForYou: Track[] = [];
  const recommended: Track[] = [];
  const deeperCuts: Track[] = [];
  const seen = new Set<string>();
  const pushUnique = (list: Track[], t: Track) => {
    if (t?.id && t.title && !seen.has(t.id)) {
      seen.add(t.id);
      list.push(t);
    }
  };

  for (const p of valid) {
    const tracks = (p.tracks ?? []).filter((t) => t && t.id && t.title);
    if (!tracks.length) continue;
    for (const t of rotate(tracks, day).slice(0, 2)) pushUnique(madeForYou, t);
    for (const t of rotate(tracks, day).slice(2, 5)) pushUnique(recommended, t);
    for (const t of rotate(tracks, day + 3).slice(0, 12)) pushUnique(deeperCuts, t);
  }

  const picked = new Set(ids);
  const fansAlsoLike: Artist[] = [];
  const seenArtists = new Set<string>();
  for (const p of valid) {
    for (const rel of p.related ?? []) {
      if (!rel?.id || !rel.name || seenArtists.has(rel.id) || picked.has(rel.id)) continue;
      seenArtists.add(rel.id);
      fansAlsoLike.push(rel);
    }
  }

  const value = {
    rows: (
      [
        { id: "made-for-you", title: "Made for you", kind: "tracks", tracks: madeForYou.slice(0, 20) },
        { id: "recommended-today", title: "Recommended for today", kind: "tracks", tracks: recommended.slice(0, 20) },
        { id: "more-of-what-you-like", title: "More of what you like", kind: "tracks", tracks: deeperCuts.slice(0, 20) },
        { id: "fans-also-like", title: "Fans also like", kind: "artists", artists: fansAlsoLike.slice(0, 14) },
      ] as PersonalizedRow[]
    ).filter((r) => (r.kind === "tracks" ? (r.tracks?.length ?? 0) >= 4 : (r.artists?.length ?? 0) >= 2)),
  };

  if (value.rows.length) memo.set(cacheKey, { at: Date.now(), value });
  return NextResponse.json(value, { headers: { "Cache-Control": "private, max-age=300" } });
}
