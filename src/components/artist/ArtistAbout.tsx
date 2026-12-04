"use client";

import { useState } from "react";
import { BadgeCheck, Heart, MapPin } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { formatCount } from "@/lib/client/fetcher";
import { useSession } from "@/lib/store/session";
import { useUi } from "@/lib/store/ui";
import type { Artist } from "@/types";

export interface ArtistProfile {
  source?: string;
  monthlyListeners?: number;
  followers?: number;
  worldRank?: number;
  topCities?: { city: string; country: string; listeners: number }[];
  externalLinks?: { name: string; url: string }[];
  header?: string;
  country?: string;
  artistType?: string;
  formedYear?: number;
  genres?: string[];
}

/**
 * About the artist, Spotify-style: rounded card, inset photo, name +
 * verified badge + Follow, monthly listeners, expandable biography and the
 * social links the profile reports. Only real numbers, never invented.
 */
export default function ArtistAbout({ artist, profile }: { artist: Artist; profile?: ArtistProfile }) {
  const session = useSession();
  const following = session.isFollowingArtist(artist.id);
  const [expanded, setExpanded] = useState(false);
  const bio = artist.bio;

  const listeners =
    profile?.monthlyListeners !== undefined
      ? `${formatCount(profile.monthlyListeners)} monthly listeners`
      : profile?.followers !== undefined
        ? `${formatCount(profile.followers)} followers`
        : undefined;

  const cities = (profile?.topCities ?? []).slice(0, 3).map((c) => c.city);
  const links = (profile?.externalLinks ?? []).filter((l) => l?.url).slice(0, 5);

  return (
    <section className="overflow-hidden rounded-card bg-card/70">
      <div className="p-3 pb-0">
        <Artwork
          src={profile?.header || artist.image}
          seed={artist.id}
          label={artist.name}
          alt=""
          className="h-44 w-full rounded-xl object-cover md:h-56"
        />
      </div>
      <div className="p-4">
        <div className="flex items-center gap-2">
          <h3 className="flex min-w-0 items-center gap-1.5 text-lg font-extrabold text-ink">
            <span className="truncate">{artist.name}</span>
            {artist.verified && <BadgeCheck className="size-4 shrink-0 text-cyan" />}
          </h3>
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
              className={`ml-auto flex shrink-0 items-center gap-1.5 rounded-pill border px-3.5 py-1.5 text-xs font-bold transition ${
                following ? "border-electric bg-electric/12 text-cyan" : "border-hairline text-ink hover:bg-white/6"
              }`}
            >
              <Heart className={`size-3.5 ${following ? "fill-current" : ""}`} />
              {following ? "Following" : "Follow"}
            </button>
          )}
        </div>

        {listeners && <p className="mt-1 text-xs font-semibold text-muted">{listeners}</p>}
        {cities.length > 0 && (
          <p className="mt-1 flex items-center gap-1 text-[11px] text-faint">
            <MapPin className="size-3" /> Top cities: {cities.join(", ")}
          </p>
        )}

        {bio && (
          <>
            <p className={`mt-3 whitespace-pre-line text-sm leading-relaxed text-muted ${expanded ? "" : "line-clamp-3"}`}>{bio}</p>
            {bio.length > 220 && (
              <button type="button" onClick={() => setExpanded((v) => !v)} className="mt-1 text-xs font-bold text-cyan hover:underline">
                {expanded ? "Show less" : "Show more"}
              </button>
            )}
          </>
        )}

        {links.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {links.map((l) => (
              <a
                key={l.url}
                href={l.url}
                target="_blank"
                rel="noreferrer noopener"
                className="rounded-pill bg-white/6 px-3 py-1.5 text-[11px] font-bold text-muted transition hover:bg-white/10 hover:text-ink"
              >
                {l.name.replace(/[_-]/g, " ")}
              </a>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
