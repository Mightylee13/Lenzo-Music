"use client";

import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { BadgeCheck, ChevronLeft, Heart, Loader2, UserRound, Play, Shuffle } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import TrackList from "@/components/tracks/TrackList";
import { EmptyState, ErrorState, BannerSkeleton } from "@/components/ui/skeletons";
import { formatCount } from "@/lib/client/fetcher";
import { useApi } from "@/lib/client/hooks";
import { albumTypeLabel } from "@/lib/labels";
import { usePlayerStore } from "@/lib/store/player";
import { useSession } from "@/lib/store/session";
import { useUi } from "@/lib/store/ui";
import { slug } from "@/lib/api/normalizers";
import type { Album, Artist, Track } from "@/types";

type Payload = {
  artist: Artist | null;
  tracks: Track[];
  albums: Album[];
  related: Artist[];
  hasMore?: boolean;
  nextOffset?: number | null;
};

export default function ArtistPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const { data, loading, error, reload } = useApi<Payload>(id ? `/api/music/artist/${encodeURIComponent(id)}` : null);
  const session = useSession();
  const ui = useUi();
  // Hooks must all run before any conditional return (React rules).
  const shuffleOn = usePlayerStore((s) => s.shuffle);
  const [bioExpanded, setBioExpanded] = useState(false);

  // Load-more pagination: the server returns the raw lenzo offset the
  // first page stopped at; each click fetches the next window from there.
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
      useUi.getState().showToast("Could not load more songs — try again", "error");
    } finally {
      setLoadingMore(false);
    }
  };

  if (loading) return <div className="animate-fade-in"><BannerSkeleton /></div>;
  if (error)
    return (
      <div className="animate-fade-in">
        <ErrorState message={error} onRetry={reload} />
        <div className="mt-4 text-center">
          <Link href="/search" className="text-xs font-bold text-cyan hover:underline">Try a search instead</Link>
        </div>
      </div>
    );

  const artist: Artist | null =
    data?.artist ?? (data && data.tracks.length > 0
      ? {
          id: id.startsWith("ar_") ? id : `ar_${slug(id)}`,
          name: decodeURIComponent(id.startsWith("ar_") ? id.slice(3) : id).replace(/-/g, " "),
          image: "",
          source: "soundcloud",
        }
      : null);

  if (!artist)
    return (
      <div className="animate-fade-in">
        <EmptyState
          icon={<UserRound className="size-5" />}
          title="Artist not found"
          description="We could not pull a profile for that artist."
          action={<Link href="/search" className="rounded-pill bg-electric px-5 py-2.5 text-xs font-bold text-white hover:bg-cyan">Search music</Link>}
        />
      </div>
    );

  const following = session.isFollowingArtist(artist.id);
  const albums = data?.albums ?? [];

  // Real collaborators: other artist names credited on this artist's tracks.
  const collaborators: string[] = (() => {
    const main = slug(artist.name);
    const seen = new Map<string, string>();
    const note = (raw: string) => {
      const name = raw.trim();
      if (!name || slug(name) === main || seen.has(name.toLowerCase())) return;
      if (seen.size >= 6) return;
      seen.set(name.toLowerCase(), name);
    };
    for (const t of allTracks) {
      for (const part of t.artist.split(/,|feat\.|&/)) note(part);
      const feat = t.title.match(/feat\.?\s+([^)]+)/i)?.[1];
      if (feat) note(feat);
    }
    return [...seen.values()];
  })();

  return (
    <div className="flex flex-col gap-7 animate-fade-in">
      <BackButton />
      {/* Banner */}
      <header className="relative -mx-4 -mt-4 overflow-hidden rounded-b-card md:-mx-6 md:-mt-6" style={{ marginInline: "-1rem", marginTop: "-1rem" }}>
        <div className="absolute inset-0">
          <Artwork src={artist.image} seed={artist.id} label={artist.name} alt="" className="size-full object-cover opacity-40 blur-2xl" loading="eager" />
          <div className="absolute inset-0 bg-gradient-to-t from-bg via-bg/40 to-transparent" />
        </div>
        <div className="relative flex flex-col gap-4 px-4 pb-6 pt-16 md:flex-row md:items-end md:px-6 md:pb-8 md:pt-24">
          <Artwork
            src={artist.image}
            seed={artist.id}
            label={artist.name}
            alt=""
            className="size-28 rounded-full object-cover shadow-2xl shadow-black/60 md:size-40"
            loading="eager"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-bold text-cyan">
              {artist.verified && <BadgeCheck className="size-4" />}
              <span>{artist.verified ? "Verified artist" : "Artist"}</span>
            </div>
            <h1 className="mt-1 text-3xl font-extrabold tracking-tight text-ink md:text-6xl">{artist.name}</h1>
            {artist.monthlyListeners !== undefined && (
              <p className="mt-1 text-xs text-muted">{formatCount(artist.monthlyListeners)} monthly listeners{artist.genre ? ` · ${artist.genre}` : ""}</p>
            )}
          </div>
          <div className="flex items-center gap-2.5">
            {allTracks.length > 0 && (
              <button
                type="button"
                onClick={() => usePlayerStore.getState().playQueue(allTracks, 0)}
                className="flex items-center gap-2 rounded-pill bg-electric px-6 py-3 text-sm font-bold text-white shadow-lg transition hover:bg-cyan"
              >
                <Play className="size-4 fill-current" /> Play
              </button>
            )}
            {allTracks.length > 1 && (
              <button
                type="button"
                aria-label={shuffleOn ? "Shuffle on" : "Shuffle artist"}
                aria-pressed={shuffleOn}
                onClick={() => usePlayerStore.getState().toggleShuffle()}
                className={`grid size-11 place-items-center rounded-full border transition ${
                  shuffleOn ? "border-cyan/60 bg-cyan/10 text-cyan" : "border-hairline text-ink hover:bg-white/6"
                }`}
              >
                <Shuffle className="size-4" />
              </button>
            )}
            {session.user && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await session.toggleFollowArtist(artist);
                    useUi.getState().showToast(following ? `Unfollowed ${artist.name}` : `Following ${artist.name}`, "success");
                  } catch (err) {
                    useUi.getState().showToast(err instanceof Error ? err.message : "Sign in first", "error");
                  }
                }}
                className={`flex items-center gap-2 rounded-pill border px-4 py-2.5 text-xs font-bold transition ${
                  following ? "border-electric bg-electric/12 text-cyan" : "border-hairline text-muted hover:text-ink"
                }`}
              >
                <Heart className={`size-3.5 ${following ? "fill-current" : ""}`} />
                {following ? "Following" : "Follow"}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* About — right under the banner, clamped to a few lines */}
      {(artist.bio || collaborators.length > 0) && (
        <section className="rounded-card bg-card/60 p-4">
          <h2 className="text-sm font-bold text-ink">About</h2>
          {artist.bio && (
            <>
              <p className={`mt-1.5 whitespace-pre-line text-sm leading-relaxed text-muted ${bioExpanded ? "" : "line-clamp-3"}`}>
                {artist.bio}
              </p>
              {artist.bio.length > 220 && (
                <button
                  type="button"
                  onClick={() => setBioExpanded((v) => !v)}
                  className="mt-1 text-xs font-bold text-cyan hover:underline"
                >
                  {bioExpanded ? "Show less" : "Show more"}
                </button>
              )}
            </>
          )}
          {allTracks.length > 0 && (
            <p className="mt-2 text-sm leading-relaxed text-muted">
              Popular right now: {allTracks.slice(0, 3).map((t) => `“${t.title}”`).join(", ")}.
            </p>
          )}
          {collaborators.length > 0 && (
            <>
              <p className="mt-3 text-[11px] font-bold uppercase tracking-[0.14em] text-faint">Appears with</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {collaborators.map((name) => (
                  <Link
                    key={name}
                    href={`/artists/${`ar_${slug(name)}`}`}
                    className="rounded-pill bg-white/6 px-3 py-1.5 text-xs font-semibold text-ink hover:bg-white/10"
                  >
                    {name}
                  </Link>
                ))}
              </div>
            </>
          )}
        </section>
      )}

      <section>
        <h2 className="mb-3 text-xl font-extrabold text-ink">Popular tracks</h2>
        <TrackList
          tracks={allTracks}
          showIndex
          showAlbum
          compact={false}
          emptyMessage="No tracks found for this artist yet."
        />
        {nextOffset !== null && (
          <div className="mt-4 flex justify-center">
            <button
              type="button"
              onClick={() => void loadMore()}
              disabled={loadingMore}
              className="flex items-center gap-2 rounded-pill border border-hairline px-5 py-2.5 text-xs font-bold text-ink transition hover:bg-white/6 disabled:opacity-60"
            >
              {loadingMore && <Loader2 className="size-3.5 animate-spin" />}
              {loadingMore ? "Loading…" : "Load more songs"}
            </button>
          </div>
        )}
      </section>

      {albums.length > 0 && (
        <section>
          <h2 className="mb-3 text-lg font-bold text-ink">
            Albums & singles{albums.length > 1 ? ` · ${albums.length}` : ""}
          </h2>
          <div className="hide-scrollbar -mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-1">
            {albums.slice(0, 20).map((al) => (
              <Link key={al.id} href={`/albums/${al.id}`} className="w-24 shrink-0 snap-start text-left md:w-28">
                <Artwork
                  src={al.artwork}
                  seed={al.id}
                  label={al.title}
                  alt={al.title}
                  className="aspect-square w-full rounded-xl object-cover shadow-lg shadow-black/40"
                />
                <p className="mt-1.5 truncate text-xs font-bold text-ink">{al.title}</p>
                <p className="truncate text-[11px] text-muted">
                  {albumTypeLabel(al.type)}
                  {al.year ? ` · ${al.year}` : ""}
                </p>
              </Link>
            ))}
          </div>
        </section>
      )}

      {data && data.related.length > 0 && (
        <section>
          <h2 className="mb-3 text-lg font-bold text-ink">Fans also like</h2>
          <div className="hide-scrollbar -mx-1 flex gap-4 overflow-x-auto px-1 pb-1">
            {data.related.slice(0, 12).map((a) => (
              <Link key={a.id} href={`/artists/${a.id}`} className="w-16 shrink-0 text-center md:w-20">
                <Artwork
                  src={a.image}
                  seed={a.id}
                  label={a.name}
                  alt={a.name}
                  className="aspect-square w-full rounded-full object-cover"
                />
                <p className="mt-1 truncate text-[11px] font-semibold text-muted">{a.name}</p>
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={() => (history.length > 1 ? router.back() : router.push("/"))}
      aria-label="Go back"
      className="flex w-fit items-center gap-1.5 text-xs font-semibold text-muted transition hover:text-ink"
    >
      <span className="grid size-9 place-items-center rounded-full border border-hairline bg-card">
        <ChevronLeft className="size-4" />
      </span>
      Back
    </button>
  );
}
