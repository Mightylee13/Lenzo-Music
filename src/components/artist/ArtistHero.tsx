"use client";

import { ChevronLeft, Heart, Play, Shuffle, BadgeCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import Artwork from "@/components/ui/Artwork";
import { formatCount } from "@/lib/client/fetcher";
import { usePlayerStore } from "@/lib/store/player";
import { useSession } from "@/lib/store/session";
import { useUi } from "@/lib/store/ui";
import type { Artist } from "@/types";

interface ArtistHeroProps {
  artist: Artist;
  /** Real follower-style count (Deezer fans) when the bio endpoint reports one. */
  followers?: number;
  banner?: string;
  trackCount: number;
  onPlay: () => void;
  onShuffle: () => void;
}

/**
 * Full-bleed artist hero: real artist photograph, gradient blend into the
 * page background, verified badge, follower count, and the play / shuffle /
 * follow control row Spotify places under the photo.
 */
export default function ArtistHero({ artist, followers, banner, trackCount, onPlay, onShuffle }: ArtistHeroProps) {
  const router = useRouter();
  const session = useSession();
  const following = session.isFollowingArtist(artist.id);
  const shuffleOn = usePlayerStore((s) => s.shuffle);

  const listeners = followers !== undefined ? `${formatCount(followers)} followers` : undefined;

  return (
    <header className="relative -mx-4 -mt-4 md:-mx-6 md:-mt-6">
      <div className="relative">
        <Artwork
          src={banner || artist.image}
          seed={artist.id}
          label={artist.name}
          alt={artist.name}
          className="aspect-square w-full object-cover md:aspect-[21/9]"
          loading="eager"
        />
        {/* Blend into the page: darker at the bottom where the name sits,
            and a slight top scrim so the floating back button reads. */}
        <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-transparent to-black/45" />
        <div className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-bg via-bg/70 to-transparent" />
      </div>

      <button
        type="button"
        onClick={() => (history.length > 1 ? router.back() : router.push("/"))}
        aria-label="Go back"
        className="absolute left-4 top-4 grid size-9 place-items-center rounded-full bg-black/45 text-ink backdrop-blur transition hover:bg-black/65 md:left-6 md:top-6"
      >
        <ChevronLeft className="size-5" />
      </button>

      {/* Name block rides the gradient, Spotify-style */}
      <div className="absolute inset-x-0 bottom-0 px-4 pb-4 md:px-6 md:pb-6">
        <div className="flex items-center gap-1.5 text-xs font-bold text-cyan drop-shadow">
          {artist.verified && <BadgeCheck className="size-4" />}
          {artist.verified && <span>Verified artist</span>}
        </div>
        <h1 className="mt-1 text-4xl font-extrabold leading-none tracking-tight text-ink drop-shadow-lg md:text-7xl">
          {artist.name}
        </h1>
        {listeners && <p className="mt-2 text-xs font-semibold text-white/85 drop-shadow">{listeners}</p>}
      </div>

      {/* Controls under the photo */}
      <div className="flex items-center gap-2.5 px-4 pb-1 pt-4 md:px-6">
        {trackCount > 0 && (
          <button
            type="button"
            onClick={onPlay}
            className="flex items-center gap-2 rounded-pill bg-electric px-6 py-3 text-sm font-bold text-white shadow-lg shadow-black/30 transition hover:bg-cyan"
          >
            <Play className="size-4 fill-current" /> Play
          </button>
        )}
        {trackCount > 1 && (
          <button
            type="button"
            aria-label={shuffleOn ? "Shuffle on" : "Shuffle artist"}
            aria-pressed={shuffleOn}
            onClick={onShuffle}
            className={`grid size-11 place-items-center rounded-full border transition ${
              shuffleOn ? "border-cyan/60 bg-cyan/10 text-cyan" : "border-hairline text-ink hover:bg-white/6"
            }`}
          >
            <Shuffle className="size-4" />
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
            className={`flex items-center gap-2 rounded-pill border px-4 py-2.5 text-xs font-bold transition ${
              following ? "border-electric bg-electric/12 text-cyan" : "border-hairline text-muted hover:text-ink"
            }`}
          >
            <Heart className={`size-3.5 ${following ? "fill-current" : ""}`} />
            {following ? "Following" : "Follow"}
          </button>
        )}
      </div>
    </header>
  );
}
