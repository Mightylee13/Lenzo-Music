"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { SearchIcon, Play, X, ChevronRight, PlusCircle, CheckCircle2 } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import { EmptyState, ErrorState, TrackListSkeleton } from "@/components/ui/skeletons";
import { useApi, useDebounced } from "@/lib/client/hooks";
import { albumTypeLabel } from "@/lib/labels";
import { usePlayerStore, prefetchTracks } from "@/lib/store/player";
import { useSession } from "@/lib/store/session";
import { spotifyCardTrack } from "@/lib/client/spotifyCards";
import type { LenzoSuggestion } from "@/lib/api/lenzoApi";
import type { SearchResults, Track, Album, Artist } from "@/types";

/* ============================================================
   SEARCH — debounced instant search with suggestions, recent
   history and artist/album cards, all sources merged into one list.
   ============================================================ */

/* Recent searches remember the REAL things the user opened — songs,
   albums, artists, playlists with their artwork — capped at 25. */
const RECENT_ITEMS_KEY = "lenzo.search.recent.items";
const RECENT_ITEMS_MAX = 25;

type RecentKind = "track" | "album" | "artist" | "playlist";

interface RecentItem {
  type: RecentKind;
  id: string;
  title: string;
  /** Ready-made subtitle, e.g. "Song • Burna Boy" or "EP • Abefe". */
  sub: string | null;
  image: string | null;
  at: number;
}

function readRecentItems(): RecentItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_ITEMS_KEY) ?? "[]") as RecentItem[];
    return Array.isArray(raw) ? raw.filter((i) => i && i.id && i.title).slice(0, RECENT_ITEMS_MAX) : [];
  } catch {
    return [];
  }
}

function writeRecentItems(items: RecentItem[]) {
  try {
    localStorage.setItem(RECENT_ITEMS_KEY, JSON.stringify(items.slice(0, RECENT_ITEMS_MAX)));
  } catch { /* private mode */ }
}

/** Record an opened thing (deduped, newest first) and return the new list. */
function rememberRecentItem(item: Omit<RecentItem, "at">): RecentItem[] {
  const key = `${item.type}:${item.id}`;
  const next = [
    { ...item, at: Date.now() },
    ...readRecentItems().filter((i) => `${i.type}:${i.id}` !== key),
  ].slice(0, RECENT_ITEMS_MAX);
  writeRecentItems(next);
  return next;
}

/** Normalise any row subtitle to the recents style: "Song • Burna Boy". */
function subToBullets(s: string | null | undefined): string | null {
  if (!s) return null;
  return (
    s
      .replace(/^New\s*[·•]\s*/i, "")
      .replace(/\s*[|·]\s*/g, " • ")
      .trim() || null
  );
}

/** The playable Track behind a recent song entry (resolves itself). */
function recentTrackFromItem(item: RecentItem): Track {
  const artist = item.sub?.includes("•") ? (item.sub.split("•").pop() ?? "").trim() : item.sub;
  return spotifyCardTrack({ type: "track", id: item.id, title: item.title, subtitle: artist || null, image: item.image });
}

/** Remember the last page OPENED FROM search (30-minute shelf life) so the
    dock's Search tab can return to the album/artist the user was reading. */
function rememberSearchTabPath(path: string): void {
  if (!path.startsWith("/")) return;
  try {
    sessionStorage.setItem(SEARCH_TAB_KEY, JSON.stringify({ p: path, at: Date.now() }));
  } catch { /* private mode */ }
}

