"use client";

import { useParams, useRouter } from "next/navigation";
import { ChevronLeft, Play, Shuffle } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import TrackList from "@/components/tracks/TrackList";
import { BannerSkeleton, ErrorState } from "@/components/ui/skeletons";
import { formatDuration } from "@/lib/client/fetcher";
import { useApi } from "@/lib/client/hooks";
import { usePlayerStore } from "@/lib/store/player";
import type { Track } from "@/types";

type Payload = {
  playlist: { id: string; title: string; owner: string; description: string; cover: string | null; trackCount: number };
  tracks: Track[];
};

/** A Spotify-made mix (radio/chart cards from the home feed) opened as a
    real page: header, play/shuffle and the full track list. */
export default function MixPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const router = useRouter();
  const { data, loading, error, reload } = useApi<Payload>(
    id ? `/api/music/spotify-playlist/${encodeURIComponent(id)}` : null,
  );
  const shuffleOn = usePlayerStore((s) => s.shuffle);

  if (loading) return <div className="animate-fade-in"><BannerSkeleton /></div>;
  if (error)
    return (
      <div className="animate-fade-in">
        <ErrorState message={error} onRetry={reload} />
      </div>
    );
  if (!data) return null;

  const { playlist, tracks } = data;
  const totalSeconds = tracks.reduce((acc, t) => acc + (t.duration || 0), 0);

  return (
    <div className="flex flex-col gap-6 animate-fade-in">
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

      <header className="flex flex-col gap-5 md:flex-row md:items-end">
        <Artwork
          src={playlist.cover ?? ""}
          seed={playlist.id}
          label={playlist.title}
          alt={playlist.title}
          className="size-40 rounded-2xl object-cover shadow-2xl shadow-black/50 md:size-52"
          loading="eager"
        />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-cyan">Mix · {playlist.owner}</p>
          <h1 className="mt-1 text-3xl font-extrabold tracking-tight text-ink md:text-5xl">{playlist.title}</h1>
          {playlist.description && <p className="mt-2 max-w-2xl text-sm text-muted">{playlist.description}</p>}
          <p className="mt-2 text-xs text-muted">
            {tracks.length} songs
            {totalSeconds ? ` · ${Math.floor(totalSeconds / 3600)}h ${Math.round((totalSeconds % 3600) / 60)}m` : ""}
          </p>

          {tracks.length > 0 && (
            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => usePlayerStore.getState().playQueue(tracks, 0)}
                className="flex items-center gap-2 rounded-pill bg-white px-6 py-3 text-sm font-bold text-bg shadow-lg transition hover:scale-[1.02]"
              >
                <Play className="size-4 fill-current" /> Play
              </button>
              <button
                type="button"
                onClick={() => usePlayerStore.getState().toggleShuffle()}
                className={`flex items-center gap-2 rounded-pill border px-5 py-3 text-sm font-bold transition ${
                  shuffleOn ? "border-cyan/60 bg-cyan/10 text-cyan" : "border-hairline text-ink hover:bg-white/6"
                }`}
                aria-pressed={shuffleOn}
              >
                <Shuffle className="size-4" /> Shuffle{shuffleOn ? " on" : ""}
              </button>
            </div>
          )}
        </div>
      </header>

      <TrackList tracks={tracks} showIndex warmLimit={12} emptyMessage="This mix has no streamable tracks right now." />
      {totalSeconds > 0 && <p className="text-[11px] text-faint">Total run time {formatDuration(totalSeconds)}</p>}
    </div>
  );
}
