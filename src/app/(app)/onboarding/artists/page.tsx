"use client";

import { Suspense, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Check, Loader2, SearchIcon, UserPlus } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { TrackListSkeleton } from "@/components/ui/skeletons";
import { useApi, useDebounced } from "@/lib/client/hooks";
import { useSession } from "@/lib/store/session";
import { useUi } from "@/lib/store/ui";
import type { LenzoHomeSection, LenzoSuggestion } from "@/lib/api/lenzoApi";
import type { Artist } from "@/types";

/* ============================================================
   PICK YOUR ARTISTS — the signup step Spotify has: a grid of
   popular artists to choose from (these follows seed the home
   feed), with search for anyone not in the list. Existing users
   reach it from Settings, so it always starts from what they
   already follow.
   ============================================================ */

interface HomeFeed {
  greeting?: string;
  note?: string;
  sections: LenzoHomeSection[];
}

/** The curated board (Nigerian lead) via /api/music/onboarding-artists. */
interface BoardArtist {
  id: string;
  name: string;
  image: string;
}

export default function OnboardingArtistsPage() {
  return (
    <Suspense fallback={<TrackListSkeleton count={6} />}>
      <PickerInner />
    </Suspense>
  );
}

function PickerInner() {
  const router = useRouter();
  const search = useSearchParams();
  const next = search.get("next") || "/";
  const session = useSession();
  const board = useApi<{ artists: BoardArtist[] }>("/api/music/onboarding-artists");
  const feed = useApi<HomeFeed>("/api/music/spotify-home");

  const [typed, setTyped] = useState("");
  const debounced = useDebounced(typed.trim(), 200);
  const suggest = useApi<{ suggestions: LenzoSuggestion[] }>(
    debounced.length >= 2 ? `/api/music/suggest?q=${encodeURIComponent(debounced)}` : null
  );

  // The curated board first; the Spotify home feed's artist shelf is the
  // fallback when the board is unavailable.
  const popular = useMemo(() => {
    if (board.data?.artists?.length) {
      return board.data.artists.map((a) => ({ id: a.id, title: a.name, image: a.image }));
    }
    const sections = feed.data?.sections ?? [];
    const shelf = sections.find((s) => s.items.some((i) => i.type === "artist")) ?? null;
    return (shelf?.items ?? []).filter((i) => i.type === "artist");
  }, [board.data, feed.data]);

  // Artist hits from the suggest endpoint — for anyone not in the grid.
  const searched = useMemo(
    () => (suggest.data?.suggestions ?? []).filter((s) => s.type === "artist"),
    [suggest.data]
  );

  if (!session.ready) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="size-5 animate-spin text-faint" />
      </div>
    );
  }

  if (!session.user) {
    return (
      <div className="flex flex-col items-center gap-4 py-14 text-center">
        <span className="grid size-14 place-items-center rounded-full bg-white/8 text-cyan">
          <UserPlus className="size-6" />
        </span>
        <h1 className="text-xl font-extrabold tracking-tight text-ink">Pick your artists</h1>
        <p className="max-w-xs text-sm text-muted">Sign in first — your picks shape your home feed.</p>
        <Link
          href={`/login?next=${encodeURIComponent("/onboarding/artists")}`}
          className="mt-2 rounded-pill bg-electric px-6 py-2.5 text-sm font-bold text-white hover:bg-cyan"
        >
          Sign in
        </Link>
      </div>
    );
  }

  const followed = session.library.followedArtists;
  const toggle = async (id: string, name: string, image?: string | null) => {
    try {
      await session.toggleFollowArtist({ id, name, image: image ?? "" } as Artist);
    } catch (err) {
      useUi.getState().showToast(err instanceof Error ? err.message : "Could not update follows", "error");
    }
  };

  return (
    <div className="flex flex-col gap-6 pb-28 animate-fade-in">
      <header>
        <h1 className="text-2xl font-extrabold tracking-tight text-ink md:text-3xl">Pick your artists</h1>
        <p className="mt-1 text-sm text-muted">Choose a few you like — we build your home feed around them.</p>
      </header>

      {/* Search — anyone not in the grid */}
      <div className="flex items-center gap-2.5 rounded-pill border border-hairline bg-card px-4 py-3 focus-within:border-cyan/60">
        <SearchIcon className="size-5 shrink-0 text-muted" />
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="Search artists…"
          className="min-w-0 flex-1 bg-transparent text-base font-medium text-ink outline-none placeholder:text-faint"
          aria-label="Search artists"
        />
      </div>

      {typed.trim().length >= 2 ? (
        <section>
          <h2 className="mb-3 text-sm font-bold text-ink">Results</h2>
          {suggest.loading && (
            <div className="flex justify-center py-6">
              <Loader2 className="size-4 animate-spin text-faint" />
            </div>
          )}
          <div className="flex flex-col">
            {searched.map((a) =>
              a.id ? (
                <ArtistToggleRow
                  key={a.id}
                  id={a.id}
                  name={a.text}
                  image={a.image}
                  on={session.isFollowingArtist(a.id)}
                  onToggle={() => void toggle(a.id as string, a.text, a.image)}
                />
              ) : null
            )}
            {!suggest.loading && searched.length === 0 && (
              <p className="py-6 text-center text-sm text-muted">No artists found for “{debounced}”.</p>
            )}
          </div>
        </section>
      ) : (
        <section>
          <h2 className="mb-1 text-sm font-bold text-ink">Popular</h2>
          <p className="mb-3 text-[11px] text-muted">Nigerian artists first — tap to follow, tap again to drop.</p>
          {((board.loading && !board.data) || (feed.loading && !feed.data && !board.data)) ? (
            <div className="grid grid-cols-3 gap-3 md:grid-cols-5 md:gap-4">
              {Array.from({ length: 12 }).map((_, i) => (
                <div key={i} className="skeleton aspect-square rounded-full" />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-x-3 gap-y-4 md:grid-cols-5 md:gap-x-4">
              {popular.map((a) => {
                const on = session.isFollowingArtist(a.id);
                return (
                  <button key={a.id} type="button" onClick={() => void toggle(a.id, a.title, a.image)} className="group text-left">
                    <span className="relative block">
                      <Artwork
                        src={a.image ?? ""}
                        seed={a.id}
                        label={a.title}
                        alt={a.title}
                        className={`aspect-square w-full rounded-full object-cover transition ${on ? "ring-2 ring-cyan" : "group-hover:opacity-85"}`}
                      />
                      {on && (
                        <span className="absolute bottom-1 right-1 grid size-6 place-items-center rounded-full bg-cyan text-white shadow-md">
                          <Check className="size-3.5" />
                        </span>
                      )}
                    </span>
                    <span className="mt-1.5 block truncate text-center text-xs font-bold text-ink">{a.title}</span>
                  </button>
                );
              })}
              {!board.loading && !feed.loading && popular.length === 0 && (
                <p className="col-span-full py-6 text-center text-sm text-muted">Popular artists are unavailable right now — search above instead.</p>
              )}
            </div>
          )}
        </section>
      )}

      {/* Sticky continue bar */}
      <div className="fixed inset-x-0 bottom-[calc(var(--dock-h,4.5rem)+env(safe-area-inset-bottom))] z-20 flex justify-center px-4">
        <button
          type="button"
          onClick={() => router.push(next)}
          className="flex items-center gap-2 rounded-pill bg-electric px-7 py-3 text-sm font-bold text-white shadow-xl shadow-black/40 transition hover:bg-cyan"
        >
          {followed.length > 0 ? `Continue with ${followed.length} artist${followed.length === 1 ? "" : "s"}` : "Continue"}
        </button>
      </div>
    </div>
  );
}

/** One search-result row with the same follow toggle as the grid. */
function ArtistToggleRow({
  id,
  name,
  image,
  on,
  onToggle,
}: {
  id: string;
  name: string;
  image?: string | null;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <button type="button" onClick={onToggle} className="flex items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-white/4">
      <Artwork src={image ?? ""} seed={id} label={name} alt="" className="size-11 shrink-0 rounded-full object-cover" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-bold text-ink">{name}</span>
        <span className="block text-xs text-muted">Artist</span>
      </span>
      <span
        className={`grid size-8 shrink-0 place-items-center rounded-pill border text-xs font-bold transition ${
          on ? "border-cyan bg-cyan text-white" : "border-hairline text-muted"
        }`}
      >
        {on ? <Check className="size-4" /> : "Follow"}
      </span>
    </button>
  );
}
