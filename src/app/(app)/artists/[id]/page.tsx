"use client";

import { useParams } from "next/navigation";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Loader2, UserRound } from "lucide-react";
import TrackList from "@/components/tracks/TrackList";
import ArtistHero from "@/components/artist/ArtistHero";
import PopularTracks from "@/components/artist/PopularTracks";
import NewReleaseBanner from "@/components/artist/NewReleaseBanner";
import Discography from "@/components/artist/Discography";
import ArtistAbout, { type ArtistProfile } from "@/components/artist/ArtistAbout";
import FansAlsoLike from "@/components/artist/FansAlsoLike";
import { EmptyState, ErrorState } from "@/components/ui/skeletons";
import { useApi } from "@/lib/client/hooks";
import { usePlayerStore } from "@/lib/store/player";
import { slug } from "@/lib/api/normalizers";
import type { Album, Artist, Track } from "@/types";

type Payload = {
  artist: Artist | null;
  profile?: ArtistProfile;
  tracks: Track[];
  albums: Album[];
  related: Artist[];
  playCounts?: Record<string, number>;
  hasMore?: boolean;
  nextOffset?: number | null;
};

/** Exact date only — a year alone must never badge a release as new. */
function isRecentRelease(album: Album | undefined): boolean {
  if (!album?.releaseDate || !/^\d{4}-\d{2}-\d{2}/.test(album.releaseDate)) return false;
  const then = new Date(album.releaseDate).getTime();
  if (!Number.isFinite(then)) return false;
  const days = (Date.now() - then) / 86_400_000;
  return days >= 0 && days <= 150;
}

export default function ArtistPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const { data, loading, error, reload } = useApi<Payload>(id ? `/api/music/artist/${encodeURIComponent(id)}` : null);

  // Server pagination: the raw lenzo offset page 1 stopped at; each click
  // fetches the next window from there.
  const [extraTracks, setExtraTracks] = useState<Track[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    setExtraTracks([]);
    setNextOffset(data?.nextOffset ?? null);
    setLoadingMore(false);
  }, [data]);

  const allTracks = useMemo(() => {
    const seen = new Set<string>();
    const out: Track[] = [];
    for (const t of [...(data?.tracks ?? []), ...extraTracks]) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
    return out;
  }, [data, extraTracks]);

  const loadMore = async () => {
    if (loadingMore || nextOffset === null) return;
    setLoadingMore(true);
    try {
      const res = await fetch(`/api/music/artist/${encodeURIComponent(id)}/tracks?offset=${nextOffset}&limit=25`);
      const json = (await res.json()) as { tracks?: Track[]; nextOffset?: number | null; error?: string };
      if (!res.ok) throw new Error(json?.error ?? "Could not load more songs");
      setExtraTracks((prev) => [...prev, ...(json.tracks ?? [])]);
      setNextOffset(json.nextOffset ?? null);
    } catch {
      const { useUi } = await import("@/lib/store/ui");
      useUi.getState().showToast("Could not load more songs — try again", "error");
    } finally {
      setLoadingMore(false);
    }
  };

  const artist: Artist | null =
    data?.artist ??
    (data && data.tracks.length > 0
      ? {
          id: id.startsWith("ar_") ? id : `ar_${slug(id)}`,
          name: decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " "),
          image: "",
          source: "soundcloud",
        }
      : null);

  const albums = data?.albums ?? [];
  const related = data?.related ?? [];

  // Featured appearances: rows kept by the paged source where the artist is
  // credited but NOT the primary artist.
  const featuring = useMemo(() => {
    if (!artist) return [];
    const key = slug(artist.name);
    return allTracks.filter((t) => {
      const credits = t.artist.split(",").map((c) => slug(c.trim()));
      return credits.includes(key) && slug(t.artist.split(",")[0]?.trim() ?? "") !== key;
    });
  }, [artist, allTracks]);

  const newRelease = isRecentRelease(albums[0]) ? albums[0] : undefined;

  if (loading)
    return (
      <div className="animate-fade-in">
        <div className="-mx-4 -mt-4 md:-mx-6 md:-mt-6">
          <div className="aspect-square w-full animate-pulse bg-white/4 md:aspect-[21/9]" />
        </div>
        <div className="mt-5 flex gap-2.5 px-1">
          <div className="h-11 w-28 animate-pulse rounded-pill bg-white/6" />
          <div className="size-11 animate-pulse rounded-full bg-white/6" />
          <div className="h-11 w-24 animate-pulse rounded-pill bg-white/6" />
        </div>
        <div className="mt-7 space-y-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-center gap-3 px-1">
              <div className="size-11 animate-pulse rounded-lg bg-white/5" />
              <div className="flex-1 space-y-1.5">
                <div className="h-3 w-2/5 animate-pulse rounded bg-white/5" />
                <div className="h-2.5 w-1/4 animate-pulse rounded bg-white/4" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );

  if (error)
    return (
      <div className="animate-fade-in">
        <ErrorState message={error} onRetry={reload} />
        <div className="mt-4 text-center">
          <Link href="/search" className="text-xs font-bold text-cyan hover:underline">
            Try a search instead
          </Link>
        </div>
      </div>
    );

  if (!artist)
    return (
      <div className="animate-fade-in">
        <EmptyState
          icon={<UserRound className="size-5" />}
          title="Artist not found"
          description="We could not pull a profile for that artist."
          action={
            <Link href="/search" className="rounded-pill bg-electric px-5 py-2.5 text-xs font-bold text-white hover:bg-cyan">
              Search music
            </Link>
          }
        />
      </div>
    );

  return (
    <div className="flex flex-col gap-7 animate-fade-in">
      <ArtistHero
        artist={artist}
        followers={data?.profile?.fans}
        banner={data?.profile?.banner}
        trackCount={allTracks.length}
        onPlay={() => usePlayerStore.getState().playQueue(allTracks, 0)}
        onShuffle={() => {
          const store = usePlayerStore.getState();
          if (!store.shuffle) store.toggleShuffle();
          const start = allTracks.length > 1 ? Math.floor(Math.random() * allTracks.length) : 0;
          store.playQueue(allTracks, start);
        }}
      />

      {newRelease && <NewReleaseBanner album={newRelease} />}

      {allTracks.length > 0 && (
        <PopularTracks
          tracks={allTracks}
          playCounts={data?.playCounts}
          hasMore={nextOffset !== null}
          loadingMore={loadingMore}
          onLoadMore={() => void loadMore()}
        />
      )}

      {albums.length > 0 && <Discography albums={albums} />}

      {featuring.length > 0 && (
        <section>
          <h2 className="mb-3 text-lg font-bold text-ink">Featuring {artist.name}</h2>
          <TrackList tracks={featuring.slice(0, 8)} showIndex={false} showAlbum />
        </section>
      )}

      <ArtistAbout artist={artist} profile={data?.profile} bio={artist.bio} />

      <FansAlsoLike related={related} />

      {loadingMore && (
        <div className="flex justify-center">
          <Loader2 className="size-4 animate-spin text-faint" />
        </div>
      )}
    </div>
  );
}
