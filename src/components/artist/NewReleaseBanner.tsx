"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Play } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { usePlayerStore } from "@/lib/store/player";
import { useUi } from "@/lib/store/ui";
import { albumTypeLabel } from "@/lib/labels";
import type { Album } from "@/types";

/**
 * "Listen to the new release" banner — shown only when the newest release
 * carries a real, exact date within the window. Whole card navigates to the
 * album page; the play button starts the release's own tracklist.
 */
export default function NewReleaseBanner({ album }: { album: Album }) {
  const router = useRouter();
  const [starting, setStarting] = useState(false);

  const play = async () => {
    if (starting) return;
    setStarting(true);
    try {
      const res = await fetch(`/api/music/album/${encodeURIComponent(album.id)}`);
      const json = (await res.json()) as { album?: Album; error?: string };
      const tracks = json.album?.tracks ?? [];
      if (!res.ok || tracks.length === 0) throw new Error(json?.error ?? "No playable tracks yet");
      usePlayerStore.getState().playQueue(tracks, 0);
    } catch (err) {
      useUi.getState().showToast(err instanceof Error ? err.message : "Could not start the release", "error");
      router.push(`/albums/${encodeURIComponent(album.id)}`);
    } finally {
      setStarting(false);
    }
  };

  return (
    <button
      type="button"
      onClick={() => router.push(`/albums/${encodeURIComponent(album.id)}`)}
      className="group relative block w-full overflow-hidden rounded-card text-left"
    >
      <div className="absolute inset-0">
        <Artwork src={album.artwork} seed={album.id} label={album.title} alt="" className="size-full object-cover opacity-45 blur-xl" />
        <div className="absolute inset-0 bg-gradient-to-r from-bg/90 via-bg/60 to-transparent" />
      </div>
      <div className="relative flex items-center gap-3 p-3">
        <Artwork
          src={album.artwork}
          seed={album.id}
          label={album.title}
          alt={album.title}
          className="size-16 shrink-0 rounded-xl object-cover shadow-lg shadow-black/40"
        />
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-cyan">New release</p>
          <p className="mt-0.5 truncate text-sm font-extrabold text-ink">{album.title}</p>
          <p className="truncate text-xs text-muted">
            {albumTypeLabel(album.type)}
            {album.year ? ` · ${album.year}` : ""}
          </p>
        </div>
        <span
          role="button"
          tabIndex={0}
          aria-label={`Play ${album.title}`}
          onClick={(e) => {
            e.stopPropagation();
            void play();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.stopPropagation();
              e.preventDefault();
              void play();
            }
          }}
          className="grid size-10 shrink-0 place-items-center rounded-full bg-electric text-white shadow-lg transition group-hover:bg-cyan"
        >
          {starting ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4 fill-current" />}
        </span>
      </div>
    </button>
  );
}
