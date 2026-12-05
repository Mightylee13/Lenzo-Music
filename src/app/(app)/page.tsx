"use client";

import Link from "next/link";
import { useMemo } from "react";
import { Clock3, Flame, Heart, Sparkles } from "lucide-react";
import MediaCard from "@/components/ui/MediaCard";
import Section from "@/components/ui/Section";
import { CardSkeleton, ErrorState } from "@/components/ui/skeletons";
import { useApi } from "@/lib/client/hooks";
import { greeting } from "@/lib/client/fetcher";
import { albumTypeLabel } from "@/lib/labels";
import { spotifyCardHref, spotifyCardTrack, type SpotifyCard } from "@/lib/client/spotifyCards";
import { useSession } from "@/lib/store/session";
import { usePlayerStore } from "@/lib/store/player";
import type { LenzoHomeSection } from "@/lib/api/lenzoApi";
import type { Album, Artist, Playlist, Track } from "@/types";

/* ============================================================
   HOME — greeting, hero, then every admin-enabled section.
   Sections load "small small": local shelves render instantly
   from the shell response and every remote shelf fetches on
   its own via /api/home/section, appearing as soon as it is
   ready — a slow shelf never blocks the rest of the page.
   ============================================================ */

interface SectionPayload {
  id: string;
  title: string;
  kind: string;
  tracks?: Track[];
  playlists?: Playlist[];
  albums?: Album[];
  artists?: Artist[];
}
interface SectionDescriptor {
  id: string;
  title: string;
  kind: string;
  payload: SectionPayload | null;
}
interface HomePayload {
  sections: SectionDescriptor[];
  featured: Playlist | null;
}
/** Lenzo /api/spotify/home via /api/music/spotify-home. */
interface LenzoHomeFeed {
  greeting?: string;
  note?: string;
  sections: LenzoHomeSection[];
}
/** Rows built from the artists the user picked (onboarding / Settings). */
interface PersonalizedRow {
  id: string;
  title: string;
  kind: "tracks" | "artists" | "albums";
  tracks?: Track[];
  artists?: Artist[];
  albums?: Album[];
}

