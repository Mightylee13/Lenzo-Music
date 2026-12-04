"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import TrackList from "@/components/tracks/TrackList";
import { formatDuration } from "@/lib/client/fetcher";
import type { Track } from "@/types";

interface PopularTracksProps {
  tracks: Track[];
  playCounts?: Record<string, number>;
  /** Server pagination continuation (next lenzo window), if any. */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}

const INITIAL_COUNT = 5;

/** Numbered popular rows: five first, Show more reveals the rest in place. */
export default function PopularTracks({ tracks, playCounts, hasMore, loadingMore, onLoadMore }: PopularTracksProps) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? tracks : tracks.slice(0, INITIAL_COUNT);

  // Spotify puts the play count under the title; rows without one show the duration.
  const subtitle = playCounts
    ? (t: Track) => (playCounts[t.id] !== undefined ? playCounts[t.id].toLocaleString("en-US") : formatDuration(t.duration))
    : undefined;

  return (
    <section>
      <h2 className="mb-3 text-xl font-extrabold text-ink">Popular</h2>
      <TrackList
        tracks={visible}
        showIndex
        showAlbum={false}
        playCounts={playCounts}
        subtitle={subtitle}
        emptyMessage="No tracks found for this artist yet."
      />
      {tracks.length > INITIAL_COUNT && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-2 flex items-center gap-1 text-xs font-bold text-muted transition hover:text-ink"
        >
          {expanded ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
      {expanded && hasMore && onLoadMore && (
        <div className="mt-4 flex justify-center">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            className="flex items-center gap-2 rounded-pill border border-hairline px-5 py-2.5 text-xs font-bold text-ink transition hover:bg-white/6 disabled:opacity-60"
          >
            {loadingMore && <Loader2 className="size-3.5 animate-spin" />}
            {loadingMore ? "Loading…" : "Load more songs"}
          </button>
        </div>
      )}
    </section>
  );
}
