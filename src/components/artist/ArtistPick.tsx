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

const KIND_LABELS: Record<string, string> = {
  album: "Album",
  single: "Single",
  ep: "EP",
  track: "Track",
  playlist: "Playlist",
};

/**
 * The artist's pinned item on their Spotify profile — track, album or
 * playlist with their own comment ("OUT NOW!!"). Spotify layout: small
 * "Artist pick" label, the artist's avatar + name, the featured artwork
 * with title and kind, then their comment. Play resolves the item through
 * the album catalogue when it is a release; anything else opens it.
 * Hidden when the profile reports no pick.
 */
export default function ArtistPick({
  pick,
  artistName,
  artistImage,
}: {
  pick: ArtistPickData;
  artistName: string;
  artistImage?: string;
}) {
  const router = useRouter();
  const [starting, setStarting] = useState(false);
  if (!pick?.title) return null;

  const isRelease = pick.kind === "album" || pick.kind === "single" || pick.kind === "ep" || pick.kind === "track";
  const albumKey = `al_${slug(`${pick.title}-${artistName}`)}`;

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
        const res = await fetch(`/api/music/album/${encodeURIComponent(albumKey)}`);
        const json = (await res.json()) as { album?: { tracks?: import("@/types").Track[] }; error?: string };
        const tracks = json.album?.tracks ?? [];
        if (!res.ok || tracks.length === 0) throw new Error(json?.error ?? "No playable tracks yet");
        usePlayerStore.getState().playQueue(tracks, 0);
      }
    } catch (err) {
      useUi.getState().showToast(err instanceof Error ? err.message : "Could not start the pick", "error");
      if (isRelease) router.push(`/albums/${encodeURIComponent(albumKey)}`);
    } finally {
      setStarting(false);
    }
  };

  // Tapping the artwork opens the release (like Spotify); a lone track plays.
  const openPick = () => {
    if (pick.kind === "track") void play();
    else router.push(`/albums/${encodeURIComponent(albumKey)}`);
  };

  return (
    <section>
      <p className="mb-2 text-[11px] font-bold uppercase tracking-wide text-muted">Artist pick</p>

      {/* Artist row: their own avatar beside their name */}
      <div className="flex items-center gap-2">
        <Artwork
          src={artistImage}
          seed={artistName}
          label={artistName}
          alt=""
          className="size-6 shrink-0 rounded-full object-cover"
        />
        <span className="truncate text-xs font-bold text-ink">{artistName}</span>
      </div>

      {/* Featured content: artwork, title, kind, play */}
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={openPick}
          aria-label={pick.kind === "track" ? `Play ${pick.title}` : `Open ${pick.title}`}
          className="shrink-0 transition hover:opacity-90 active:scale-[0.98]"
        >
          <Artwork
            src={pick.image}
            seed={pick.title || artistName}
            label={pick.title}
            alt={pick.title || ""}
            className="size-16 rounded-lg object-cover shadow-lg shadow-black/40 md:size-20"
          />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-extrabold text-ink">{pick.title}</p>
          <p className="truncate text-xs text-muted">{pick.subtitle || KIND_LABELS[pick.kind ?? ""] || "Pinned by the artist"}</p>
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

      {/* The artist's own message, as on Spotify */}
      {pick.comment && (
        <p className="mt-2.5 inline-block max-w-full truncate rounded-pill bg-white/8 px-3 py-1.5 text-[11px] font-semibold text-muted">
          {pick.comment}
        </p>
      )}
    </section>
  );
}
