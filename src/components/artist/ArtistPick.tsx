"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight, Loader2, Play } from "lucide-react";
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
  /** Raw Spotify entity type from lenzo ("ALBUM" | "TRACK" | …). */
  type?: string;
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
 * playlist with their own comment ("Omo Ologo Out Now!").
 *
 * A SONG gets Spotify's big banner card (their screenshot): banner
 * artwork with the avatar + message pill top-left and the item's thumb,
 * title and kind along the bottom. Songs arrive as either a lone track
 * entity or a one-track "Single" release — both take the banner. True
 * albums and EPs keep the compact row: small "Artist pick" label,
 * avatar + name, artwork with title/kind and a play button. Play
 * resolves through the album catalogue when it is a release; a lone
 * track plays through the existing player. Hidden when the profile
 * reports no pick.
 */
export default function ArtistPick({
  pick,
  artistName,
  artistImage,
  latestTitle,
}: {
  pick: ArtistPickData;
  artistName: string;
  artistImage?: string;
  /** Title of the artist's newest release — a pick for it gets "New Release". */
  latestTitle?: string;
}) {
  const router = useRouter();
  const [starting, setStarting] = useState(false);
  if (!pick?.title) return null;

  const isRelease = pick.kind === "album" || pick.kind === "single" || pick.kind === "ep" || pick.kind === "track";
  const albumKey = `al_${slug(`${pick.title}-${artistName}`)}`;
  const isNew = Boolean(latestTitle) && slug(latestTitle as string) === slug(pick.title);
  const subtitle = [pick.subtitle || KIND_LABELS[pick.kind ?? ""], isNew ? "New Release" : null]
    .filter(Boolean)
    .join(" • ");
  // Spotify models a SONG pick in two shapes: a lone track entity, or a
  // one-track release typed "Single" (lenzo reports those as kind:"album",
  // e.g. Zinoleesky's "Omo Ologo" → subtitle "Single • New Release"). Both
  // get the big banner card. True albums and EPs keep the compact row.
  const kindText = `${pick.kind ?? ""} ${pick.type ?? ""} ${pick.subtitle ?? ""}`.toLowerCase();
  const isSongPick = /\btrack\b/.test(kindText) || /\bsingle\b/.test(kindText);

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

  // Tapping the card opens the release (like Spotify); a lone track plays.
  const openPick = () => {
    if (pick.kind === "track") void play();
    else router.push(`/albums/${encodeURIComponent(albumKey)}`);
  };

  /* ---------- song (track or single): Spotify's big banner card ---------- */
  if (isSongPick) {
    return (
      <section>
        <h2 className="mb-3 text-xl font-extrabold text-ink">Artist pick</h2>

        <button
          type="button"
          onClick={openPick}
          aria-label={`Play ${pick.title}`}
          className="group relative block w-full overflow-hidden rounded-lg shadow-lg shadow-black/40 transition active:scale-[0.99]"
        >
          <Artwork
            src={pick.image}
            seed={pick.title || artistName}
            label={pick.title}
            alt={pick.title || ""}
            loading="lazy"
            className="aspect-[10/7] w-full object-cover transition-transform duration-500 group-hover:scale-[1.02]"
          />
          {/* Bottom scrim for the item row */}
          <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/85 via-black/40 to-transparent" aria-hidden />

          {/* The artist's own message with their avatar, top-left */}
          {pick.comment && (
            <span className="absolute left-3 top-3 flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-pill bg-white py-1 pl-1 pr-3 shadow-lg shadow-black/30">
              <Artwork src={artistImage} seed={artistName} label={artistName} alt="" className="size-5 shrink-0 rounded-full object-cover" />
              <span className="truncate text-[11px] font-bold text-black">{pick.comment}</span>
            </span>
          )}

          {/* Item row: thumb, title, kind, chevron */}
          <span className="absolute inset-x-3 bottom-3 flex items-center gap-3">
            {starting ? (
              <span className="grid size-12 shrink-0 place-items-center rounded-md bg-black/50">
                <Loader2 className="size-5 animate-spin text-white" />
              </span>
            ) : (
              <Artwork
                src={pick.image}
                seed={pick.title || artistName}
                label={pick.title}
                alt=""
                className="size-12 shrink-0 rounded-md object-cover shadow-md shadow-black/40"
              />
            )}
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-extrabold text-white">{pick.title}</span>
              <span className="block truncate text-xs text-white/60">{subtitle || "Pinned by the artist"}</span>
            </span>
            <ChevronRight className="size-5 shrink-0 text-white/70 transition group-hover:translate-x-0.5" aria-hidden />
          </span>
        </button>
      </section>
    );
  }

  /* ---------- releases: the compact row ---------- */
  return (
    <section>
      <p className="mb-2 text-[11px] font-bold uppercase tracking-wide text-muted">Artist pick</p>

      {/* Artist row: their own avatar beside their name */}
      <div className="flex items-center gap-2">
        <Artwork src={artistImage} seed={artistName} label={artistName} alt="" className="size-6 shrink-0 rounded-full object-cover" />
        <span className="truncate text-xs font-bold text-ink">{artistName}</span>
      </div>

      {/* Featured content: artwork, title, kind, play */}
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={openPick}
          aria-label={`Open ${pick.title}`}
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
          <p className="truncate text-xs text-muted">{subtitle || "Pinned by the artist"}</p>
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
