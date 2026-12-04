"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BadgeCheck, Check, ChevronLeft, Heart, MoreHorizontal, Play, Shuffle } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { formatCount } from "@/lib/client/fetcher";
import { usePlayerStore } from "@/lib/store/player";
import { useSession } from "@/lib/store/session";
import { useUi } from "@/lib/store/ui";
import type { Album, Artist } from "@/types";

interface ArtistHeroProps {
  artist: Artist;
  /** Real Spotify monthly listeners when the profile endpoint reports them. */
  monthlyListeners?: number;
  /** Real Spotify followers (About card also shows them). */
  followers?: number;
  /** Newest own release — the small stacked-artwork shortcut in the control row. */
  latest?: Album | null;
  trackCount: number;
  onPlay: () => void;
  onShuffle: () => void;
}

/**
 * Full-bleed artist hero, Spotify-style: photo, name + verified badge over
 * the gradient, listener count under the photo, then the control row —
 * latest-release shortcut, Follow, options on the left; shuffle and the
 * round play button on the right.
 *
 * Collapsing header: a viewport-fixed compact bar (back button + small
 * artist name) sits over the photo, transparent at rest. As the big name
 * scrolls under the bar it cross-fades into the compact title and the bar
 * gains its solid background — driven purely by scroll position, so it
 * reverses smoothly and the two titles are never fully visible together.
 */
