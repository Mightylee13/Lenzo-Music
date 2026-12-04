"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import Artwork from "@/components/ui/Artwork";
import { albumTypeLabel } from "@/lib/labels";
import type { Album } from "@/types";

type Filter = "all" | "album" | "single" | "ep" | "compilation";
type Sort = "newest" | "oldest";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "album", label: "Albums" },
  { key: "single", label: "Singles" },
  { key: "ep", label: "EPs" },
  { key: "compilation", label: "Compilations" },
];

const PAGE = 12;

/**
 * Discography: filter + sort pills, a horizontal Popular Releases row when
 * collapsed, and a full grid once expanded. Sections stay hidden when the
 * filtered set is empty.
 */
export default function Discography({ albums }: { albums: Album[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("newest");
  const [expanded, setExpanded] = useState(false);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: albums.length, album: 0, single: 0, ep: 0, compilation: 0 };
    for (const a of albums) c[a.type] = (c[a.type] ?? 0) + 1;
    return c;
  }, [albums]);

  const sorted = useMemo(() => {
    const list = albums.filter((a) => filter === "all" || a.type === filter);
    return [...list].sort((a, b) =>
      sort === "newest"
        ? (b.year ?? 0) - (a.year ?? 0) || (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "") || a.title.localeCompare(b.title)
        : (a.year ?? 9999) - (b.year ?? 9999) || (a.releaseDate ?? "").localeCompare(b.releaseDate ?? "") || a.title.localeCompare(b.title)
    );
  }, [albums, filter, sort]);

  if (albums.length === 0) return null;
  const visible = expanded ? sorted : sorted.slice(0, PAGE);
  const hasFilters = Object.entries(counts).some(([k, n]) => k !== "all" && n > 0);

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-extrabold text-ink">Discography</h2>
        <div className="flex gap-1.5">
          {(["newest", "oldest"] as Sort[]).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSort(s)}
              className={`rounded-pill px-3 py-1 text-[11px] font-bold capitalize transition ${
                sort === s ? "bg-white/14 text-ink" : "bg-white/6 text-muted hover:text-ink"
              }`}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {hasFilters && (
        <div className="hide-scrollbar -mx-1 mb-3 flex gap-1.5 overflow-x-auto px-1 pb-0.5">
          {FILTERS.filter((f) => f.key === "all" || counts[f.key] > 0).map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={`shrink-0 rounded-pill px-3 py-1.5 text-[11px] font-bold transition ${
                filter === f.key ? "bg-electric text-white" : "bg-white/6 text-muted hover:text-ink"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      )}

      {sorted.length === 0 ? (
        <p className="text-xs text-muted">No {filter === "all" ? "releases" : FILTERS.find((f) => f.key === filter)?.label.toLowerCase()} found.</p>
      ) : (
        <div
          className={
            expanded
              ? "grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6"
              : "hide-scrollbar -mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-1"
          }
        >
          {visible.map((al) => (
            <Link
              key={al.id}
              href={`/albums/${encodeURIComponent(al.id)}`}
              className={`group text-left ${expanded ? "" : "w-24 shrink-0 snap-start md:w-28"}`}
            >
              <Artwork
                src={al.artwork}
                seed={al.id}
                label={al.title}
                alt={al.title}
                className="aspect-square w-full rounded-xl object-cover shadow-lg shadow-black/40 transition group-hover:brightness-110"
              />
              <p className="mt-1.5 truncate text-xs font-bold text-ink">{al.title}</p>
              <p className="truncate text-[11px] text-muted">
                {albumTypeLabel(al.type)}
                {al.year ? ` · ${al.year}` : ""}
              </p>
            </Link>
          ))}
        </div>
      )}

      {sorted.length > PAGE && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-3 text-xs font-bold text-cyan transition hover:underline"
        >
          {expanded ? "Show less" : `Show all ${sorted.length}`}
        </button>
      )}
    </section>
  );
}
