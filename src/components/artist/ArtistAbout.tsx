"use client";

import { useState } from "react";
import { ExternalLink } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { formatCount } from "@/lib/client/fetcher";
import type { Artist } from "@/types";

export interface ArtistProfile {
  banner?: string;
  website?: string;
  country?: string;
  artistType?: string;
  formedYear?: number;
  genres?: string[];
  fans?: number;
  deezerAlbums?: number;
}

/**
 * About the artist: big photograph with a dark overlay, expandable biography
 * (short first, Show more reveals the rest) and only the statistics the
 * data sources genuinely report — never invented numbers.
 */
export default function ArtistAbout({ artist, profile, bio }: { artist: Artist; profile?: ArtistProfile; bio?: string }) {
  const [expanded, setExpanded] = useState(false);

  const stats: string[] = [];
  if (profile?.fans !== undefined) stats.push(`${formatCount(profile.fans)} followers`);
  if (profile?.country) stats.push(profile.country);
  if (profile?.artistType) stats.push(profile.artistType);
  if (profile?.formedYear) stats.push(`Active since ${profile.formedYear}`);
  if (profile?.deezerAlbums) stats.push(`${profile.deezerAlbums} releases on Deezer`);
  if (profile?.genres?.length) stats.push(profile.genres.join(", "));
  if (artist.genre && !profile?.genres?.length) stats.push(artist.genre);

  const hasContent = Boolean(bio || stats.length || profile?.website);

  return (
    <section className="overflow-hidden rounded-card">
      <div className="relative">
        <Artwork
          src={profile?.banner || artist.image}
          seed={artist.id}
          label={artist.name}
          alt=""
          className="h-44 w-full object-cover md:h-56"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/45 to-black/25" />
        <p className="absolute left-4 top-3 text-[11px] font-bold uppercase tracking-[0.14em] text-white/75">About</p>
        <div className="absolute inset-x-0 bottom-0 p-4">
          {stats.length > 0 && <p className="text-xs font-semibold text-white/85">{stats.join(" · ")}</p>}
        </div>
      </div>
      {hasContent && (
        <div className="bg-card/60 p-4">
          {bio && (
            <>
              <p className={`whitespace-pre-line text-sm leading-relaxed text-muted ${expanded ? "" : "line-clamp-4"}`}>{bio}</p>
              {bio.length > 260 && (
                <button type="button" onClick={() => setExpanded((v) => !v)} className="mt-1.5 text-xs font-bold text-cyan hover:underline">
                  {expanded ? "Show less" : "Show more"}
                </button>
              )}
            </>
          )}
          {profile?.website && (
            <a
              href={profile.website}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-3 inline-flex items-center gap-1.5 text-xs font-bold text-cyan hover:underline"
            >
              {profile.website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              <ExternalLink className="size-3.5" />
            </a>
          )}
        </div>
      )}
    </section>
  );
}
