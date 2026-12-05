"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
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

/* Scroll-progress windows for the collapsing header. */
const MORPH_START_PX = 240; // distance (name → bar top) where the morph begins
const MORPH_END_PX = 10; // distance where the name sits pinned in the bar
const PHOTO_FADE_FROM = 0.4; // the hero photo dissolves over the final 60%
const PHOTO_PIN = 0.9; // how strongly the photo pins while collapsing (1 = fully pinned)

/**
 * Full-bleed artist hero, Spotify-style: photo, name + verified badge over
 * the gradient, listener count under the photo, then the control row —
 * latest-release shortcut, Follow, options on the left; shuffle and the
 * round play button on the right.
 *
 * Collapsing header: as the page scrolls, the photo pins in place (slight
 * drift for depth) while the content and the name slide up over it — the
 * photo effectively collapses under the incoming page and dissolves as it
 * goes. The artist name itself travels up and shrinks into the compact bar
 * (translate + scale toward the bar's centre, so it "lands" as the small
 * title), the verified badge fades, and the bar gains its solid background.
 *
 * The compact bar is PORTALLED to document.body: the page wrapper keeps a
 * live entry animation transform, and any transformed ancestor silently
 * becomes the containing block for position:fixed — the bar would scroll
 * away with the content and the whole collapse would freeze (measured
 * live: barTop tracked the scroll 1:1). Portalled, it is fixed to the real
 * viewport on every breakpoint. Every frame is computed from live rects,
 * so scrolling back reverses the whole thing smoothly — no jumps, no
 * duplicated text.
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
  const nameTextRef = useRef<HTMLSpanElement | null>(null);
  const verifiedRef = useRef<HTMLParagraphElement | null>(null);
  const photoRef = useRef<HTMLDivElement | null>(null);
  const photoFadeRef = useRef<HTMLDivElement | null>(null);
  const scrimFadeRef = useRef<HTMLDivElement | null>(null);

  // Scroll-driven collapse. One capture-phase document listener catches
  // scroll events from EVERY scrolling surface (the app's <main>, the
  // window, any nested scroller) without guessing which one moves.
  // Styles are written straight to the nodes inside a rAF — no re-renders.
  useEffect(() => {
    const scroller = (photoRef.current?.closest("main") as HTMLElement | null) ?? null;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
    // End scale: whatever the h1's font size is, the name lands ~15px —
    // the compact title's size — on every breakpoint.
    let scaleEnd = 0.42;
    const measure = () => {
      const el = nameTextRef.current;
      if (el) {
        const fontSize = parseFloat(getComputedStyle(el).fontSize);
        if (Number.isFinite(fontSize) && fontSize > 0) scaleEnd = Math.min(1, 15 / fontSize);
      }
    };
    measure();
    let raf = 0;
    // The translation currently applied to the morphing name. Its rect
    // INCLUDES the transform, so the natural (layout) position is recovered
    // by subtracting it — otherwise the next target chases its own output
    // and the landing wobbles.
    let applied = { x: 0, y: 0, s: 1 };
    const update = () => {
      raf = 0;
      const bar = barRef.current;
      const nameText = nameTextRef.current;
      const title = titleRef.current;
      if (!bar || !nameText || !title) return;
      const barRect = bar.getBoundingClientRect();
      // The h1 is the name's layout box and is never transformed — measure
      // progress against it so p cannot feed back into itself.
      const holder = (nameText.parentElement as HTMLElement | null) ?? nameText;
      const holderRect = holder.getBoundingClientRect();
      // p: 0 → name at rest on the photo; 1 → name pinned in the bar.
      const p = clamp01((MORPH_START_PX - (holderRect.top - barRect.top)) / (MORPH_START_PX - MORPH_END_PX));

      const bg = bar.firstElementChild as HTMLElement | null;
      if (bg) bg.style.opacity = String(clamp01((p - 0.55) / 0.4));
      if (verifiedRef.current) verifiedRef.current.style.opacity = String(1 - clamp01(p / 0.35));
      const fade = 1 - clamp01((p - PHOTO_FADE_FROM) / (1 - PHOTO_FADE_FROM));
      if (scrimFadeRef.current) scrimFadeRef.current.style.opacity = String(fade);

      // The collapse: counter-translate the photo so it pins to the
      // viewport (0.9× — a whisper of drift for depth) while its container
      // scrolls up and crops it away, bottom-first. The fade rides the
      // same progress, so the picture dissolves exactly while it is being
      // swallowed. Reverses by construction — everything derives from the
      // live scroll position.
      if (photoFadeRef.current) {
        photoFadeRef.current.style.opacity = String(fade);
        if (reduceMotion) {
          photoFadeRef.current.style.transform = "";
        } else {
          const photoH = photoRef.current?.offsetHeight ?? 0;
          const scroll = scroller?.scrollTop ?? window.scrollY;
          const pin = Math.min(scroll * PHOTO_PIN, photoH);
          photoFadeRef.current.style.transform = `translate3d(0, ${pin.toFixed(1)}px, 0)`;
        }
      }

      if (reduceMotion) {
        // No travel: fade the big name under the bar while the compact
        // title fades in, exactly as before.
        nameText.style.transform = "";
        nameText.style.opacity = String(1 - clamp01(p / 0.3));
        title.style.opacity = String(clamp01((p - 0.2) / 0.5));
        title.style.transform = "";
        return;
      }

      // Travel the name to the bar's centre while shrinking it, from its
      // NATURAL centre (rect minus the transform we applied last frame —
      // scale keeps the centre, so only the translation is subtracted).
      const cur = nameText.getBoundingClientRect();
      const natCentreX = cur.left + cur.width / 2 - applied.x;
      const targetX = barRect.left + barRect.width / 2 - natCentreX;
      const targetY = barRect.top + barRect.height / 2 - (holderRect.top + holderRect.height / 2);
      const scale = 1 - (1 - scaleEnd) * p;
      applied = { x: targetX * p, y: targetY * p, s: scale };
      // Crossfade exactly at the landing: the big name hands over to the
      // compact title — never two titles stacked in the bar.
      nameText.style.opacity = String(1 - clamp01((p - 0.75) / 0.25));
      nameText.style.transform = `translate(${applied.x.toFixed(2)}px, ${applied.y.toFixed(2)}px) scale(${scale.toFixed(4)})`;
      // The compact title only takes over once the name has landed.
      title.style.opacity = String(clamp01((p - 0.75) / 0.25));
      title.style.transform = `translate(-50%, calc(-50% + ${((1 - clamp01((p - 0.75) / 0.25)) * 6).toFixed(2)}px))`;
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    const onResize = () => {
      measure();
      onScroll();
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onResize);
    update();
    // Re-measure once the hero image has laid out (sizes shift the name).
    const settle = setTimeout(onScroll, 400);
    return () => {
      clearTimeout(settle);
      document.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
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

  // Portal host for the compact bar — body has no transformed ancestor,
  // so position:fixed means the viewport, always.
  const [barHost, setBarHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setBarHost(document.body);
  }, []);

  const bar = (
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
  );

  return (
    <>
      {/* Compact collapsing bar: portalled to <body> (see doc comment). */}
      {barHost ? createPortal(bar, barHost) : null}

      <header className="relative -mx-4 -mt-4 md:-mx-6 md:-mt-6">
        <div ref={photoRef} className="relative overflow-hidden">
          {/* The photo pins (counter-translated) while its container scrolls
              up and crops it away — the fade rides that collapse. The
              morphing name is a sibling so it travels independently. */}
          <div ref={photoFadeRef} className="will-change-transform">
            <Artwork
              src={artist.image}
              seed={artist.id}
              label={artist.name}
              alt={artist.name}
              className="aspect-square w-full object-cover md:aspect-[21/9]"
              loading="eager"
            />
          </div>
          <div ref={scrimFadeRef} className="absolute inset-0" aria-hidden>
            {/* Light at rest so the photo reads clear — only a whisper of
                dimming plus a modest bottom fade behind the name. The fade
                itself belongs to the collapse (scrimFadeRef opacity), never
                to the resting photo. */}
            <div className="absolute inset-0 bg-gradient-to-b from-black/20 via-transparent to-black/25" />
            <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-bg via-bg/35 to-transparent" />
          </div>

          {/* Name block rides the photo gradient, then travels into the bar */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 px-4 pb-4 md:px-6 md:pb-6">
            <h1 className="text-4xl font-extrabold leading-none tracking-tight text-ink drop-shadow-lg md:text-7xl">
              <span ref={nameTextRef} className="inline-block will-change-transform">
                {artist.name}
              </span>
            </h1>
            {artist.verified && (
              <p ref={verifiedRef} className="mt-2 flex items-center gap-1.5 text-xs font-bold text-cyan drop-shadow">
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
