import { NextResponse } from "next/server";
import { slug } from "@/lib/api/normalizers";
import { lenzoHome } from "@/lib/api/lenzoApi";
import { engineSearchRaw } from "@/lib/server/spotifyEngine";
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
  kind: "tracks" | "artists" | "albums";
  tracks?: Track[];
  artists?: Artist[];
  albums?: Array<{ id: string; title: string; artwork: string; artist: string; year?: number; type?: string }>;
}

const memo = new Map<string, { at: number; value: { rows: PersonalizedRow[] } }>();
const MEMO_TTL = 30 * 60_000;
const MAX_ARTISTS = 12;

/* ---------- global new releases (lenzo browse-section) ----------
   "Recent releases" must show what's actually NEW on Spotify — new
   albums across the catalogue — not only the picked artists' discs.
   lenzo's new-releases section carries them with artist subtitles. */

interface GlobalRelease {
  id: string;
  title: string;
  artwork: string;
  artist: string;
  year?: number;
  type?: string;
}

let globalReleasesMemo: { at: number; value: GlobalRelease[] } | null = null;

async function fetchGlobalReleases(): Promise<GlobalRelease[]> {
  if (globalReleasesMemo && Date.now() - globalReleasesMemo.at < MEMO_TTL) return globalReleasesMemo.value;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    const res = await fetch("https://lenzo-api-860w.onrender.com/api/spotify/browse-section?id=new-releases", {
      headers: { Accept: "application/json" },
      signal: ctrl.signal,
      cache: "no-store",
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(String(res.status));
    const payload = (await res.json()) as {
      result?: { sections?: Array<{ items?: Array<{ type?: string; id?: string; title?: string; subtitle?: string | null; image?: string | null }> }> };
    };
    const out: GlobalRelease[] = [];
    const seen = new Set<string>();
    for (const section of payload?.result?.sections ?? []) {
      for (const item of section.items ?? []) {
        if (item.type !== "album" || !item.id || !item.title || seen.has(item.id)) continue;
        seen.add(item.id);
        const artist = (item.subtitle ?? "").split(" • ")[0].trim() || "Various Artists";
        out.push({
          // Same al_<slug(title-artist)> key the catalogue uses, so the
          // album page re-searches and opens the real release.
          id: `al_${slug(`${item.title}-${artist}`)}`,
          title: item.title,
          artwork: item.image ?? "",
          artist,
        });
      }
    }
    const value = out.slice(0, 14);
    if (value.length) globalReleasesMemo = { at: Date.now(), value };
    return value;
  } catch {
    /* lenzo section down — the Spotify tag:new search below covers it */
  }
  // lenzo's browse-section can legitimately return zero sections (it did —
  // its "new-releases" shelf went empty on their side). Spotify's own
  // `tag:new` search filter IS the real new-releases feed: every album,
  // EP and single dropped in the last two weeks, with true release types.
  try {
    const found = await engineSearchRaw("tag:new", 30);
    const out2: GlobalRelease[] = [];
    const seen2 = new Set<string>();
    for (const a of found.albums) {
      if (!a.name || seen2.has(a.id)) continue;
      seen2.add(a.id);
      out2.push({
        id: `al_${slug(`${a.name}-${a.mainArtist}`)}`,
        title: a.name,
        artwork: a.image ?? "",
        artist: a.mainArtist,
        year: a.year ?? undefined,
        type: a.type ?? undefined,
      });
    }
    if (out2.length) globalReleasesMemo = { at: Date.now(), value: out2.slice(0, 14) };
    return out2.slice(0, 14);
  } catch {
    return globalReleasesMemo?.value ?? [];
  }
}

/** Day-stable rotation: the same list reads differently every day. */
function rotate<T>(arr: T[], by: number): T[] {
  if (!arr.length) return arr;
  const n = ((by % arr.length) + arr.length) % arr.length;
  return [...arr.slice(n), ...arr.slice(0, n)];
}

/* ---------- global trending (Spotify's own home feed) ---------- */

let trendingMemo: { at: number; tracks: Track[] } | null = null;

/**
 * Spotify's trending songs (the home feed's track section). Weaving these
 * into the picked-artists rows keeps Made for you / Recommended from
 * reading as "the two artists I follow on repeat" — global discovery
 * interleaves with the picks the way Spotify's own feed does.
 */
async function fetchTrendingTracks(): Promise<Track[]> {
  if (trendingMemo && Date.now() - trendingMemo.at < MEMO_TTL) return trendingMemo.tracks;
  try {
    const feed = await lenzoHome();
    const section =
      feed?.sections.find((s) => /trending/i.test(s.title)) ??
      feed?.sections.find((s) => s.items.some((i) => i.type === "track"));
    const tracks: Track[] = (section?.items ?? [])
      .filter((i) => i.type === "track" && i.title)
      .map((i) => ({
        id: `tr_sp_${i.id}`,
        title: i.title,
        artist: i.subtitle ?? "",
        artwork: i.image ?? "",
        url: i.url || (i.id ? `https://open.spotify.com/track/${i.id}` : ""),
        source: "spotify",
        duration: 0,
      } as Track));
    if (tracks.length) trendingMemo = { at: Date.now(), tracks };
    return tracks;
  } catch {
    return trendingMemo?.tracks ?? [];
  }
}

/** Every third slot goes to a trending song the picks didn't already cover. */
function weaveGlobal(picked: Track[], trending: Track[], cap: number): Track[] {
  if (!trending.length) return picked.slice(0, cap);
  const out: Track[] = [];
  const inRow = new Set<string>();
  const add = (t: Track) => {
    if (t?.id && t.title && !inRow.has(t.id) && out.length < cap) {
      inRow.add(t.id);
      out.push(t);
      return true;
    }
    return false;
  };
  let gi = 0;
  for (const t of picked) {
    add(t);
    if (out.length % 3 === 0 && gi < trending.length) add(trending[gi++]);
  }
  while (out.length < cap && gi < trending.length) add(trending[gi++]);
  return out;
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
  // Trending rides alongside the artist fan-out, never behind it.
  const trendingPromise = fetchTrendingTracks();
  await Promise.all([worker(), worker(), worker(), worker()]);
  const trending = await trendingPromise;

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

  // Per-artist slices sized for SMALL pick lists too: with one or two
  // followed artists the old 2-tracks-per-artist slices never reached the
  // row minimum and the shelves silently vanished. 5+4+deep per artist
  // keeps one-artist users fully served and mixes well for many.
  const pickedReleases: NonNullable<PersonalizedRow["albums"]> = [];
  for (const p of valid) {
    const tracks = (p.tracks ?? []).filter((t) => t && t.id && t.title);
    if (tracks.length) {
      for (const t of rotate(tracks, day).slice(0, 5)) pushUnique(madeForYou, t);
      for (const t of rotate(tracks, day).slice(5, 9)) pushUnique(recommended, t);
      for (const t of rotate(tracks, day + 3).slice(0, 12)) pushUnique(deeperCuts, t);
    }
    for (const al of p.albums ?? []) {
      if (al && al.id && al.title && al.artwork) {
        pickedReleases.push({ id: al.id, title: al.title, artwork: al.artwork, artist: al.artist, year: al.year, type: al.type });
      }
    }
  }
  // Recent releases lead with the catalogue's actual new music (global
  // new-releases section); the picked artists' own discs follow, so a
  // followed artist's EP still shows even when it isn't charting.
  const globalReleases = await fetchGlobalReleases();
  const seenReleaseIds = new Set<string>();
  const releases: NonNullable<PersonalizedRow["albums"]> = [];
  for (const al of [...globalReleases, ...pickedReleases.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0))]) {
    if (seenReleaseIds.has(al.id)) continue;
    seenReleaseIds.add(al.id);
    releases.push(al);
    if (releases.length >= 14) break;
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

  // "More of what you like" only stands on its own when the catalogue
  // left enough unseen tracks — lenzo exposes ~10 per artist, so with few
  // picks the leftovers fold into Recommended instead of a dropped row.
  const deeperRow = deeperCuts.slice(0, 20);
  const recommendedRow =
    deeperRow.length >= 4 ? recommended.slice(0, 20) : [...recommended, ...deeperRow].slice(0, 20);

  const value = {
    rows: (
      [
        { id: "made-for-you", title: "Made for you", kind: "tracks", tracks: weaveGlobal(madeForYou, trending, 20) },
        { id: "recommended-today", title: "Recommended for today", kind: "tracks", tracks: weaveGlobal(recommendedRow, trending, 20) },
        { id: "recent-releases", title: "Recent releases", kind: "albums", albums: releases.slice(0, 14) },
        { id: "more-of-what-you-like", title: "More of what you like", kind: "tracks", tracks: weaveGlobal(deeperRow, trending, 20) },
        { id: "fans-also-like", title: "Fans also like", kind: "artists", artists: fansAlsoLike.slice(0, 14) },
      ] as PersonalizedRow[]
    ).filter((r) =>
      r.kind === "tracks" ? (r.tracks?.length ?? 0) >= 4
      : r.kind === "albums" ? (r.albums?.length ?? 0) >= 3
      : (r.artists?.length ?? 0) >= 2
    ),
  };

  if (value.rows.length) memo.set(cacheKey, { at: Date.now(), value });
  return NextResponse.json(value, { headers: { "Cache-Control": "private, max-age=300" } });
}
