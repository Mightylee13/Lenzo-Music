"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Play } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { usePlayerStore } from "@/lib/store/player";
import { useUi } from "@/lib/store/ui";
import { slug } from "@/lib/api/normalizers";

export interface ArtistPickData {
  title?: string;
  subtitle?: string;
  comment?: string;
  image?: string;
  kind?: string;
  url?: string;
}

/**
 * The artist's pinned item on their Spotify profile — track, album or
 * playlist with their own comment ("OUT NOW!!"). Play resolves the item
 * through the album catalogue when it is a release; anything else opens
 * it. Hidden when the profile reports no pick.
 */
export default function ArtistPick({ pick, artistName }: { pick: ArtistPickData; artistName: string }) {
  const router = useRouter();
  const [starting, setStarting] = useState(false);
  if (!pick?.title) return null;

  const isRelease = pick.kind === "album" || pick.kind === "single" || pick.kind === "ep" || pick.kind === "track";

  const play = async () => {
    if (starting) return;
    setStarting(true);
    try {
      if (pick.kind === "track" && pick.url?.includes("/track/")) {
        const tid = pick.url.split("/track/")[1]?.split(/[?#]/)[0];
        if (!tid) throw new Error("no id");
        // The player store resolves catalogue tracks itself.
        const track = {
          id: `tr_sp_${tid}`,
          title: pick.title || "",
          artist: artistName,
          artwork: pick.image || "",
          source: "spotify",
          url: pick.url,
          providerId: tid,
        } as import("@/types").Track;
        usePlayerStore.getState().playTrack(track, [track]);
      } else {
        const key = `al_${slug(`${pick.title}-${artistName}`)}`;
        const res = await fetch(`/api/music/album/${encodeURIComponent(key)}`);
        const json = (await res.json()) as { album?: { tracks?: import("@/types").Track[] }; error?: string };
        const tracks = json.album?.tracks ?? [];
        if (!res.ok || tracks.length === 0) throw new Error(json?.error ?? "No playable tracks yet");
        usePlayerStore.getState().playQueue(tracks, 0);
      }
    } catch (err) {
      useUi.getState().showToast(err instanceof Error ? err.message : "Could not start the pick", "error");
      if (isRelease) router.push(`/albums/${encodeURIComponent(`al_${slug(`${pick.title}-${artistName}`)}`)}`);
    } finally {
      setStarting(false);
    }
  };

  return (
    <section>
      <h2 className="mb-3 text-lg font-bold text-ink">Artist pick</h2>
      <div className="flex items-center gap-3 rounded-card bg-card/70 p-3">
        <Artwork
          src={pick.image}
          seed={pick.title || artistName}
          label={pick.title}
          alt={pick.title || ""}
          className="size-20 shrink-0 rounded-xl object-cover shadow-lg shadow-black/40 md:size-24"
        />
        <div className="min-w-0 flex-1">
          {pick.comment && (
            <span className="inline-block max-w-full truncate rounded-pill bg-electric/15 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-cyan">
              {pick.comment}
            </span>
          )}
          <p className="mt-1.5 truncate text-sm font-extrabold text-ink">{pick.title}</p>
          <p className="truncate text-[11px] text-muted">{pick.subtitle || "Pinned by the artist"}</p>
        </div>
        <button
          type="button"
          onClick={() => void play()}
          aria-label={`Play ${pick.title}`}
          className="grid size-10 shrink-0 place-items-center rounded-full bg-electric text-white shadow-lg transition hover:bg-cyan"
        >
          {starting ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4 fill-current" />}
        </button>
      </div>
    </section>
  );
}