export default function HomePage() {
  const user = useSession((s) => s.user);
  const followedArtists = useSession((s) => s.library.followedArtists);
  const recentlyPlayed = useSession((s) => s.library.recentlyPlayed);
  const shell = useApi<HomePayload>("/api/home");
  // Spotify's own home feed (trending songs, popular artists, releases…)
  // — the primary shelves, exactly in Spotify's order. The admin shelves
  // below stay as fallback content when it is unavailable.
  const feed = useApi<LenzoHomeFeed>("/api/music/spotify-home");
  // The picked artists drive real rows: Made for you, Recommended for
  // today, More of what you like and Fans also like — built server-side
  // from each artist's live catalogue.
  const pickedIds = user && followedArtists.length > 0 ? followedArtists.slice(0, 12).map((a) => a.id).join(",") : "";
  const personalized = useApi<{ rows: PersonalizedRow[] }>(
    pickedIds ? `/api/music/personalized?artists=${encodeURIComponent(pickedIds)}` : null
  );
  const hello = useMemo(greeting, []);
  // Spotify's feed arrives in its own order; "Trending songs" is pinned
  // right under the quick tiles so the page opens on music, and the rest
  // of the feed shelves follow the personalized rows.
  const feedSections = feed.data?.sections ?? [];
  const trendingSection = feedSections.find((s) => /trending/i.test(s.title)) ?? null;

  return (
    <div className="flex flex-col gap-8 animate-fade-in">
      {/* Greeting — instant, no data needed */}
      <header>
        <h1 className="text-2xl font-extrabold tracking-tight text-ink md:text-4xl">
          {feed.data?.greeting ?? hello}{user ? `, ${user.username}` : ""}.
        </h1>
      </header>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
        <QuickTile href="/liked" icon={<Heart className="size-5" />} title="Liked Songs" note="Your collection" />
        <QuickTile href="/recently-played" icon={<Clock3 className="size-5" />} title="Recently played" note="Pick up where you left off" />
        <QuickTile href="/discover" icon={<Flame className="size-5" />} title="Discover" note="Charts and viral tracks" />
        <QuickTile href="/radio" icon={<Sparkles className="size-5" />} title="Radio" note="Endless stations" />
      </div>

      {/* Spotify's trending songs — pinned so the page opens on music. */}
      {trendingSection && <SpotifyFeedSection section={trendingSection} />}
      {feed.loading && !feed.data && (
        <section>
          <div className="mb-3 h-4 w-40 animate-pulse rounded bg-white/8" />
          <div className="hide-scrollbar flex gap-3 overflow-x-auto md:gap-4">
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="w-[7.5rem] shrink-0 md:w-[10.5rem]">
                <CardSkeleton count={1} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Personalized rows from those picks — each loads on its own and
          only renders when it has real content. Now blended with global
          trending, so the shelves are not just the followed artists. */}
      {personalized.data?.rows.map((row) =>
        row.kind === "tracks" && row.tracks?.length ? (
          <Section key={row.id} title={row.title}>
            {row.tracks.map((track) => (
              <Tile key={track.id}>
                <MediaCard
                  artwork={track.artwork}
                  seed={track.id}
                  label={track.title}
                  title={track.title}
                  subtitle={track.artist}
                  onPlay={() => usePlayerStore.getState().playTrack(track, row.tracks ?? [])}
                />
              </Tile>
            ))}
          </Section>
        ) : row.kind === "albums" && row.albums?.length ? (
          <Section key={row.id} title={row.title}>
            {row.albums.map((al) => (
              <Tile key={al.id}>
                <MediaCard
                  artwork={al.artwork}
                  seed={al.id}
                  label={al.title}
                  title={al.title}
                  subtitle={`${al.artist}${al.year ? ` · ${al.year}` : ""}`}
                  badge={albumTypeLabel(al.type)}
                  href={`/albums/${al.id}`}
                />
              </Tile>
            ))}
          </Section>
        ) : row.kind === "artists" && row.artists?.length ? (
          <Section key={row.id} title={row.title}>
            {row.artists.map((ar) => (
              <Tile key={ar.id}>
                <MediaCard
                  artwork={ar.image}
                  seed={ar.id}
                  label={ar.name}
                  title={ar.name}
                  subtitle="Artist"
                  badge="Artist"
                  round
                  href={`/artists/${ar.id}`}
                />
              </Tile>
            ))}
          </Section>
        ) : null
      )}

      {/* The artists the user picked on signup / in Settings. */}
      {user && followedArtists.length > 0 && (
        <Section title="Your artists">
          {followedArtists.slice(0, 14).map((ar) => (
            <Tile key={ar.id}>
              <MediaCard
                artwork={ar.image}
                seed={ar.id}
                label={ar.name}
                title={ar.name}
                subtitle="Artist"
                badge="Artist"
                round
                href={`/artists/${ar.id}`}
              />
            </Tile>
          ))}
        </Section>
      )}

      {/* Recent rotation — what the user actually played. Real history
          from the library, never faked. */}
      {user && recentlyPlayed.length > 0 && (
        <Section title="Recent rotation">
          {recentlyPlayed.slice(0, 14).map((track) => (
            <Tile key={track.id}>
              <MediaCard
                artwork={track.artwork}
                seed={track.id}
                label={track.title}
                title={track.title}
                subtitle={track.artist}
                onPlay={() => usePlayerStore.getState().playTrack(track, recentlyPlayed.slice(0, 14))}
              />
            </Tile>
          ))}
        </Section>
      )}

      {/* The rest of Spotify's home feed — popular artists, releases,
          radio and charts, in Spotify's own order. */}
      {feedSections.filter((s) => s !== trendingSection).map((section, i) => (
        <SpotifyFeedSection key={`${section.title}-${i}`} section={section} />
      ))}

      {/* Hero featured playlist — fallback content only (the Spotify feed
          replaces it; showing both made the page clash) */}
      {!feed.data && shell.data?.featured && <FeaturedHero playlist={shell.data.featured} />}

      {/* Whole-feed failure — cached shelves may still show above */}
      {shell.error && !shell.data && (
        <ErrorState message={`Home failed to load — ${shell.error}`} onRetry={shell.reload} />
      )}

      {/* Admin sections — in admin order, each loading independently.
          Skipped entirely while the Spotify feed is showing. */}
      {!feed.data &&
        shell.data?.sections.map((descriptor) =>
          descriptor.payload ? (
            <HomeSection key={descriptor.id} payload={descriptor.payload} />
          ) : (
            <RemoteSection key={descriptor.id} id={descriptor.id} title={descriptor.title} />
          )
        )}
    </div>
  );
}

/* ---------- Spotify home feed ---------- */

/** A card's subtitle, with lenzo's "Spotify" attribution replaced by the
    card's own kind — the brand name is noise under a title. */
function cardSubtitle(card: LenzoHomeSection["items"][number], round: boolean): string {
  const raw = (card.subtitle ?? "").trim();
  if (raw && !/^spotify$/i.test(raw)) return raw;
  if (card.type === "artist" || round) return "Artist";
  if (card.type === "album") return "Album";
  if (card.type === "playlist") return "Playlist";
  return "";
}

/** One shelf of Spotify's home feed, rendered with the same tiles as the
    rest of home: songs play, artists and releases open their pages, and
    radio/chart/playlist cards run a real search on their name — nothing
    dead-ends. */
function SpotifyFeedSection({ section }: { section: LenzoHomeSection }) {
  return (
    <Section title={section.title}>
      {section.items.slice(0, 20).map((card) => {
        if (card.type === "track") {
          const track = spotifyCardTrack(card);
          return (
            <Tile key={`${card.type}-${card.id}`}>
              <MediaCard
                artwork={card.image ?? ""}
                seed={card.id}
                label={card.title}
                title={card.title}
                subtitle={card.subtitle ?? ""}
                badge={card.explicit ? "E" : undefined}
                onPlay={() => usePlayerStore.getState().playTrack(track, [track])}
              />
            </Tile>
          );
        }
        const href = spotifyCardHref(card as SpotifyCard) ?? `/search?q=${encodeURIComponent(card.title)}`;
        const round = card.type === "artist";
        return (
          <Tile key={`${card.type}-${card.id}`}>
            <MediaCard
              artwork={card.image ?? ""}
              seed={card.id}
              label={card.title}
              title={card.title}
              subtitle={cardSubtitle(card, round)}
              badge={round ? "Artist" : undefined}
              round={round}
              href={href}
            />
          </Tile>
        );
      })}
    </Section>
  );
}

/* ---------- per-section loading ---------- */

function RemoteSection({ id, title }: { id: string; title: string }) {
  const section = useApi<SectionPayload>(`/api/home/section?id=${encodeURIComponent(id)}`);
  if (section.data) {
    return <HomeSection payload={section.data} />;
  }
  if (section.loading) {
    return (
      <section>
        <h2 className="mb-3 text-sm font-bold text-ink">{title}</h2>
        <div className="hide-scrollbar flex snap-x snap-mandatory gap-3 overflow-x-auto md:gap-4">
          {[0, 1, 2, 3, 4, 5].map((n) => (
            <div key={n} className="w-[7.5rem] shrink-0 md:w-[10.5rem]">
              <CardSkeleton count={1} />
            </div>
          ))}
        </div>
      </section>
    );
  }
  // Failed or empty — silently skip this shelf; a reload of the page retries.
  return null;
}

function HomeSection({ payload }: { payload: SectionPayload }) {
  if (payload.kind === "tracks" && payload.tracks?.length) {
    return (
      <RenderSection title={payload.title} href={`/section/${payload.id}`}>
        {payload.tracks.map((track) => (
          <Tile key={track.id}>
            <MediaCard
              artwork={track.artwork}
              seed={track.id}
              label={track.title}
              title={track.title}
              subtitle={track.artist}
              onPlay={() => usePlayerStore.getState().playTrack(track, payload.tracks ?? [])}
            />
          </Tile>
        ))}
      </RenderSection>
    );
  }
  if ((payload.kind === "playlists" || payload.kind === "genres") && payload.playlists?.length) {
    return (
      <RenderSection title={payload.title} href="/playlists">
        {payload.playlists.map((pl) => (
          <Tile key={pl.id}>
            <MediaCard
              artwork={pl.artwork}
              seed={pl.id}
              label={pl.name}
              title={pl.name}
              subtitle={`Playlist · ${pl.owner}`}
              badge="Playlist"
              href={`/playlists/${pl.id}`}
            />
          </Tile>
        ))}
      </RenderSection>
    );
  }
  if (payload.kind === "albums" && payload.albums?.length) {
    return (
      <RenderSection title={payload.title} href={`/section/${payload.id}`}>
        {payload.albums.map((al) => (
          <Tile key={al.id}>
            <MediaCard
              artwork={al.artwork}
              seed={al.id}
              label={al.title}
              title={al.title}
              subtitle={`${al.artist}${al.year ? ` · ${al.year}` : ""}`}
              badge={albumTypeLabel(al.type)}
              href={`/albums/${al.id}`}
            />
          </Tile>
        ))}
      </RenderSection>
    );
  }
  if (payload.kind === "artists" && payload.artists?.length) {
    return (
      <RenderSection title={payload.title} href={`/section/${payload.id}`}>
        {payload.artists.map((ar) => (
          <Tile key={ar.id}>
            <MediaCard
              artwork={ar.image}
              seed={ar.id}
              label={ar.name}
              title={ar.name}
              subtitle="Artist"
              badge="Artist"
              round
              href={`/artists/${ar.id}`}
            />
          </Tile>
        ))}
      </RenderSection>
    );
  }
  if (payload.kind === "charts" && payload.tracks?.length) {
    return (
      <RenderSection title={payload.title} href={`/section/${payload.id}`}>
        {payload.tracks.slice(0, 14).map((track, i, arr) => (
          <Tile key={track.id}>
            <MediaCard
              artwork={track.artwork}
              seed={track.id}
              title={`#${i + 1} ${track.title}`}
              subtitle={track.artist}
              onPlay={() => usePlayerStore.getState().playTrack(track, arr.slice(i))}
            />
          </Tile>
        ))}
      </RenderSection>
    );
  }
  return null;
}

function RenderSection({ title, href, children }: { title: string; href?: string; children: React.ReactNode }) {
  return (
    <Section title={title} href={href}>
      {children}
    </Section>
  );
}

/** Fixed-width compact tile so shelves swipe left/right like Spotify. */
function Tile({ children }: { children: React.ReactNode }) {
  return <div className="w-[7.5rem] shrink-0 snap-start md:w-[10.5rem]">{children}</div>;
}

/* ---------- pieces ---------- */

function QuickTile({ href, icon, title, note }: { href: string; icon: React.ReactNode; title: string; note: string }) {
  return (
    <Link href={href} className="group flex min-h-[64px] items-center gap-3 rounded-card surface-gradient px-3.5 py-3 shadow-md shadow-black/25 transition-all hover:-translate-y-0.5 hover:shadow-lg md:min-h-[76px] md:px-4">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/8 text-cyan md:size-10">{icon}</span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-bold text-ink">{title}</span>
        <span className="hidden truncate text-[11px] text-muted sm:block">{note}</span>
      </span>
    </Link>
  );
}

function FeaturedHero({ playlist }: { playlist: Playlist }) {
  return (
    <div className="relative overflow-hidden rounded-2xl border border-white/8 surface-gradient shadow-xl shadow-black/40">
      <Link href={`/playlists/${playlist.id}`} className="group block">
        <div className="flex items-center gap-4 p-4 pr-16 md:gap-6 md:p-6 md:pr-24">
          <img
            src={playlist.artwork}
            alt=""
            loading="lazy"
            className="size-20 shrink-0 rounded-xl object-cover shadow-lg shadow-black/50 md:size-32"
          />
          <div className="min-w-0 flex-1">
            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-cyan">Featured playlist</p>
            <h2 className="mt-1 truncate text-xl font-extrabold tracking-tight text-ink md:text-3xl">{playlist.name}</h2>
            <p className="mt-1 line-clamp-2 text-xs text-muted md:text-sm">{playlist.description || `${playlist.tracks.length} hand-picked tracks`}</p>
            <span className="mt-3 block text-xs font-semibold text-muted">{playlist.tracks.length} songs</span>
          </div>
        </div>
      </Link>
      <button
        type="button"
        aria-label={`Play ${playlist.name}`}
        onClick={() => usePlayerStore.getState().playQueue(playlist.tracks, 0)}
        className="absolute right-4 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full bg-electric text-white shadow-lg transition hover:scale-105 hover:bg-cyan md:right-6"
      >
        <svg viewBox="0 0 24 24" className="ml-0.5 size-5 fill-current"><path d="M8 5v14l11-7z" /></svg>
      </button>
    </div>
  );
}