function readSearchTabPath(): string | null {
  try {
    const raw = sessionStorage.getItem(SEARCH_TAB_KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw) as { p?: string; at?: number };
    if (!entry?.p || typeof entry.at !== "number" || Date.now() - entry.at > 30 * 60_000) return null;
    return entry.p;
  } catch {
    return null;
  }
}
const SCROLL_KEY = "lenzo.search.scroll";
// Remembers the query across navigations so coming back (from an album,
// artist or the dock's Search tab) restores the search instead of wiping it.
const LASTQ_KEY = "lenzo.search.last";
// Remembers the last RESULTS + scroll position so returning lands exactly
// where the user left the list (e.g. after opening an album from search).
// v2: older cached payloads predate album release types (EP/Single) —
// restoring them made every EP show "Album" until a hard refresh.
const RESULTS_KEY = "lenzo.search.results.v2";
// Remembers the last page OPENED FROM search (an album/artist the user was
// reading) so the dock's Search tab returns there, not to a fresh search.
const SEARCH_TAB_KEY = "lenzo.search.tab";
// The dock writes this just before its Link navigates to /search; the mount
// below consumes it and PUSHES the saved page on top of the (cached) search
// results — so back from the restored album returns to those results. TTL
// keeps a stale flag (e.g. the dock tapped while already on /search, so no
// navigation followed) from hijacking a later bare /search visit.
const SEARCH_TAB_NAV_KEY = "lenzo.search.tab.nav";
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
  const [recentItems, setRecentItems] = useState<RecentItem[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  // Recents latch: once the user taps the field they stay on the recents
  // landing even when focus moves away — only the Cancel button closes it.
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [cached, setCached] = useState<CachedResults | null>(null);
  const query = typed !== null ? typed : urlQuery || lastQuery;
  const debounced = useDebounced(query.trim(), 200);
  const searching = debounced.length >= 2;

  useEffect(() => {
    setRecentItems(readRecentItems());
    try {
      setLastQuery(sessionStorage.getItem(LASTQ_KEY) ?? "");
      setCached(readResultsCache());
      // Dock-initiated return: paint the cached results first, then push
      // the album/artist the user was reading on top — back from it lands
      // back here, on the results, instead of on the page the dock was
      // tapped from. Consumed on read and time-boxed so a leftover flag
      // can never hijack a normal visit.
      const navRaw = sessionStorage.getItem(SEARCH_TAB_NAV_KEY);
      sessionStorage.removeItem(SEARCH_TAB_NAV_KEY);
      if (navRaw && !params.get("q")) {
        const nav = JSON.parse(navRaw) as { p?: string; at?: number };
        if (nav?.p && typeof nav.at === "number" && Date.now() - nav.at <= 10_000) {
          router.push(nav.p);
        }
      }
    } catch { /* private mode */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Recents record the thing actually opened — a played song, a visited
  // album or artist page — not the raw text typed into the box.
  const rememberItem = useCallback((item: Omit<RecentItem, "at">) => {
    setRecentItems(rememberRecentItem(item));
  }, []);
  const removeRecentItem = useCallback((item: RecentItem) => {
    setRecentItems((prev) => {
      const next = prev.filter((i) => !(i.type === item.type && i.id === item.id));
      writeRecentItems(next);
      return next;
    });
  }, []);
  const clearRecentItems = useCallback(() => {
    setRecentItems([]);
    try {
      localStorage.removeItem(RECENT_ITEMS_KEY);
    } catch { /* private mode */ }
  }, []);

  // Opening a recent entry replays it: songs play again, sets navigate.
  const openRecentItem = useCallback(
    (item: RecentItem) => {
      rememberItem(item);
      if (item.type === "track") {
        const track = recentTrackFromItem(item);
        usePlayerStore.getState().playTrack(track, [track]);
      } else if (item.type === "album") {
        rememberSearchTabPath(`/albums/${item.id}`);
        router.push(`/albums/${item.id}`);
      } else if (item.type === "artist") {
        rememberSearchTabPath(`/artists/${item.id}`);
        router.push(`/artists/${item.id}`);
      } else {
        rememberSearchTabPath(`/playlists/${item.id}`);
        router.push(`/playlists/${item.id}`);
      }
    },
    [rememberItem, router]
  );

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

  // The text completions lead: the light suggest endpoint answers first and
  // its rows render the moment they land, ahead of the songs below.
  const suggest = useApi<{ suggestions: LenzoSuggestion[] }>(
    searching ? `/api/music/suggest?q=${encodeURIComponent(debounced)}` : null
  );

  // Debounced navigation keeps /search?q= shareable.
  useEffect(() => {
    if (debounced.length >= 2) {
      router.replace(`/search?q=${encodeURIComponent(debounced)}`, { scroll: false });
    }
  }, [debounced, router]);

  // The full catalogue search also runs while typing (200 ms debounce): the
  // user gets the whole 50-song result set as they type, not only after
  // Enter. The light suggest endpoint still leads it — text rows paint first.
  const results = useApi<{ results: SearchResults }>(
    searching ? `/api/music/search?q=${encodeURIComponent(debounced)}&limit=50` : null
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
  };

  // Instant local suggestions — recent searches that match what's typed,
  // shown while the server suggestion call is in flight.
  const localSuggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const pool = new Set<string>();
    for (const r of recentItems) {
      const t = r.title.toLowerCase();
      if (t !== q && t.includes(q)) pool.add(r.title);
    }
    return [...pool].slice(0, 5);
  }, [query, recentItems]);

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

  // The pinned suggest songs must not repeat in the full results below.
  const pinnedTrackIds = useMemo(
    () => new Set(live.tracks.map((r) => `tr_sp_${r.id ?? r.text}`)),
    [live.tracks],
  );

  return (
    <div className="flex flex-col gap-6 animate-fade-in">
      {/* Search bar */}
      <div className="sticky top-0 z-20 -mx-4 -mt-4 bg-gradient-to-b from-bg via-bg/95 to-transparent px-4 pb-3 pt-4 md:static md:mx-0 md:mt-0 md:bg-none md:px-0 md:pt-0">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFocused(false);
            commit(query);
          }}
          role="search"
        >
          <div className="flex items-center gap-2.5 rounded-pill border border-hairline bg-card px-4 py-3 focus-within:border-cyan/60">
            <SearchIcon className="size-5 shrink-0 text-muted" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setTyped(e.target.value)}
              onFocus={() => {
                setFocused(true);
                setRecentsOpen(true);
              }}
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
                  // Keep the field focused so recent searches stay visible
                  // right after clearing, like Spotify's search.
                  requestAnimationFrame(() => inputRef.current?.focus());
                  try {
                    sessionStorage.removeItem(LASTQ_KEY);
                    sessionStorage.removeItem(RESULTS_KEY);
                    sessionStorage.removeItem(SCROLL_KEY);
                    sessionStorage.removeItem(SEARCH_TAB_KEY);
                  } catch { /* private mode */ }
                  router.replace("/search", { scroll: false });
                }}
                className="grid size-6 place-items-center rounded-full bg-white/8 text-muted hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            )}
            {(recentsOpen || query.trim()) && (
              <button
                type="button"
                aria-label="Cancel search"
                onClick={() => {
                  setRecentsOpen(false);
                  setTyped("");
                  setLastQuery("");
                  setCached(null);
                  setFocused(false);
                  inputRef.current?.blur();
                  try {
                    sessionStorage.removeItem(LASTQ_KEY);
                    sessionStorage.removeItem(RESULTS_KEY);
                    sessionStorage.removeItem(SCROLL_KEY);
                    sessionStorage.removeItem(SEARCH_TAB_KEY);
                  } catch { /* private mode */ }
                  router.replace("/search", { scroll: false });
                }}
                className="shrink-0 rounded-pill px-2 py-1 text-sm font-semibold text-muted hover:text-ink"
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Empty states — only while the field is idle. */}
      {debounced.length < 2 && (
        <SearchLanding
          items={recentItems}
          open={recentsOpen}
          onOpen={openRecentItem}
          onRemove={removeRecentItem}
          onClear={clearRecentItems}
        />
      )}

      {/* Typing view: text completions lead at the top, the light suggest
          songs sit right under them and STAY there, and the full catalogue
          results stream in below without ever replacing what is already
          on screen. */}
      {searching && (
        <div className="flex flex-col animate-fade-in">
          {live.text.length > 0 && (
            <div className="flex flex-col">
              {live.text.map((row) => (
                <SuggestRowItem key={row.key} row={row} query={query} onCommit={commit} onRecent={rememberItem} />
              ))}
            </div>
          )}

          {live.tracks.length > 0 && (
            <section className="mt-4">
              <h2 className="mb-1 px-1 text-lg font-bold text-ink">Songs</h2>
              <LiveTrackRows rows={live.tracks} onRecent={rememberItem} />
            </section>
          )}

          {live.entities.length > 0 && (
            <section className="mt-4">
              <h2 className="mb-1 px-1 text-lg font-bold text-ink">
                {live.entities[0].type === "artist" ? "Artists" : live.entities[0].type === "album" ? "Albums" : "More"}
              </h2>
              <div className="flex flex-col">
                {live.entities.map((row) => (
                  <SuggestRowItem key={row.key} row={row} query={query} onCommit={commit} onRecent={rememberItem} />
                ))}
              </div>
            </section>
          )}

          {view?.results ? (
            <section className="mt-5">
              <SearchResultsView
                results={view.results}
                query={debounced}
                tracks={view.results.tracks}
                onRecent={rememberItem}
                excludeTrackIds={pinnedTrackIds}
              />
            </section>
          ) : results.error ? (
            <div className="mt-4">
              <ErrorState message={`${results.error} — try another source.`} onRetry={results.reload} />
            </div>
          ) : live.tracks.length === 0 && live.entities.length === 0 && (results.loading || suggest.loading) ? (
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
          ) : null}
        </div>
      )}
    </div>
  );
}

