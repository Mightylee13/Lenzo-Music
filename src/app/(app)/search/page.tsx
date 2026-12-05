"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { SearchIcon, Play, X, ChevronRight } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { EmptyState, ErrorState, TrackListSkeleton } from "@/components/ui/skeletons";
import { useApi, useDebounced } from "@/lib/client/hooks";
import { albumTypeLabel } from "@/lib/labels";
import { usePlayerStore, prefetchTracks } from "@/lib/store/player";
import { spotifyCardTrack } from "@/lib/client/spotifyCards";
import type { LenzoSuggestion } from "@/lib/api/lenzoApi";
import type { SearchResults, Track } from "@/types";

/* ============================================================
   SEARCH — debounced instant search with suggestions, recent
   history and artist/album cards, all sources merged into one list.
   ============================================================ */

const RECENT_KEY = "lenzo.search.recent";
const SCROLL_KEY = "lenzo.search.scroll";
// Remembers the query across navigations so coming back (from an album,
// artist or the dock's Search tab) restores the search instead of wiping it.
const LASTQ_KEY = "lenzo.search.last";
// Remembers the last RESULTS + scroll position so returning lands exactly
// where the user left the list (e.g. after opening an album from search).
const RESULTS_KEY = "lenzo.search.results";
const RESULTS_TTL_MS = 10 * 60_000;

interface CachedResults {
  q: string;
  data: { results: SearchResults };
  scroll: number;
  at: number;
}

/* One suggestion row: either a text completion or a real entity (artist /
   track / album…) straight from the lenzo suggest endpoint. */
type SuggestRow =
  | { kind: "query"; key: string; text: string }
  | { kind: "entity"; key: string; type: string; text: string; sub: string | null; id: string | null; image: string | null };

/** The playable Track behind a suggested track row (resolves itself). */
function suggestTrack(row: Extract<SuggestRow, { kind: "entity" }>): Track {
  // Suggest subs are "Song | Zinoleesky"-shaped — the player wants the
  // bare artist name.
  const artist = row.sub?.includes("|") ? (row.sub.split("|").pop() ?? "").trim() : row.sub;
  return spotifyCardTrack({ type: row.type, id: row.id ?? row.text, title: row.text, subtitle: artist, image: row.image });
}

/** Play a suggested track through the existing player (it resolves itself). */
function playSuggestTrack(row: Extract<SuggestRow, { kind: "entity" }>) {
  usePlayerStore.getState().playTrack(suggestTrack(row), [suggestTrack(row)]);
}

function readResultsCache(): CachedResults | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(RESULTS_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw) as CachedResults;
    return Date.now() - cached.at < RESULTS_TTL_MS ? cached : null;
  } catch {
    return null;
  }
}
// All sources (SoundCloud + Spotify + YouTube) are merged into one unified
// catalogue — the UI never splits results by provider.

export default function SearchPage() {
  return (
    <Suspense fallback={<TrackListSkeleton count={6} />}>
      <SearchInner />
    </Suspense>
  );
}