export default function ArtistHero({ artist, monthlyListeners, followers, latest, trackCount, onPlay, onShuffle }: ArtistHeroProps) {
  const router = useRouter();
  const session = useSession();
  const following = session.isFollowingArtist(artist.id);
  const shuffleOn = usePlayerStore((s) => s.shuffle);
  const [menuOpen, setMenuOpen] = useState(false);
  const [shared, setShared] = useState(false);

  const barRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const nameRef = useRef<HTMLDivElement | null>(null);
  const photoRef = useRef<HTMLDivElement | null>(null);

  // Scroll-driven collapse. The app scrolls inside <main> (not the window),
  // so the listener goes on the scroll container found from the photo.
  // Styles are written straight to the nodes inside a rAF — no re-renders.
  useEffect(() => {
    const scroller = photoRef.current?.closest("main");
    if (!scroller) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
    const update = () => {
      raf = 0;
      const bar = barRef.current;
      const name = nameRef.current;
      const title = titleRef.current;
      if (!bar || !name || !title) return;
      // d > 0 while the big name is sliding under the compact bar.
      const d = bar.getBoundingClientRect().bottom - name.getBoundingClientRect().top;
      const nameOut = clamp01(d / 56); // big name is gone first…
      const titleIn = clamp01((d - 10) / 52); // …then the compact title lands
      const barIn = clamp01((d - 6) / 64); // solid bg completes as the photo clears
      name.style.opacity = String(1 - nameOut);
      title.style.opacity = String(titleIn);
      if (!reduceMotion) title.style.transform = `translate(-50%, calc(-50% + ${((1 - titleIn) * 8).toFixed(2)}px))`;
      const bg = bar.firstElementChild as HTMLElement | null;
      if (bg) bg.style.opacity = String(barIn);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    update();
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  const share = async () => {
    setMenuOpen(false);
    const url = typeof window !== "undefined" ? window.location.href : "";
    try {
      if (navigator.share) await navigator.share({ title: artist.name, url });
      else {
        await navigator.clipboard.writeText(url);
        setShared(true);
        setTimeout(() => setShared(false), 1600);
      }
    } catch {
      /* user cancelled — nothing to report */
    }
  };

  const listeners =
    monthlyListeners !== undefined
      ? `${formatCount(monthlyListeners)} monthly listeners`
      : followers !== undefined
        ? `${formatCount(followers)} followers`
        : undefined;

  return (
    <>
      {/* Compact collapsing bar. Fixed to the viewport, capped to the app
          column and centred, so it matches the hero's width on every
          breakpoint; its background fades in only while collapsing. */}
      <div ref={barRef} className="fixed left-1/2 top-0 z-30 w-full max-w-[1400px] -translate-x-1/2">
        <div className="absolute inset-0 border-b border-hairline bg-bg opacity-0" aria-hidden />
        <div className="px-4 pt-[env(safe-area-inset-top)] md:px-6">
          <div className="relative flex h-12 items-center">
            <button
              type="button"
              onClick={() => (history.length > 1 ? router.back() : router.push("/"))}
              aria-label="Go back"
              className="grid size-9 shrink-0 place-items-center rounded-full bg-black/45 text-ink backdrop-blur transition hover:bg-black/65"
            >
              <ChevronLeft className="size-5" />
            </button>
            <span
              ref={titleRef}
              className="pointer-events-none absolute left-1/2 top-1/2 max-w-[70%] truncate text-sm font-extrabold text-ink opacity-0"
            >
              {artist.name}
            </span>
          </div>
        </div>
      </div>

      <header className="relative -mx-4 -mt-4 md:-mx-6 md:-mt-6">
        <div ref={photoRef} className="relative">
          <Artwork
            src={artist.image}
            seed={artist.id}
            label={artist.name}
            alt={artist.name}
            className="aspect-square w-full object-cover md:aspect-[21/9]"
            loading="eager"
          />
          <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-transparent to-black/45" />
          <div className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-bg via-bg/70 to-transparent" />

          {/* Name block rides the photo gradient and fades out under the bar */}
          <div ref={nameRef} className="absolute inset-x-0 bottom-0 px-4 pb-4 md:px-6 md:pb-6">
            <h1 className="text-4xl font-extrabold leading-none tracking-tight text-ink drop-shadow-lg md:text-7xl">{artist.name}</h1>
            {artist.verified && (
              <p className="mt-2 flex items-center gap-1.5 text-xs font-bold text-cyan drop-shadow">
                <BadgeCheck className="size-4" /> Verified artist
              </p>
            )}
          </div>
        </div>

        {/* Listener count sits under the photo, like Spotify */}
        <div className="px-4 pb-1 pt-3 md:px-6">
          {listeners && <p className="text-xs font-semibold text-muted">{listeners}</p>}

          <div className="mt-2.5 flex items-center gap-2.5">
            {latest && (
              <button
                type="button"
                aria-label={`Go to ${latest.title}`}
                onClick={() => router.push(`/albums/${encodeURIComponent(latest.id)}`)}
                className="relative shrink-0"
              >
                <Artwork
                  src={latest.artwork}
                  seed={latest.id}
                  label={latest.title}
                  alt={latest.title}
                  className="size-11 rounded-lg object-cover shadow-md shadow-black/40"
                />
                <span className="absolute -bottom-1 -left-1 size-3 rounded-sm bg-bg/90 ring-1 ring-hairline" aria-hidden />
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
                className={`rounded-pill border px-4 py-2 text-xs font-bold transition ${
                  following ? "border-electric bg-electric/12 text-cyan" : "border-hairline text-ink hover:bg-white/6"
                }`}
              >
                {following ? "Following" : "Follow"}
              </button>
            )}

            <div className="relative">
              <button
                type="button"
                aria-label="More options"
                onClick={() => setMenuOpen((v) => !v)}
                className="grid size-9 place-items-center rounded-full text-faint transition hover:bg-white/6 hover:text-ink"
              >
                <MoreHorizontal className="size-5" />
              </button>
              {menuOpen && (
                <>
                  <button type="button" aria-hidden className="fixed inset-0 z-40 cursor-default" onClick={() => setMenuOpen(false)} />
                  <div className="absolute left-0 top-10 z-50 w-52 overflow-hidden rounded-xl border border-hairline bg-card py-1 shadow-2xl shadow-black/50">
                    <button
                      type="button"
                      onClick={() => void share()}
                      className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs font-semibold text-ink transition hover:bg-white/6"
                    >
                      {shared ? <Check className="size-4 text-success" /> : null}
                      {shared ? "Link copied" : "Share artist"}
                    </button>
                    {latest && (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          router.push(`/albums/${encodeURIComponent(latest.id)}`);
                        }}
                        className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs font-semibold text-ink transition hover:bg-white/6"
                      >
                        Go to latest release
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            <div className="flex-1" />

            {trackCount > 1 && (
              <button
                type="button"
                aria-label={shuffleOn ? "Shuffle on" : "Shuffle artist"}
                aria-pressed={shuffleOn}
                onClick={onShuffle}
                className="relative grid size-10 place-items-center rounded-full text-ink transition hover:bg-white/6"
              >
                <Shuffle className={`size-5 ${shuffleOn ? "text-cyan" : ""}`} />
                {shuffleOn && <span className="absolute bottom-1 left-1/2 size-1 -translate-x-1/2 rounded-full bg-cyan" aria-hidden />}
              </button>
            )}
            {trackCount > 0 && (
              <button
                type="button"
                onClick={onPlay}
                aria-label="Play artist"
                className="grid size-14 place-items-center rounded-full bg-electric text-white shadow-lg shadow-black/40 transition hover:bg-cyan md:size-16"
              >
                <Play className="size-6 fill-current" />
              </button>
            )}
          </div>
        </div>
      </header>
    </>
  );
}
