"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { albumTypeLabel } from "@/lib/labels";
import type { Album } from "@/types";

/**
 * "Listen to the new album" banner — artwork, line, chevron; the whole
 * card opens the release. Shown when the newest release carries a real
 * exact date within the window.
 */
export default function NewReleaseBanner({ album }: { album: Album }) {
  const router = useRouter();
  const type = albumTypeLabel(album.type).toLowerCase();

  return (
    <button
      type="button"
      onClick={() => router.push(`/albums/${encodeURIComponent(album.id)}`)}
      className="flex w-full items-center gap-3 rounded-card bg-card/70 p-2.5 text-left transition hover:bg-card"
    >
      <Artwork
        src={album.artwork}
        seed={album.id}
        label={album.title}
        alt={album.title}
        className="size-11 shrink-0 rounded-lg object-cover shadow-md shadow-black/40"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-bold text-ink">Listen to the new {type}</span>
        <span className="block truncate text-[11px] text-muted">
          {album.title}
          {album.year ? ` · ${album.year}` : ""}
        </span>
      </span>
      <ChevronRight className="size-5 shrink-0 text-faint" />
    </button>
  );
}