function SearchInner() {
  const router = useRouter();
  const params = useSearchParams();
  // Query model: the URL ?q= is the source of truth (shareable, survives
  // back-navigation). `typed` overrides it only while the user is actively
  // typing in this mount; `lastQuery` (sessionStorage) covers returning via
  // the dock/tab without a ?q= in the URL.
  const urlQuery = params.get("q") ?? "";
  const [typed, setTyped] = useState<string | null>(null);
  const [lastQuery, setLastQuery] = useState("");
  const [recent, setRecent] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  const [cached, setCached] = useState<CachedResults | null>(null);
  // The query the user committed with Enter. While typing (debounced differs
  // from it) the page is LIVE: suggestions + songs on the page itself. The
  // heavy full search only fires once the query is committed — typing never
  // waits on it.
  const [submittedFor, setSubmittedFor] = useState(urlQuery);
  const query = typed !== null ? typed : urlQuery || lastQuery;
  const debounced = useDebounced(query.trim(), 200);
  const isLive = debounced.length >= 2 && debounced !== submittedFor;
  const isCommitted = debounced.length >= 2 && debounced === submittedFor;

  useEffect(() => {
    try {
      setRecent(JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"));
      setLastQuery(sessionStorage.getItem(LASTQ_KEY) ?? "");
      setCached(readResultsCache());
    } catch {
      setRecent([]);
    }
  }, []);

  // Browser back/forward between ?q= entries re-syncs the box — but never
  // while the user is typing: the debounced replace would land mid-keystroke
  // and revert what they just typed.
  useEffect(() => {
    if (urlQuery && urlQuery !== query && !focused) setTyped(urlQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQuery]);

  useEffect(() => {
    const q = query.trim();
    if (q.length >= 2) {
      try {
        sessionStorage.setItem(LASTQ_KEY, q);
      } catch { /* private mode */ }
    }
  }, [query]);

  // Suggest drives the LIVE page (text completions + songs as you type) —
  // no focus gate: whatever is typed is what the page shows.
  const suggest = useApi<{ suggestions: LenzoSuggestion[] }>(
    isLive ? `/api/music/suggest?q=${encodeURIComponent(debounced)}` : null
  );

  // Debounced navigation keeps /search?q= shareable.
  useEffect(() => {
    if (debounced.length >= 2) {
      router.replace(`/search?q=${encodeURIComponent(debounced)}`, { scroll: false });
    }
  }, [debounced, router]);

  // The heavy catalogue search waits for Enter (isCommitted) — typing stays
  // fast on the light suggest endpoint alone.
  const results = useApi<{ results: SearchResults }>(
    isCommitted ? `/api/music/search?q=${encodeURIComponent(debounced)}&limit=50` : null
  );

  // Fresh results replace the cache; cache is used while refetching.
  useEffect(() => {
    const data = results.data;
    if (!data) return;
    try {
      sessionStorage.setItem(RESULTS_KEY, JSON.stringify({ q: debounced, data, at: Date.now() }));
    } catch { /* private mode */ }
  }, [results.data, debounced]);

  // Track how deep the user scrolled into the results (the app scrolls the
  // <main> container, not the window) — small separate key so scrolling
  // never re-serialises the whole result payload.
  useEffect(() => {
    const main = document.querySelector("main");
    if (!main) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          sessionStorage.setItem(SCROLL_KEY, JSON.stringify({ q: query.trim(), scroll: main.scrollTop }));
        } catch { /* private mode */ }
      }, 250);
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => main.removeEventListener("scroll", onScroll);
  }, [query]);

  // Returning to a cached view (back-nav, dock re-entry): snap back to the
  // scroll position the user left the list at — once, after content paints.
  const restoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (results.loading && !results.data && cached?.q === debounced && restoredFor.current !== debounced) {
      restoredFor.current = debounced;
      requestAnimationFrame(() => {
        let scroll = 0;
        try {
          const raw = sessionStorage.getItem(SCROLL_KEY);
          const entry = raw ? (JSON.parse(raw) as { q: string; scroll: number }) : null;
          if (entry?.q === cached.q) scroll = entry.scroll;
        } catch { /* private mode */ }
        document.querySelector("main")?.scrollTo({ top: scroll });
      });
    }
  }, [results.loading, results.data, cached, debounced]);

  // Show cached results instantly when refetching the same query.
  const view = results.data ?? (cached?.q === debounced ? cached.data : null);

  const commit = (q: string) => {
    setTyped(q);
    if (q.trim().length >= 2) {
      const next = [q, ...recent.filter((r) => r !== q)].slice(0, 8);
      setRecent(next);
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    }
  };

  const searching = Boolean(debounced.length >= 2 && results.loading);

  // Instant local suggestions — recent searches that match what's typed,
  // shown while the server suggestion call is in flight.
  const localSuggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const pool = new Set<string>();
    for (const r of recent) if (r !== q && r.toLowerCase().includes(q)) pool.add(r);
    return [...pool].slice(0, 5);
  }, [query, recent]);

  // The LIVE page, straight from the suggest endpoint: text completions on
  // top, then the matching songs right under the last text row, then any
  // artist/album/playlist rows. One row per idea — an entity with the same
  // text as a query row wins, so "Zinoleesky" never appears twice.
  const live = useMemo(() => {
    const text: Extract<SuggestRow, { kind: "query" }>[] = [];
    const tracks: Extract<SuggestRow, { kind: "entity" }>[] = [];
    const entities: Extract<SuggestRow, { kind: "entity" }>[] = [];
    const seenText = new Set<string>();
    const q = debounced.toLowerCase();
    const pushQuery = (t: string) => {
      const k = t.toLowerCase();
      if (!k || k === q || seenText.has(k)) return;
      seenText.add(k);
      text.push({ kind: "query", key: `q:${t}`, text: t });
    };
    // Local recent matches first (instant), then the server completions.
    for (const t of localSuggestions) pushQuery(t);
    for (const s of suggest.data?.suggestions ?? []) {
      if (!s.text) continue;
      if (s.type === "query") {
        pushQuery(s.text);
      } else if (s.type === "track") {
        const key = `track:${s.id ?? s.text}`;
        if (seenText.has(key)) continue;
        seenText.add(key);
        tracks.push({ kind: "entity", key, type: s.type, text: s.text, sub: s.sub ?? null, id: s.id ?? null, image: s.image ?? null });
      } else {
        const key = `${s.type}:${s.id ?? s.text}`;
        if (seenText.has(key)) continue;
        seenText.add(key);
        entities.push({ kind: "entity", key, type: s.type, text: s.text, sub: s.sub ?? null, id: s.id ?? null, image: s.image ?? null });
      }
    }
    return { text: text.slice(0, 6), tracks: tracks.slice(0, 6), entities: entities.slice(0, 4) };
  }, [localSuggestions, suggest.data]);

  return (
    <div className="flex flex-col gap-6 animate-fade-in">
      {/* Search bar */}
      <div className="sticky top-0 z-20 -mx-4 -mt-4 bg-gradient-to-b from-bg via-bg/95 to-transparent px-4 pb-3 pt-4 md:static md:mx-0 md:mt-0 md:bg-none md:px-0 md:pt-0">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFocused(false);
            commit(query);
            const q = query.trim();
            if (q.length >= 2) setSubmittedFor(q); // Enter → full results
          }}
          role="search"
        >
          <div className="flex items-center gap-2.5 rounded-pill border border-hairline bg-card px-4 py-3 focus-within:border-cyan/60">
            <SearchIcon className="size-5 shrink-0 text-muted" />
            <input
              value={query}
              onChange={(e) => setTyped(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setTimeout(() => setFocused(false), 150)}
              placeholder="Songs, artists, albums or moods…"
              className="min-w-0 flex-1 bg-transparent text-base font-medium text-ink outline-none placeholder:text-faint"
              aria-label="Search query"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setTyped("");
                  setLastQuery("");
                  setCached(null);
                  try {
                    sessionStorage.removeItem(LASTQ_KEY);
                    sessionStorage.removeItem(RESULTS_KEY);
                    sessionStorage.removeItem(SCROLL_KEY);
                  } catch { /* private mode */ }
                  router.replace("/search", { scroll: false });
                }}
                className="grid size-6 place-items-center rounded-full bg-white/8 text-muted hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Empty states — only while the field is idle. */}
      {debounced.length < 2 && (
        <SearchLanding
          recent={recent}
          onPick={commit}
          onClear={() => { setRecent([]); localStorage.removeItem(RECENT_KEY); }}
        />
      )}

      {/* LIVE view: text completions, then the songs right under them, then
          artist/album rows — everything on the page, no dropdown. The heavy
          full search only runs once the query is committed with Enter. */}
      {isLive && (
        <div className="flex flex-col animate-fade-in">
          {live.text.length > 0 && (
            <div className="flex flex-col">
              {live.text.map((row) => (
                <SuggestRowItem key={row.key} row={row} query={query} onCommit={commit} />
              ))}
            </div>
          )}

          {live.tracks.length > 0 ? (
            <section className="mt-4">
              <h2 className="mb-1 px-1 text-lg font-bold text-ink">Songs</h2>
              <LiveTrackRows rows={live.tracks} />
            </section>
          ) : (
            suggest.loading && (
              <div className="mt-4 flex flex-col gap-3">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-3 px-2">
                    <div className="size-12 shrink-0 animate-pulse rounded-lg bg-white/8" />
                    <div className="flex flex-1 flex-col gap-2">
                      <div className="h-3 w-2/5 animate-pulse rounded bg-white/8" />
                      <div className="h-3 w-1/4 animate-pulse rounded bg-white/8" />
                    </div>
                  </div>
                ))}
              </div>
            )
          )}

          {live.entities.length > 0 && (
            <section className="mt-4">
              <h2 className="mb-1 px-1 text-lg font-bold text-ink">
                {live.entities[0].type === "artist" ? "Artists" : live.entities[0].type === "album" ? "Albums" : "More"}
              </h2>
              <div className="flex flex-col">
                {live.entities.map((row) => (
                  <SuggestRowItem key={row.key} row={row} query={query} onCommit={commit} />
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* Committed view — cached ones render instantly while a fresh fetch runs. */}
      {searching && !view && (
        <div className="flex flex-col gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-card bg-card p-3">
              <div className="size-14 shrink-0 animate-pulse rounded-lg bg-white/8" />
              <div className="flex flex-1 flex-col gap-2">
                <div className="h-3 w-2/5 animate-pulse rounded bg-white/8" />
                <div className="h-3 w-1/4 animate-pulse rounded bg-white/8" />
              </div>
            </div>
          ))}
        </div>
      )}
      {isCommitted && (view || results.error) && (
        <>
          {results.error && <ErrorState message={`${results.error} — try another source.`} onRetry={results.reload} />}

          {view?.results && <SearchResultsView results={view.results} query={debounced} tracks={view.results.tracks} />}
        </>
      )}
    </div>
  );
}