/* ---------- pieces ---------- */

/** Green tick for artists lenzo confirms as verified. Results arrive a
    beat after the rows paint — the badge pops in without moving layout. */
const verifiedCache = new Map<string, boolean>();
function useArtistVerified(artistIdsKey: string): Record<string, boolean> {
  const [map, setMap] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const ids = artistIdsKey
      .split(",")
      .map((id) => id.replace(/^ar_sp_/, ""))
      .filter((id) => /^[A-Za-z0-9]{22}$/.test(id));
    const missing = [...new Set(ids)].filter((id) => !verifiedCache.has(id));
    if (!missing.length) {
      const known: Record<string, boolean> = {};
      for (const id of ids) if (verifiedCache.has(id)) known[id] = verifiedCache.get(id)!;
      setMap(known);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/music/artist-verified?ids=${encodeURIComponent(missing.join(","))}`);
        if (!res.ok) return;
        const data = (await res.json()) as { verified?: Record<string, boolean> };
        if (cancelled || !data.verified) return;
        for (const [id, v] of Object.entries(data.verified)) verifiedCache.set(id, Boolean(v));
        const known: Record<string, boolean> = {};
        for (const id of ids) if (verifiedCache.has(id)) known[id] = verifiedCache.get(id)!;
        setMap(known);
      } catch { /* badge simply never appears */ }
    })();
    return () => {
      cancelled = true;
    };
  }, [artistIdsKey]);
  return map;
}

function VerifiedTick() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0 text-[#4cb3ff]" fill="currentColor" aria-label="Verified artist">
      <path d="M12 2l2.4 2.1 3.1-.5 1 3 3 1-.5 3.1L23 12l-2 2.3.5 3.1-3 1-1 3-3.1-.5L12 22l-2.4-2.1-3.1.5-1-3-3-1 .5-3.1L1 12l2-2.3L2.5 6.6l3-1 1-3 3.1.5L12 2zm-1.2 13.6l5.3-5.3-1.4-1.4-3.9 3.9-1.9-1.9-1.4 1.4 3.3 3.3z" />
    </svg>
  );
}

/** Songs section of the LIVE typing view — straight from the suggest
    endpoint, playable through the existing player with next/prev context. */
function LiveTrackRows({ rows, onRecent }: { rows: Extract<SuggestRow, { kind: "entity" }>[]; onRecent: (item: Omit<RecentItem, "at">) => void }) {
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
            onClick={() => {
              if (isCurrent) {
                usePlayerStore.getState().toggle();
                return;
              }
              onRecent({ type: "track", id: row.id ?? row.text, title: row.text, sub: subToBullets(row.sub), image: row.image ?? null });
              playTrack(track, queue);
            }}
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
function SuggestRowItem({ row, query, onCommit, onRecent }: { row: SuggestRow; query: string; onCommit: (q: string) => void; onRecent?: (item: Omit<RecentItem, "at">) => void }) {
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
    const remembered = { type: row.type as RecentKind, id: row.id ?? row.text, title: row.text, sub: subToBullets(row.sub), image: row.image ?? null };
    if (row.type === "artist" && row.id) {
      onRecent?.(remembered);
      rememberSearchTabPath(`/artists/${row.id}`);
      router.push(`/artists/${row.id}`);
      return;
    }
    if (row.type === "track") {
      onRecent?.(remembered);
      playSuggestTrack(row);
      return;
    }
    // Real sets navigate — tapping an album/playlist row must open it,
    // never run another search for its title.
    if (row.type === "album" && row.id) {
      onRecent?.(remembered);
      rememberSearchTabPath(`/albums/${row.id}`);
      router.push(`/albums/${row.id}`);
      return;
    }
    if (row.type === "playlist" && row.id) {
      onRecent?.(remembered);
      rememberSearchTabPath(`/playlists/${row.id}`);
      router.push(`/playlists/${row.id}`);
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

function SearchLanding({
  items,
  open,
  onOpen,
  onRemove,
  onClear,
}: {
  items: RecentItem[];
  open: boolean;
  onOpen: (item: RecentItem) => void;
  onRemove: (item: RecentItem) => void;
  onClear: () => void;
}) {
  const session = useSession();
  const likedIds = useMemo(() => new Set(session.library.likedTracks.map((t) => t.id)), [session.library.likedTracks]);
  const savedAlbumIds = useMemo(() => new Set(session.library.savedAlbums.map((a) => a.id)), [session.library.savedAlbums]);
  const followedIds = useMemo(() => new Set(session.library.followedArtists.map((a) => a.id)), [session.library.followedArtists]);

  const toggleSave = (item: RecentItem) => {
    if (item.type === "track") {
      const existing = session.library.likedTracks.find((t) => t.id === item.id);
      void session.toggleLike(existing ?? recentTrackFromItem(item));
    } else if (item.type === "album") {
      const existing = session.library.savedAlbums.find((a) => a.id === item.id);
      void session.toggleSaveAlbum(existing ?? ({ id: item.id, title: item.title, artist: item.sub ?? "", artwork: item.image ?? "" } as Album));
    } else if (item.type === "artist") {
      const existing = session.library.followedArtists.find((a) => a.id === item.id);
      void session.toggleFollowArtist(existing ?? ({ id: item.id, name: item.title, image: item.image ?? "" } as Artist));
    }
  };

  return (
    <div className="flex flex-col gap-8">
      {open && items.length > 0 && (
        <section>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-lg font-bold text-ink">Recent searches</h2>
            <button type="button" onClick={onClear} className="text-xs font-semibold text-muted hover:text-ink">Clear all</button>
          </div>
          <div className="flex flex-col">
            {items.map((item) => {
              const saved =
                item.type === "track" ? likedIds.has(item.id)
                : item.type === "album" ? savedAlbumIds.has(item.id)
                : item.type === "artist" ? followedIds.has(item.id)
                : false;
              const round = item.type === "artist";
              const fallbackLabel = item.type === "artist" ? "Artist" : item.type === "playlist" ? "Playlist" : item.type === "album" ? "Album" : "Song";
              return (
                <div key={`${item.type}:${item.id}`} className="flex items-center gap-1 rounded-xl pr-1 hover:bg-white/4">
                  <button type="button" onClick={() => onOpen(item)} className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-1.5 text-left">
                    {item.image ? (
                      <img src={item.image} alt="" className={`size-12 shrink-0 object-cover ${round ? "rounded-full" : "rounded-lg"}`} loading="lazy" />
                    ) : (
                      <span className={`grid size-12 shrink-0 place-items-center bg-white/8 ${round ? "rounded-full" : "rounded-lg"}`}>
                        <SearchIcon className="size-4 text-muted" />
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-bold text-ink">{item.title}</span>
                      <span className="block truncate text-xs text-muted">{item.sub ?? fallbackLabel}</span>
                    </span>
                  </button>
                  {item.type !== "playlist" && (
                    <button
                      type="button"
                      aria-label={saved ? "Saved" : "Save"}
                      onClick={() => toggleSave(item)}
                      className={`grid size-10 shrink-0 place-items-center rounded-full ${saved ? "text-emerald-400" : "text-muted hover:text-ink"}`}
                    >
                      {saved ? <CheckCircle2 className="size-5 fill-current" /> : <PlusCircle className="size-5" strokeWidth={1.5} />}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Remove from recent searches"
                    onClick={() => onRemove(item)}
                    className="grid size-10 shrink-0 place-items-center rounded-full text-muted hover:text-ink"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {(!open || items.length === 0) && (
        <section>
          <h2 className="mb-3 text-lg font-bold text-ink">Browse all</h2>
          <GenreGrid />
        </section>
      )}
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

function SearchResultsView({ results, query, tracks, onRecent, excludeTrackIds }: { results: SearchResults; query: string; tracks: Track[]; onRecent: (item: Omit<RecentItem, "at">) => void; excludeTrackIds?: Set<string> }) {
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
    // Songs already pinned in the live suggest block above the results
    // would appear twice — skip them here, the pinned rows stay put.
    if (excludeTrackIds?.has(t.id)) continue;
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
      // A hair above an exact song match (130) so an artist query puts the
      // artist in the Top result card, Spotify-style.
      score: rel(a.name) + 5,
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

  // Verified artists get their tick once lenzo confirms them — top four
  // rows only, one shared request, cached for the session.
  const verifiedKey = results.artists.slice(0, 4).map((a) => a.id).join(",");
  const verified = useArtistVerified(verifiedKey);

  // One hero "Top result", then ONE mixed list — strongest matches first,
  // songs/albums/artists/playlists interleaved, no group headings. Score
  // alone still clusters equal-scoring rows by kind (all songs, then all
  // albums…), so rows are bucketed into score tiers and the kinds take
  // turns inside each tier, in score order — the way Spotify interleaves.
  const currentIsPlaying = usePlayerStore((s) => s.isPlaying);
  const top = visible.find((r) => r.score >= 90) ?? null;
  const rest = visible.filter((r) => r.id !== top?.id);
  const tierBuckets: Row[][] = [[], [], []];
  for (const r of rest) {
    if (r.score >= 110) tierBuckets[0].push(r);
    else if (r.score >= 90) tierBuckets[1].push(r);
    else tierBuckets[2].push(r);
  }
  const KIND_ORDER: Row["kind"][] = ["song", "album", "artist", "playlist"];
  const list: Row[] = [];
  for (const tier of tierBuckets) {
    const buckets = new Map<Row["kind"], Row[]>();
    for (const r of tier) {
      const b = buckets.get(r.kind) ?? [];
      b.push(r); // tier arrays arrive score-ordered, buckets keep that order
      buckets.set(r.kind, b);
    }
    let added = true;
    while (added) {
      added = false;
      for (const k of KIND_ORDER) {
        const b = buckets.get(k);
        if (b?.length) {
          list.push(b.shift()!);
          added = true;
        }
      }
    }
  }

  return (
    <div className="flex flex-col gap-7">
      {top && <TopResultCard row={top} isPlaying={currentIsPlaying} onRecent={onRecent} verified={top.kind === "artist" ? verified[top.id.replace(/^ar-/, "").replace(/^ar_sp_/, "")] : undefined} />}

      <div className="flex flex-col">
        {list.slice(0, 30).map((row) => {
          if (row.kind === "song" && row.track) {
            const isCurrent = current?.id === row.track.id;
            return (
              <button
                key={row.id}
                type="button"
                onClick={() => {
                  if (isCurrent) {
                    toggle();
                    return;
                  }
                  onRecent({ type: "track", id: row.track!.providerId ?? row.track!.id, title: row.title, sub: subToBullets(row.subtitle), image: row.artwork });
                  playTrack(row.track!, tracks);
                }}
                onPointerEnter={() => prefetchTracks([row.track!], 1)}
                onTouchStart={() => prefetchTracks([row.track!], 1)}
                className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
              >
                <Artwork src={row.artwork} seed={row.id} label={row.title} alt="" className="size-12 shrink-0 rounded-lg object-cover" loading="lazy" />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className={`min-w-0 truncate text-sm font-bold ${isCurrent ? "text-cyan" : "text-ink"}`}>{row.title}</span>
                    {row.track.explicit && <span className="shrink-0 rounded bg-white/10 px-1 text-[10px] font-bold text-muted">E</span>}
                  </span>
                  <span className="block truncate text-xs text-muted">{row.subtitle}</span>
                </span>
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/8 text-ink">
                  {isCurrent && currentIsPlaying ? <EqualizerIcon /> : <Play className="size-4 fill-current" />}
                </span>
              </button>
            );
          }
          const cleanId = row.id.replace(/^(al|ar|pl)-/, "");
          const base = row.kind === "artist" ? "artists" : row.kind === "playlist" ? "playlists" : "albums";
          const href = row.kind === "album" && row.href && /^https?:\/\//.test(row.href) ? `/albums/${cleanId}` : row.href ?? `/${base}/${cleanId}`;
          return (
            <Link
              key={row.id}
              href={href}
              onClick={() => {
                rememberSearchTabPath(href);
                onRecent({ type: row.kind as RecentKind, id: cleanId, title: row.title, sub: subToBullets(row.subtitle), image: row.artwork });
              }}
              className="flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-white/4"
            >
              <Artwork src={row.artwork} seed={row.id} label={row.title} alt="" className={`size-11 shrink-0 object-cover ${row.round ? "rounded-full" : "rounded-lg"}`} loading="lazy" />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm font-bold text-ink">{row.title}</span>
                  {row.kind === "artist" && verified[row.id.replace(/^ar-/, "").replace(/^ar_sp_/, "")] && <VerifiedTick />}
                </span>
                <span className="block truncate text-xs text-muted">{row.subtitle}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-faint" />
            </Link>
          );
        })}
      </div>
    </div>
  );
}

/** The single highest-scoring result, presented Spotify-style. */
function TopResultCard({ row, isPlaying, onRecent, verified }: { row: { kind: string; id: string; title: string; subtitle: string; artwork: string; round?: boolean; track?: Track }; isPlaying: boolean; onRecent: (item: Omit<RecentItem, "at">) => void; verified?: boolean }) {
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
          {verified && <VerifiedTick />}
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
        onClick={() => {
          if (usePlayerStore.getState().current?.id === row.track!.id) {
            toggle();
            return;
          }
          onRecent({ type: "track", id: row.track!.providerId ?? row.track!.id, title: row.title, sub: subToBullets(row.subtitle), image: row.artwork });
          playTrack(row.track!, [row.track!]);
        }}
        className="flex w-full items-center gap-3 rounded-card bg-card p-3 text-left transition-all hover:bg-elevated"
      >
        {body}
      </button>
    );
  }
  return (
    <Link
      href={row.kind === "artist" ? `/artists/${row.id.replace(/^ar-/, "")}` : `/albums/${row.id.replace(/^al-/, "")}`}
      onClick={() => {
        rememberSearchTabPath(row.kind === "artist" ? `/artists/${row.id.replace(/^ar-/, "")}` : `/albums/${row.id.replace(/^al-/, "")}`);
        onRecent({ type: row.kind === "artist" ? "artist" : "album", id: row.id.replace(/^(ar|al)-/, ""), title: row.title, sub: subToBullets(row.subtitle), image: row.artwork });
      }}
      className="flex w-full items-center gap-3 rounded-card bg-card p-3 transition-all hover:bg-elevated"
    >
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
