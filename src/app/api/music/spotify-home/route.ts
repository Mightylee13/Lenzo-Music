import { NextResponse } from "next/server";
import { lenzoHome, type LenzoHome } from "@/lib/api/lenzoApi";

/**
 * Spotify's own home feed (lenzo /api/spotify/home): greeting + every
 * section in Spotify's order with unified cards. The client renders it
 * directly; when it fails the home page falls back to the admin shelves.
 *
 * Lenzo ships the radio and charts cards with image:null, which left the
 * last two home rows as blank tiles. Spotify's public oEmbed endpoint
 * returns a real cover for any playlist URL, so cards without artwork get
 * filled here — memoised per playlist, failures retried later, and the
 * whole assembled feed cached for ten minutes.
 */

const FEED_TTL = 10 * 60_000;
let feedMemo: { at: number; feed: LenzoHome } | null = null;

const COVER_OK_TTL = 24 * 60 * 60_000;
const COVER_FAIL_TTL = 30 * 60_000;
const coverMemo = new Map<string, { image: string | null; at: number }>();

/** Spotify oEmbed thumbnail for a playlist URL (no auth), or null. */
async function playlistCover(playlistId: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(
      `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/playlist/${playlistId}`)}`,
      { signal: controller.signal, headers: { "User-Agent": "lenzo-music/1.0" } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { thumbnail_url?: string | null };
    return typeof data.thumbnail_url === "string" && data.thumbnail_url.startsWith("http") ? data.thumbnail_url : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Fill image:null cards with oEmbed covers, bounded concurrency 6. */
async function fillMissingCovers(feed: LenzoHome): Promise<void> {
  const need: string[] = [];
  const seen = new Set<string>();
  for (const section of feed.sections) {
    for (const card of section.items) {
      if (card.image || !/^[A-Za-z0-9]{22}$/.test(card.id) || seen.has(card.id)) continue;
      seen.add(card.id);
      need.push(card.id);
    }
  }
  if (!need.length) return;

  const now = Date.now();
  // undefined = no fresh entry; string|null = a fresh answer (null keeps
  // failures cached so a dead playlist isn't re-fetched every request).
  const fresh = (id: string): string | null | undefined => {
    const hit = coverMemo.get(id);
    if (!hit) return undefined;
    const ttl = hit.image ? COVER_OK_TTL : COVER_FAIL_TTL;
    return now - hit.at < ttl ? hit.image : undefined;
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < need.length) {
      const id = need[cursor++];
      if (fresh(id) !== undefined) continue;
      const image = await playlistCover(id);
      coverMemo.set(id, { image, at: now });
    }
  };
  // The overall wait is capped by each fetch's own 5s abort; with 6
  // workers even a cold run (54 unique playlists) settles in ~9s worst
  // case, and only the first load after a deploy pays it.
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);

  for (const section of feed.sections) {
    for (const card of section.items) {
      if (card.image || !/^[A-Za-z0-9]{22}$/.test(card.id)) continue;
      const hit = coverMemo.get(card.id);
      if (hit?.image) card.image = hit.image;
    }
  }
}

export async function GET() {
  if (feedMemo && Date.now() - feedMemo.at < FEED_TTL) {
    return NextResponse.json(feedMemo.feed, {
      headers: { "Cache-Control": "public, max-age=300, stale-while-revalidate=1800" },
    });
  }
  const feed = await lenzoHome();
  if (!feed) {
    return NextResponse.json({ error: "Home feed unavailable" }, { status: 502 });
  }
  try {
    await fillMissingCovers(feed);
  } catch {
    /* covers are a nicety — the feed itself must never fail for them */
  }
  feedMemo = { at: Date.now(), feed };
  return NextResponse.json(feed, {
    headers: { "Cache-Control": "public, max-age=300, stale-while-revalidate=1800" },
  });
}