/* ---------- pieces ---------- */

/** Songs section of the LIVE typing view — straight from the suggest
    endpoint, playable through the existing player with next/prev context. */
function LiveTrackRows({ rows }: { rows: Extract<SuggestRow, { kind: "entity" }>[] }) {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const current = usePlayerStore((s) => s.current);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const queue = useMemo(() => rows.map(suggestTrack), [rows]);

  return (
    <div className="flex flex-col">
      {rows.map((row, i) => {
        const track = queue[i];
        const isCurrent = current?.id === track.id;
        return (
          <button
            key={row.key}
            type="button"
            onClick={() => (isCurrent ? usePlayerStore.getState().toggle() : playTrack(track, queue))}
            onPointerEnter={() => prefetchTracks([track], 1)}
            onTouchStart={() => prefetchTracks([track], 1)}
            className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
          >
            <Artwork src={row.image} seed={row.key} label={row.text} alt="" className="size-12 shrink-0 rounded-lg object-cover" loading="lazy" />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className={`min-w-0 truncate text-sm font-bold ${isCurrent ? "text-cyan" : "text-ink"}`}>{row.text}</span>
              </span>
              {row.sub && <span className="block truncate text-xs text-muted">{row.sub.replace(/^Song\s*\|\s*/i, "")}</span>}
            </span>
            <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/8 text-ink">
              {isCurrent && isPlaying ? <EqualizerIcon /> : <Play className="size-4 fill-current" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** One suggestion row: text completion, or a real entity (artist/track/album). */
function SuggestRowItem({ row, query, onCommit }: { row: SuggestRow; query: string; onCommit: (q: string) => void }) {
  const router = useRouter();
  const playTrack = usePlayerStore((s) => s.playTrack);

  if (row.kind === "query") {
    // Spotify highlights just the part of the suggestion you typed.
    const i = query ? row.text.toLowerCase().indexOf(query.toLowerCase()) : -1;
    return (
      <button type="button" onClick={() => onCommit(row.text)} className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm hover:bg-white/6">
        <SearchIcon className="size-4 shrink-0 text-muted" />
        <span className="truncate text-ink">
          {i === 0 ? (
            <>
              <span className="font-bold underline decoration-ink/40 underline-offset-2">{row.text.slice(0, query.length)}</span>
              {row.text.slice(query.length)}
            </>
          ) : (
            <span className="font-semibold">{row.text}</span>
          )}
        </span>
      </button>
    );
  }

  const open = () => {
    if (row.type === "artist" && row.id) {
      router.push(`/artists/${row.id}`);
      return;
    }
    if (row.type === "track" && row.id) {
      playSuggestTrack(row);
      return;
    }
    onCommit(row.text);
  };

  const round = row.type === "artist";
  return (
    <button type="button" onClick={open} className="flex items-center gap-3 rounded-xl px-3 py-2 text-left text-sm hover:bg-white/6">
      {row.image ? (
        <img src={row.image} alt="" className={`size-11 shrink-0 object-cover ${round ? "rounded-full" : "rounded-lg"}`} loading="lazy" />
      ) : (
        <span className={`grid size-11 shrink-0 place-items-center bg-white/8 ${round ? "rounded-full" : "rounded-lg"}`}>
          <SearchIcon className="size-4 text-muted" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-bold text-ink">{row.text}</span>
        {row.sub && <span className="block truncate text-xs text-muted">{row.sub}</span>}
      </span>
    </button>
  );
}

function SearchLanding({ recent, onPick, onClear }: { recent: string[]; onPick: (q: string) => void; onClear: () => void }) {
  return (
    <div className="flex flex-col gap-8">
      {recent.length > 0 && (
        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-bold text-ink">Recent searches</h2>
            <button type="button" onClick={onClear} className="text-xs font-semibold text-muted hover:text-ink">Clear all</button>
          </div>
          <div className="flex flex-wrap gap-2">
            {recent.map((q) => (
              <button key={q} type="button" onClick={() => onPick(q)} className="flex items-center gap-2 rounded-pill bg-card px-3.5 py-2 text-xs font-semibold text-ink hover:bg-elevated">
                <X className="size-3 text-faint" aria-hidden />
                {q}
              </button>
            ))}
          </div>
        </section>
      )}
      <section>
        <h2 className="mb-3 text-lg font-bold text-ink">Browse all</h2>
        <GenreGrid />
      </section>
    </div>
  );
}

export function GenreGrid({ genres }: { genres?: { id: string; name: string; gradient: string }[] }) {
  const data = useApi<{ genres: { id: string; name: string; gradient: string }[] }>("/api/genres");
  const items = genres ?? data.data?.genres ?? [];
  if (data.loading && !genres) {
    return (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {Array.from({ length: 8 }).map((_, i) => <div key={i} className="skeleton h-20 rounded-card" />)}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {items.map((g) => (
        <Link
          key={g.id}
          href={`/explore/${g.id}`}
          className="flex h-20 items-end rounded-card p-3 shadow-md shadow-black/30 transition-transform hover:-translate-y-0.5"
          style={{ background: g.gradient }}
        >
          <span className="text-sm font-extrabold text-white drop-shadow">{g.name}</span>
        </Link>
      ))}
    </div>
  );
}

function SearchResultsView({ results, query, tracks }: { results: SearchResults; query: string; tracks: Track[] }) {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggle = usePlayerStore((s) => s.toggle);
  const current = usePlayerStore((s) => s.current);

  if (results.total === 0) {
    return <EmptyState icon={<SearchIcon className="size-5" />} title={`No results for "${query}"`} description="Check the spelling or try different wording." />;
  }

  type Row = {
    kind: "song" | "artist" | "album" | "playlist";
    id: string;
    title: string;
    subtitle: string;
    artwork: string;
    round?: boolean;
    href?: string;
    track?: Track;
    score: number;
    order: number;
  };

  const rows: Row[] = [];
  const q = query.trim();

  // Spotify-style subtitles: what a thing IS first (Song/Album/EP/Single/
  // Artist/Playlist), "New · " in front when it dropped recently — within
  // ~2.5 months. Year-only dates (the engine's granularity) count only
  // during the year's first window, never all year.
  const isNew = (iso?: string) => {
    if (!iso) return false;
    const then = /^\d{4}$/.test(iso) ? Date.parse(`${iso}-01-01T00:00:00Z`) : Date.parse(iso);
    return Number.isFinite(then) && Date.now() - then <= 75 * 864e5;
  };

  // Same scoring idea as the server: exact match > includes > loose.
  // Split-match: "water tyla" must rank the real "Water" by Tyla above
  // covers whose long titles happen to contain both words.
  const rel = (text: string) => {
    const t = text.toLowerCase();
    const n = q.toLowerCase();
    if (!text) return 0;
    const nt = t.replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
    const nn = n.replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
    if (!nt || !nn) return 0;
    // Title equal to a multi-token query is usually a spam re-upload —
    // the real song outranks it via split-match.
    if (nt === nn) return nn.split("-").length > 1 ? 120 : 130;
    // Long uploader titles that merely start with the query get demoted
    // below the split-match score so the real song wins.
    const extra = nt.split("-").filter(Boolean).length - nn.split("-").filter(Boolean).length;
    if (nt.startsWith(nn) || nt.endsWith(nn)) return extra <= 2 ? 110 : 95;
    if (nt.includes(nn)) return 90;
    const tokens = nn.split("-").filter(Boolean);
    if (tokens.length > 1 && tokens.every((tk) => nt.includes(tk))) return 70;
    return 10;
  };
  const qTokens = q.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const splitScore = (title: string, artist: string) => {
    if (!qTokens.length) return 0;
    const ts = norm(title);
    const as = norm(artist);
    const missAllowed = qTokens.length > 3 ? 1 : 0;
    const covered = qTokens.filter((tk) => ts.includes(tk) || as.includes(tk)).length;
    if (qTokens.length - covered > missAllowed) return 0;
    // Title exactly one token + artist carrying the rest = the real song;
    // a title equal to the whole query is usually a spam re-upload.
    if (qTokens.some((tk) => ts === tk)) return 125;
    if (ts === norm(q)) return 120;
    return 100;
  };
  const rowScore = (title: string, artist: string, album?: string) =>
    Math.max(rel(title), rel(artist) - 5, rel(album ?? "") - 5, splitScore(title, artist));

  let order = 0;
  for (const t of tracks.slice(0, 25)) {
    rows.push({
      kind: "song",
      id: t.id,
      title: t.title,
      subtitle: `${isNew(t.releaseDate) ? "New · " : ""}Song · ${t.artist}`,
      artwork: t.artwork,
      track: t,
      score: rowScore(t.title, t.artist, t.album),
      order: order++,
    });
  }
  for (const al of results.albums.slice(0, 10)) {
    rows.push({
      kind: "album",
      id: `al-${al.id}`,
      title: al.title,
      subtitle: `${isNew(al.releaseDate) ? "New · " : ""}${albumTypeLabel(al.type)} · ${al.artist}`,
      artwork: al.artwork,
      // Sets we could not open in-app (SoundCloud releases) carry their own
      // URL — link out rather than dead-ending on an album route.
      href: al.url ?? `/albums/${al.id}`,
      score: rowScore(al.title, al.artist),
      order: order++,
    });
  }
  for (const a of results.artists.slice(0, 10)) {
    rows.push({
      kind: "artist",
      id: `ar-${a.id}`,
      title: a.name,
      subtitle: "Artist",
      artwork: a.image,
      round: true,
      href: `/artists/${a.id}`,
      // Times 2 so the matching artist lands at the top of the list.
      score: rel(a.name) * 2,
      order: order++,
    });
  }
  for (const pl of results.playlists.slice(0, 8)) {
    rows.push({
      kind: "playlist",
      id: `pl-${pl.id}`,
      title: pl.name,
      subtitle: `Playlist · ${pl.owner}`,
      artwork: pl.artwork,
      href: `/playlists/${pl.id}`,
      score: rowScore(pl.name, pl.owner),
      order: order++,
    });
  }

  // One natural mixed list: strongest matches first, grouped segments gone.
  rows.sort((a, b) => b.score - a.score || a.order - b.order);
  // When there are strong matches, drop the fully unrelated tail.
  const best = rows[0]?.score ?? 0;
  const visible = best >= 90 ? rows.filter((r) => r.score > 10) : rows;

  // Spotify-style arrangement: one hero "Top result", a Songs list, then
  // swipeable Albums / Artists / Playlists shelves — not one flat soup.
  const currentIsPlaying = usePlayerStore((s) => s.isPlaying);
  const top = visible.find((r) => r.score >= 90) ?? null;
  const songRows = visible.filter((r) => r.kind === "song" && r.id !== top?.id);
  const albumRows = visible.filter((r) => r.kind === "album");
  const artistRows = visible.filter((r) => r.kind === "artist");
  const playlistRows = visible.filter((r) => r.kind === "playlist");

  return (
    <div className="flex flex-col gap-7">
      {top && <TopResultCard row={top} isPlaying={currentIsPlaying} />}

      {songRows.length > 0 && (
        <section>
          <h2 className="mb-1 px-1 text-lg font-bold text-ink">Songs</h2>
          <div className="flex flex-col">
            {songRows.slice(0, 8).map((row) => {
              const isCurrent = current?.id === row.track?.id;
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => (isCurrent ? toggle() : playTrack(row.track!, tracks))}
                  onPointerEnter={row.track ? () => prefetchTracks([row.track!], 1) : undefined}
                  onTouchStart={row.track ? () => prefetchTracks([row.track!], 1) : undefined}
                  className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
                >
                  <Artwork src={row.artwork} seed={row.id} label={row.title} alt="" className="size-12 shrink-0 rounded-lg object-cover" loading="lazy" />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className={`min-w-0 truncate text-sm font-bold ${isCurrent ? "text-cyan" : "text-ink"}`}>{row.title}</span>
                      {row.track?.explicit && <span className="shrink-0 rounded bg-white/10 px-1 text-[10px] font-bold text-muted">E</span>}
                    </span>
                    <span className="block truncate text-xs text-muted">{row.subtitle}</span>
                  </span>
                  <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/8 text-ink">
                    {isCurrent && currentIsPlaying ? <EqualizerIcon /> : <Play className="size-4 fill-current" />}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {albumRows.length > 0 && (
        <section>
          <h2 className="mb-1 px-1 text-lg font-bold text-ink">Albums & EPs</h2>
          <div className="flex flex-col">
            {albumRows.slice(0, 6).map((row) => (
              <Link
                key={row.id}
                href={row.href && /^https?:\/\//.test(row.href) ? `/albums/${row.id.replace(/^al-/, "")}` : row.href ?? `/albums/${row.id.replace(/^al-/, "")}`}
                className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
              >
                <Artwork src={row.artwork} seed={row.id} label={row.title} alt="" className="size-11 shrink-0 rounded-lg object-cover" loading="lazy" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-bold text-ink">{row.title}</span>
                  <span className="block truncate text-xs text-muted">{row.subtitle}</span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-faint" />
              </Link>
            ))}
          </div>
        </section>
      )}
      {artistRows.length > 0 && (
        <section>
          <h2 className="mb-1 px-1 text-lg font-bold text-ink">Artists</h2>
          <div className="flex flex-col">
            {artistRows.slice(0, 6).map((row) => (
              <Link
                key={row.id}
                href={row.href ?? `/artists/${row.id.replace(/^ar-/, "")}`}
                className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
              >
                <Artwork src={row.artwork} seed={row.id} label={row.title} alt="" className="size-11 shrink-0 rounded-full object-cover" loading="lazy" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-bold text-ink">{row.title}</span>
                  <span className="block truncate text-xs text-muted">{row.subtitle}</span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-faint" />
              </Link>
            ))}
          </div>
        </section>
      )}
      {playlistRows.length > 0 && (
        <section>
          <h2 className="mb-1 px-1 text-lg font-bold text-ink">Playlists</h2>
          <div className="flex flex-col">
            {playlistRows.slice(0, 6).map((row) => (
              <Link
                key={row.id}
                href={row.href ?? "/playlists"}
                className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
              >
                <Artwork src={row.artwork} seed={row.id} label={row.title} alt="" className="size-11 shrink-0 rounded-lg object-cover" loading="lazy" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-bold text-ink">{row.title}</span>
                  <span className="block truncate text-xs text-muted">{row.subtitle}</span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-faint" />
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** The single highest-scoring result, presented Spotify-style. */
function TopResultCard({ row, isPlaying }: { row: { kind: string; id: string; title: string; subtitle: string; artwork: string; round?: boolean; track?: Track }; isPlaying: boolean }) {
  const playTrack = usePlayerStore((s) => s.playTrack);
  const toggle = usePlayerStore((s) => s.toggle);
  const isCurrentSong = row.kind === "song" && !!row.track;

  const body = (
    <>
      <Artwork
        src={row.artwork}
        seed={row.id}
        label={row.title}
        alt=""
        className={`size-12 shrink-0 object-cover shadow-lg shadow-black/40 ${row.round ? "rounded-full" : "rounded-lg"}`}
        loading="lazy"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[10px] font-bold uppercase tracking-[0.2em] text-muted">Top result</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-sm font-extrabold tracking-tight text-ink">{row.title}</span>
          {row.track?.explicit && <span className="shrink-0 rounded bg-white/10 px-1 text-[10px] font-bold text-muted">E</span>}
        </span>
        <span className="block truncate text-xs text-muted">{row.subtitle}</span>
      </span>
      {isCurrentSong && (
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-electric text-white shadow-lg">
          <Play className="size-4 fill-current" />
        </span>
      )}
    </>
  );

  if (isCurrentSong && row.track) {
    return (
      <button
        type="button"
        onClick={() => (usePlayerStore.getState().current?.id === row.track!.id ? toggle() : playTrack(row.track!, [row.track!]))}
        className="flex w-full items-center gap-3 rounded-card bg-card p-3 text-left transition-all hover:bg-elevated"
      >
        {body}
      </button>
    );
  }
  return (
    <Link href={row.kind === "artist" ? `/artists/${row.id.replace(/^ar-/, "")}` : `/albums/${row.id.replace(/^al-/, "")}`} className="flex w-full items-center gap-3 rounded-card bg-card p-3 transition-all hover:bg-elevated">
      {body}
    </Link>
  );
}

/** Tiny animated bar indicator for the currently playing song row. */
function EqualizerIcon() {
  return (
    <span className="flex h-3.5 items-end gap-[2px]" aria-hidden>
      {[0, 1, 2].map((i) => (
        <span key={i} className="w-[3px] animate-equalizer rounded-full bg-cyan" style={{ height: "100%", animationDelay: `${i * 0.18}s` }} />
      ))}
    </span>
  );
}
