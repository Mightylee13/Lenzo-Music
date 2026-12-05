import { create } from "zustand";
import type { RepeatMode, ResolvedAudio, Track } from "@/types";
import { useUi } from "@/lib/store/ui";
import { rememberCachedTrackMeta } from "@/lib/client/audioCache";
import { AUDIO_QUALITIES, getAudioQuality } from "@/lib/client/quality";

/* ============================================================
   PLAYER STORE
   ------------------------------------------------------------
   Owns the queue, playback state and the resolution pipeline.

   Playback strategy (per project requirements):
     1. The full track is resolved server-side through the
        Spotify v2 / ytmp3 converters — never a 30s preview.
     2. While resolving, the UI shows a real "loading" state.
     3. Only complete audio sources are ever handed to <audio>;
        if resolution fails, the player says so honestly.

   The single <audio> element lives in <AudioEngine/> and is handed
   to this store through `attachAudio`.
   ============================================================ */

export type PlayerStatus = "idle" | "resolving" | "ready" | "playing" | "paused" | "error";

interface PlayerState {
  queue: Track[];
  index: number;
  current: Track | null;
  resolved: ResolvedAudio | null;
  status: PlayerStatus;
  isPlaying: boolean;
  progress: number;
  duration: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  error: string | null;
  /** Tracks that failed to resolve (id → reason) so lists can dim them. */
  unplayable: Record<string, string>;
  lyrics: string | null;
  expanded: boolean;
  panelTab: "now" | "lyrics" | "queue";
  seeking: boolean;

  attachAudio: (el: HTMLAudioElement | null) => void;
  playQueue: (tracks: Track[], startIndex?: number) => void;
  playTrack: (track: Track, context?: Track[]) => void;
  toggle: () => void;
  pause: () => void;
  resume: () => void;
  next: (auto?: boolean) => void;
  prev: () => void;
  seek: (seconds: number) => void;
  setVolume: (v: number) => void;
  toggleMute: () => void;
  toggleShuffle: () => void;
  setShuffle: (on: boolean) => void;
  cycleRepeat: () => void;
  addToQueue: (track: Track) => void;
  playNext: (track: Track) => void;
  removeFromQueue: (index: number) => void;
  moveQueue: (from: number, to: number) => void;
  clearQueue: () => void;
  saveQueueAsTracks: () => Track[];
  setExpanded: (v: boolean) => void;
  setPanelTab: (tab: "now" | "lyrics" | "queue") => void;
  setSeeking: (v: boolean) => void;
  setLyrics: (lyrics: string | null) => void;
}

let audio: HTMLAudioElement | null = null;
let resolveToken = 0;
let failureStreak = 0;
/** The one-time iOS gesture unlock is wired once per page load. */
let unlockWired = false;

/**
 * A 0.15s silent WAV, built in memory. WebKit (iPhone Safari AND the
 * standalone PWA) only allows programmatic play() on a media element
 * after a USER gesture has played that element once. Every start here
 * happens after an async resolve, so on a fresh PWA launch the first tap
 * could stay silent forever and even the control center had nothing to
 * resume. The first pointer gesture anywhere (while the player is idle)
 * plays this silent clip inside the gesture itself — priming the ONE
 * app element so every later programmatic start, control-center resume
 * and auto-advance is allowed.
 */
function createSilentWavUrl(): string {
  try {
    const rate = 8000;
    const count = Math.floor(rate * 0.15);
    const buffer = new ArrayBuffer(44 + count * 2);
    const view = new DataView(buffer);
    const write = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    write(0, "RIFF");
    view.setUint32(4, 36 + count * 2, true);
    write(8, "WAVE");
    write(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, count * 2, true);
    return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
  } catch {
    return "";
  }
}

/** Prime the element for programmatic playback (see createSilentWavUrl). */
function wireIosUnlock(): void {
  if (unlockWired || typeof document === "undefined") return;
  unlockWired = true;
  const silentUrl = createSilentWavUrl();
  if (!silentUrl) return;
  const unlock = () => {
    const s = usePlayerStore.getState();
    // Real audio owns the element (playing, paused with a track, or
    // resolving) — it is already unlocked by its own user gesture.
    if (s.current || s.status === "resolving") return;
    const target = audio;
    if (!target || target.src) return;
    target.muted = true;
    target.src = silentUrl;
    const finish = () => {
      if (usePlayerStore.getState().current) {
        // A real track started while the unlock was pending — its src is
        // live, hands off without touching anything but the mute flag.
        target.muted = false;
        return;
      }
      try {
        target.pause();
        target.muted = false;
        target.removeAttribute("src");
        target.load();
      } catch { /* detached */ }
    };
    const pr = target.play();
    if (pr && typeof pr.then === "function") pr.then(finish, finish);
    else finish();
  };
  // Capture phase so the unlock runs before whatever the tap targets.
  document.addEventListener("pointerdown", unlock, { capture: true });
}

const resolvedCache = new Map<string, ResolvedAudio>();
/** Cap resolution cache so long listening sessions can't grow it unbounded. */
const RESOLVED_CACHE_MAX = 120;
function cacheResolved(trackId: string, audio: ResolvedAudio): void {
  if (resolvedCache.size >= RESOLVED_CACHE_MAX) {
    const oldest = resolvedCache.keys().next().value;
    if (oldest !== undefined) resolvedCache.delete(oldest);
  }
  resolvedCache.set(trackId, audio);
  memoMintedAt.set(trackId, Date.now());
}

/** Seconds before track end at which the next track starts loading. */
const PRELOAD_AHEAD_SEC = 75;

/**
 * A stream that dies mid-song (proxy function killed, upstream expired,
 * a new service worker claiming the page) usually never fires `error` —
 * the element just sits in `waiting` or is paused by the system while the
 * UI still says "playing". Recovery ladder, all at the same position:
 *   1. NUDGE (pause → play) after 9 s of silence — the user-verified
 *      toggle; the browser re-issues its range requests, buffer kept.
 *   2. RE-KICK (reload the same stream url + seek) 6 s after the nudge if
 *      there is still no data — the stream route re-resolves dead
 *      upstreams server-side.
 *   3. The existing `error` listener's full re-resolve as the last step.
 * A pause the USER did not order (element paused by the system, no recent
 * user pause) auto-resumes once, briefly — the same thing iOS users fix
 * by tapping pause, then play.
 */
const STALL_WATCHDOG_MS = 9000;
const KICK_FALLBACK_MS = 6000;
// A heavy navigation (artist/album page with its payload and artwork) can
// starve the live stream on a slow connection for well over a minute —
// each re-kick re-requests at the same position, so keep trying with a
// growing backoff instead of going silent after ~30s.
const MAX_STREAM_KICKS = 4;
const MAX_AUTO_RESUMES = 3;
let stallTimer: ReturnType<typeof setTimeout> | null = null;
let kickTimer: ReturnType<typeof setTimeout> | null = null;
let streamKicks = 0;
let autoResumes = 0;
// Progress bookkeeping for the ladder: the element's currentTime at the
// previous watchdog fire. A fire with zero advance means the re-kicks are
// re-requesting a source that will never deliver — time to re-resolve.
let lastWatchdogPos = -1;
// Forced re-resolves used by this track's recovery (bounded).
let freshResolves = 0;
// Only ONE fresh-resolve recovery may run at a time: the watchdog and the
// element's error listener can both fire for the same dead source, and two
// concurrent recoveries clobber each other — each new audio.load() aborts
// the other's pending play() and the song ends up loaded but paused.
let recoveryInFlight = false;
/** Date.now() of the last USER-ordered pause (store pause action). */
let userPauseAt = 0;
/** The pagehide snapshot listener is registered once per document. */
let pageHideWired = false;

function disarmStallWatchdog(): void {
  if (stallTimer) {
    clearTimeout(stallTimer);
    stallTimer = null;
  }
}

/* ---- cold-start self-heal -------------------------------------------------
   A freshly converted URL can be cold at its CDN edge: the element claims
   play state, then sits in waiting forever while nothing plays. The user's
   instinct is to tap play again — each tap re-requests the source and a
   later tap forces a fresh resolve. Automate exactly that, so the FIRST
   tap heals itself: re-request the same URL at 6s, force a fresh resolve
   at 14s if still nothing. Disarmed by any real playback, an error (which
   recovers on its own) or a user pause. */
let coldStartTimer: ReturnType<typeof setTimeout> | null = null;
let coldRequeued = false;
let coldFreshResolved = false;

function clearColdStart(): void {
  if (coldStartTimer) {
    clearTimeout(coldStartTimer);
    coldStartTimer = null;
  }
}

function coldStartCheck(track: Track, pass: 1 | 2): void {
  coldStartTimer = null;
  const s = usePlayerStore.getState();
  if (s.current?.id !== track.id || s.isPlaying || s.seeking) return;
  const el = audio;
  if (!el || !el.src) return;
  if (el.readyState >= 3 || (!el.paused && el.currentTime > 0)) return; // audio is flowing
  if (pass === 1 && !coldRequeued) {
    if (el.readyState >= 2) {
      // Data IS arriving — a reload would just re-download the same bytes
      // (the "song loads three times before it plays" complaint). Skip the
      // re-request and let pass 2 decide whether a fresh source is needed.
      coldRequeued = true;
      coldStartTimer = setTimeout(() => coldStartCheck(track, 2), 8000);
      return;
    }
    // Tap-2 behavior: re-request the same URL — edges that were cold are
    // usually warm by now, and this costs nothing upstream.
    coldRequeued = true;
    kickStream(el, 0, true);
    coldStartTimer = setTimeout(() => coldStartCheck(track, 2), 8000);
    return;
  }
  if (pass === 2 && !coldFreshResolved) {
    // Tap-3 behavior: throw the memoised URL away and resolve fresh —
    // naming the dead url so the server returns a DIFFERENT source.
    coldFreshResolved = true;
    void (async () => {
      try {
        const failedUrl = usePlayerStore.getState().resolved?.audioUrl;
        forgetResolvedTrack(track.id);
        const fresh = await resolveAudio(track, true, { failedUrl });
        const now = usePlayerStore.getState();
        if (now.current?.id !== track.id || now.isPlaying) return;
        if (!audio) return;
        loadSource(audioSourceFor(fresh, track), true);
        resumeAfterSwap(audio, true);
      } catch {
        /* the stall ladder keeps trying the existing source */
      }
    })();
  }
}

function cancelKickFallback(): void {
  if (kickTimer) {
    clearTimeout(kickTimer);
    kickTimer = null;
  }
}

/** The pause/play toggle — keeps buffer and position, re-issues requests. */
function nudgeStream(el: HTMLAudioElement): void {
  try {
    el.pause();
  } catch {
    /* already detached */
  }
  void el.play().catch(() => undefined);
}

function armStallWatchdog(el: HTMLAudioElement): void {
  disarmStallWatchdog();
  stallTimer = setTimeout(() => {
    stallTimer = null;
    const s = usePlayerStore.getState();
    if (s.seeking) return;
    // A user-ordered pause (in-app or control center) is absolute: no
    // watchdog may auto-resume it. resume() clears the stamp when the
    // user plays again.
    if (userPauseAt) return;
    const pos = el.currentTime || 0;
    const madeProgress = lastWatchdogPos < 0 || Math.abs(pos - lastWatchdogPos) > 0.25;
    lastWatchdogPos = pos;
    if (el.paused) {
      // System paused the element under us — the play button's own rescue.
      if (autoResumes < MAX_AUTO_RESUMES) {
        autoResumes++;
        void el.play().catch(() => undefined);
        return;
      }
      // Every auto-resume failed: this is not a pause, the source is dead.
      freshResolveRecover(el);
      return;
    }
    // Playing but silent. A re-kick that produced zero progress means the
    // SAME url will never deliver — stop re-requesting it and resolve a
    // different source (what the user's manual taps end up doing).
    if (!madeProgress && streamKicks > 0) {
      freshResolveRecover(el);
      return;
    }
    if (streamKicks >= MAX_STREAM_KICKS) {
      freshResolveRecover(el);
      return;
    }
    streamKicks++;
    nudgeStream(el);
    cancelKickFallback();
    kickTimer = setTimeout(() => {
      kickTimer = null;
      if (!usePlayerStore.getState().isPlaying) return; // user acted
      if (el.paused) {
        void el.play().catch(() => undefined);
        return;
      }
      if (el.readyState < 3) kickStream(el, el.currentTime || 0, true);
    }, KICK_FALLBACK_MS * streamKicks);
  }, STALL_WATCHDOG_MS);
}

/**
 * Resume after a recovery source-swap. play() fired while a recovery's
 * audio.load() is still churning gets aborted with AbortError — the song
 * then sits loaded-but-paused, which is exactly the "tapped play, it went
 * back to pause" report. Retry once once the fresh source can start; real
 * rejections (NotAllowed/NotSupported) still surface honestly.
 */
function resumeAfterSwap(el: HTMLAudioElement, wantPlay: boolean): void {
  if (!wantPlay) return;
  const attempt = () => {
    if (!usePlayerStore.getState().current || usePlayerStore.getState().seeking) return;
    if (el.paused) {
      void el.play().catch(() => {
        if (usePlayerStore.getState().current) {
          usePlayerStore.setState({ isPlaying: false, status: "paused" });
        }
      });
    }
  };
  void el.play().catch((err: unknown) => {
    if (!(err instanceof Error) || err.name !== "AbortError") return;
    if (el.readyState >= 3) attempt();
    else el.addEventListener("canplay", attempt, { once: true });
  });
}

/**
 * The ladder's healing rung: every re-kick re-requests the SAME url, so a
 * dead upstream never fixes itself and the user sees play → pause → dead.
 * Drop the resolve memo and ask the server for a NEW source while naming
 * the failed url (the server then rejects any attempt returning it), and
 * reload at the same position. Bounded per track — two fresh sources that
 * also fail surface an honest error instead of spinning forever.
 */
function freshResolveRecover(el: HTMLAudioElement): void {
  const state = usePlayerStore.getState();
  const track = state.current;
  if (!track) return;
  if (recoveryInFlight) return; // one recovery at a time — see recoveryInFlight
  if (freshResolves >= 2) {
    usePlayerStore.setState({
      status: "error",
      isPlaying: false,
      error: "This song's audio source isn't responding. Tap play to try again, or pick another version.",
    });
    setMediaPlaybackState("paused");
    return;
  }
  freshResolves++;
  recoveryInFlight = true;
  const position = el.currentTime || 0;
  // Play intent: an element pause fired by the DEAD SOURCE must not cancel
  // the user's play — the pause listener syncs isPlaying to the element, so
  // by recovery time it reads false. Only a recent USER-ordered pause (the
  // store's pause action stamps userPauseAt) means "stay paused".
  const wantPlay = state.isPlaying || Date.now() - userPauseAt > 2500;
  void (async () => {
    try {
      forgetResolvedTrack(track.id);
      const fresh = await resolveAudio(track, true, { failedUrl: state.resolved?.audioUrl });
      if (usePlayerStore.getState().current?.id !== track.id) return;
      if (!audio) return;
      loadSource(audioSourceFor(fresh, track), true);
      if (position > 0) {
        const restore = () => {
          try {
            audio!.currentTime = position;
          } catch { /* metadata not ready yet */ }
        };
        if (audio!.readyState >= 1) restore();
        else audio!.addEventListener("loadedmetadata", restore, { once: true });
      }
      resumeAfterSwap(audio, wantPlay);
    } catch { /* all sources failed — the UI keeps the honest state */ }
    finally {
      recoveryInFlight = false;
    }
  })();
}

/** Reload the element's current source and resume at `position`. */
function kickStream(el: HTMLAudioElement, position: number, thenPlay: boolean): void {
  try {
    el.load();
  } catch {
    return;
  }
  const onMeta = () => {
    el.removeEventListener("loadedmetadata", onMeta);
    try {
      if (position > 0) el.currentTime = position;
    } catch {
      /* source not seekable — start from the top */
    }
    if (thenPlay) void el.play().catch(() => undefined);
  };
  el.addEventListener("loadedmetadata", onMeta);
}

/** Resolve-memo key: per track AND per quality (the bitrate is part of the answer). */
function memoKey(track: Track): string {
  return `${track.id}:q${getAudioQuality()}`;
}
let preloadKey: string | null = null;
let preloadAbort: AbortController | null = null;

/** The identical next-index logic for `next()` and the preloader. */
function computeNextIndex(state: { queue: Track[]; index: number; shuffle: boolean; repeat: RepeatMode }, auto: boolean): number | null {
  const { queue, index, shuffle, repeat } = state;
  if (!queue.length) return null;
  if (shuffle && queue.length > 1) return (index + 1) % queue.length;
  const ni = index + 1;
  if (ni >= queue.length) {
    if (repeat === "all") return 0;
    if (auto) return null;
    return 0;
  }
  return ni;
}

function dropPreload() {
  preloadKey = null;
  if (preloadAbort) {
    preloadAbort.abort();
    preloadAbort = null;
  }
}

/**
 * Warm the next track well before the current one ends (~75s out): resolve it and
 * pull the full audio through the proxy so the service worker stores the
 * bytes on the device under the track's cache key — switching tracks then
 * starts from the local copy instantly. Works with shuffle because it
 * reuses the same next-index logic as `next()`.
 *
 * Deliberately a plain fetch, NOT a hidden <audio> element: the app keeps
 * exactly one media element so iOS attributes the control-center card to
 * this app (a second element muddies Now Playing ownership on iOS).
 */
async function maybePreloadNext(): Promise<void> {
  if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  const remaining = audio.duration - audio.currentTime;
  if (remaining > PRELOAD_AHEAD_SEC || remaining <= 0) return;

  const state = usePlayerStore.getState();
  const nextIndex = computeNextIndex(state, true);
  if (nextIndex === null) return;
  const nextTrack = state.queue[nextIndex];
  if (!nextTrack) return;

  const key = `${state.current?.id ?? ""}::${nextIndex}`;
  if (preloadKey === key) return;
  dropPreload();
  preloadKey = key;

  // The byte preload covers the immediate next track; link-warm the run
  // after it so a double skip also starts fast.
  warmTracks(state.queue.filter((t, i) => i !== nextIndex && i > nextIndex));

  try {
    const resolved = await resolveAudio(nextTrack, false, { prefetch: true });
    const src = audioSourceFor(resolved, nextTrack);
    if (!src || /^(blob:|data:)/.test(src)) {
      preloadKey = null;
      return;
    }
    const ctrl = new AbortController();
    preloadAbort = ctrl;
    // The SW intercepts range-less stream requests and persists the full
    // file itself; cancelling our body just frees memory — its own store
    // keeps running independently (the SW fetches range-less requests
    // decoupled from this page's abort signal). ?pre=1 marks this as the
    // next-track preload: the SW yields to the live stream for a shorter
    // beat and keys the device cache on tid+q only, so the tag never
    // forks the cache.
    const preloadSrc = src.startsWith("/api/music/stream") ? `${src}&pre=1` : src;
    const res = await fetch(preloadSrc, { signal: ctrl.signal, cache: "no-store" });
    void res.body?.cancel().catch(() => undefined);
  } catch {
    preloadKey = null; // unresolvable — let the normal skip path handle it
  }
}

/** Client-side memo so skipping back never re-hits the API. */
const inflight = new Map<string, Promise<ResolvedAudio>>();

/** When each memo entry was minted. Lenzo's stream tunnels die ~80s after
    they are created, so a memo older than that points at a dead url — the
    "tap again and it loads all over again" bug. Entries older than the
    tunnel lifetime stay valid ONLY while the song's bytes sit in the
    device cache (the service worker serves those without the tunnel). */
const memoMintedAt = new Map<string, number>();
const MEMO_FRESH_MS = 60_000;
/** Lenzo tunnels die ~80s after they are minted — a memo entry in its last
    20-40s still "works" (the stream proxy recovers a dead upstream), but
    handing it out on a retap risks the dying-tunnel stall. Past this age a
    retap plays the memo AND silently re-mints in the background, so the
    next tap always finds a young tunnel. */
const MEMO_REMINT_MS = 40_000;
const remintInflight = new Set<string>();

/** Lenzo's signed stream tunnels are the only short-lived resolve answers. */
function isTunnelAudio(url: string | undefined): boolean {
  return Boolean(url && url.includes("/api/spotify/stream"));
}

/** Background re-mint: resolve fresh (new tunnel) and refresh the memo. */
function remintTrack(track: Track, key: string): void {
  if (remintInflight.has(key)) return;
  remintInflight.add(key);
  void resolveAudio(track, true)
    .catch(() => undefined)
    .finally(() => remintInflight.delete(key));
}

async function hasDeviceAudio(track: Track): Promise<boolean> {
  try {
    if (typeof caches === "undefined") return false;
    const id = encodeURIComponent(track.id);
    return Boolean(
      (await caches.match(`/__audio__/${id}__q${getAudioQuality()}`)) ??
        (await caches.match(`/__audio__/${id}`)),
    );
  } catch {
    return false;
  }
}

/* ---------- offline / playability helpers ---------- */

function isOffline(): boolean {
  return typeof navigator !== "undefined" && !navigator.onLine;
}

/**
 * The SW stores played songs' bytes on-device under /__audio__/<tid>.
 * Offline we can still play those even though `resolve` is unreachable —
 * point the audio element at the proxy and the SW serves the stored file.
 * The URL also carries the track's PERMANENT provider link (`u`) plus
 * title/artist: on iPhone the media element can bypass the service
 * worker, and this route re-resolves server-side from those params when
 * it receives them without client JS (control-center resume fix).
 * Returns the stream URL or null.
 */
function stableStreamSearch(track: Track): string {
  const params = new URLSearchParams({ tid: track.id });
  if (track.url) params.set("u", track.url);
  if (track.title) params.set("t", track.title);
  if (track.artist) params.set("a", track.artist);
  // The catalogue duration rides along: the stream route's server-side
  // rescue rebuilds the track from these params, and without a duration
  // its clip gates (duration band + byte-size probe) are vacuous — a
  // 20s preview replaced a 134s song exactly this way.
  if (track.duration) params.set("d", String(Math.round(track.duration)));
  // The service worker keys the device cache per quality — keep every
  // generated URL tagged with the CURRENT preference so replays hit.
  params.set("q", getAudioQuality());
  return params.toString();
}

async function offlineStreamSource(track: Track): Promise<string | null> {
  try {
    if (typeof caches === "undefined") return null;
    const id = encodeURIComponent(track.id);
    // The exact quality first; a copy stored by an older version (bare
    // key) or another preference still plays.
    const hit =
      (await caches.match(`/__audio__/${id}__q${getAudioQuality()}`)) ??
      (await caches.match(`/__audio__/${id}`));
    return hit ? `/api/music/stream?${stableStreamSearch(track)}` : null;
  } catch {
    return null;
  }
}

function markUnplayable(trackId: string, reason: string): void {
  usePlayerStore.setState((s) => ({ unplayable: { ...s.unplayable, [trackId]: reason } }));
}

function markPlayable(trackId: string): void {
  usePlayerStore.setState((s) => {
    if (!s.unplayable[trackId]) return s;
    const unplayable = { ...s.unplayable };
    delete unplayable[trackId];
    return { unplayable };
  });
}

// Back online: everything is playable again.
if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    failureStreak = 0;
    usePlayerStore.setState({ unplayable: {} });
  });
}

/**
 * Offline navigation helper: walk the queue from `start` in `dir` and
 * return the first track whose audio bytes are stored on this device —
 * skips land on playable songs instead of dimmed, dead ones.
 */
async function firstPlayableOffset(start: number, dir: 1 | -1): Promise<number | null> {
  const { queue } = usePlayerStore.getState();
  if (!queue.length) return null;
  for (let i = 0; i < queue.length; i++) {
    const idx = (start + i * dir + queue.length) % queue.length;
    if (await offlineStreamSource(queue[idx])) return idx;
  }
  return null;
}

/**
 * DOWNLOADS REALLY DOWNLOAD.
 * `toggleDownload` used to only bookmark the track — offline, "saved"
 * songs still had to stream. This pulls the full audio through the
 * proxy so the service worker stores the bytes on the device under
 * /__audio__/<tid>. Best-effort: errors are swallowed.
 */
export async function cacheTrackAudio(track: Track): Promise<void> {
  try {
    if (!track) return;
    if (await offlineStreamSource(track)) return; // already on device
    const resolved = await resolveAudio(track, false, { prefetch: true });
    const src = audioSourceFor(resolved, track);
    if (!src || /^(blob:|data:)/.test(src)) return;
    // The SW intercepts stream requests and persists the full file
    // itself; cancelling our body just frees memory — its own fetch
    // (storeFull) keeps running independently.
    const res = await fetch(src, { cache: "no-store" });
    void res.body?.cancel().catch(() => undefined);
  } catch {
    /* best-effort */
  }
}

/** Deferred device-cache warm of a track the listener just left — one
    timer per track, short because the SW itself serialises full-file
    copies behind live audio (a warm can never steal the pipe mid-song). */
const outgoingWarms = new Set<string>();
function scheduleOutgoingWarm(track: Track): void {
  if (outgoingWarms.has(track.id)) return;
  outgoingWarms.add(track.id);
  setTimeout(() => {
    outgoingWarms.delete(track.id);
    void cacheTrackAudio(track);
  }, 5_000);
}

export async function resolveAudio(
  track: Track,
  force = false,
  opts: { prefetch?: boolean; failedUrl?: string; timeoutMs?: number } = {},
): Promise<ResolvedAudio> {
  const key = memoKey(track);
  const cached = resolvedCache.get(key);
  if (cached && !force) {
    const minted = memoMintedAt.get(key) ?? 0;
    const memoAge = Date.now() - minted;
    if (memoAge < MEMO_FRESH_MS) {
      // Aging lenzo tunnel: play the memo now, refresh it for next time.
      if (memoAge > MEMO_REMINT_MS && isTunnelAudio(cached.audioUrl) && !opts.prefetch) {
        remintTrack(track, key);
      }
      return cached;
    }
    // Stale memo: the signed url inside it likely expired. The service
    // worker's stored copy of the song still plays instantly, so only
    // byte-less tracks fall through to a fresh resolve here — the retap
    // of a played song stays instant, everything else re-mints cleanly.
    if (await hasDeviceAudio(track)) return cached;
    resolvedCache.delete(key);
    memoMintedAt.delete(key);
  }

  const pending = inflight.get(key);
  // A click landing on a track whose resolution is already under way
  // (prefetch) must reuse that promise, never start a second conversion.
  if (pending && !force) return pending;

  // Background prefetches run on an abortable wire: when the USER starts
  // (or skips to) a new track, running prefetches are aborted below — the
  // upstream API serialises requests, so a pending next-track conversion
  // would otherwise queue the user's own resolution behind it and make
  // starts feel slow, especially after a long song.
  const controller = new AbortController();
  if (opts.prefetch) prefetchControllers.set(controller, track.id);
  // A source that already failed this session gets a short leash: if the
  // re-resolve can't produce audio in a few seconds, the skip path takes
  // over — the listener never stares at a 15s spinner for a dead source.
  const leash = opts.timeoutMs ? setTimeout(() => controller.abort(), opts.timeoutMs) : null;

  const promise = fetch("/api/music/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ track, force, quality: getAudioQuality(), failedUrl: opts.failedUrl }),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `Audio resolution failed (${res.status})`);
      }
      const data = (await res.json()) as { audio: ResolvedAudio };
      cacheResolved(key, data.audio);
      return data.audio;
    })
    .finally(() => {
      if (leash) clearTimeout(leash);
      inflight.delete(key);
      prefetchControllers.forEach((id, ctrl) => {
        if (ctrl === controller) prefetchControllers.delete(ctrl);
      });
    });
  inflight.set(key, promise);
  return promise;
}

/** Drop a track's client resolve memo (EVERY quality) so the next start re-resolves fresh. */
export function forgetResolvedTrack(trackId: string): void {
  if (!trackId) return;
  for (const key of [trackId, ...AUDIO_QUALITIES.map((q) => `${trackId}:q${q}`)]) {
    resolvedCache.delete(key);
    memoMintedAt.delete(key);
    const pending = inflight.get(key);
    if (pending) {
      void pending.catch(() => undefined);
      inflight.delete(key);
    }
  }
}

/** Abortable wires of currently running background prefetches (by track id). */
const prefetchControllers = new Map<AbortController, string>();

/** Kill any in-flight prefetch so the user's own resolution goes first. */
function abortPrefetches(): void {
  for (const [controller, trackId] of prefetchControllers) {
    controller.abort();
    // Drop the aborted wires from inflight IMMEDIATELY, so a click landing
    // right now never reuses a promise that is about to reject with
    // AbortError (it would look like an unplayable track — the tap-skips
    // bug). inflight is keyed per quality; prefetchControllers is not.
    for (const key of [trackId, ...AUDIO_QUALITIES.map((q) => `${trackId}:q${q}`)]) {
      const pending = inflight.get(key);
      if (pending) {
        void pending.catch(() => undefined); // its rejection is expected now
        inflight.delete(key);
      }
    }
  }
  prefetchControllers.clear();
}

const prefetching = new Set<string>();

/* ---------- tunnel warming ----------
   Lenzo mints its stream link when /warm is called and keeps it alive
   ~80s; the winning video id is remembered ~6h. Warming a track's link
   just before the listener taps it turns a 5-20s cold start into ~1-3s.
   Link-only: no audio bytes, no data cost. */

const warmAt = new Map<string, number>();
const WARM_COOLDOWN_MS = 75_000;

function spotifyPlayUrlFor(track: Track): string | null {
  if (track.url && /^https:\/\/open\.spotify\.com\//.test(track.url)) return track.url;
  const raw =
    track.providerId ??
    (/^tr_sp_(.+)$/.exec(track.id)?.[1] ?? null);
  return raw ? `https://open.spotify.com/track/${raw}` : null;
}

/**
 * Ask the server to pre-mint lenzo's stream link for a track. Fire and
 * forget — a failure here changes nothing, the play path still resolves
 * the slow way. Cooldown per track+quality keeps repeat renders of the
 * same list from hammering the endpoint.
 */
export function warmTrack(track: Track): void {
  if (!track || isOffline()) return;
  if (!/^tr_sp_/.test(track.id) && !track.url?.includes("open.spotify.com")) return;
  const url = spotifyPlayUrlFor(track);
  if (!url) return;
  const key = `${track.id}:q${getAudioQuality()}`;
  const last = warmAt.get(key) ?? 0;
  if (Date.now() - last < WARM_COOLDOWN_MS) return;
  warmAt.set(key, Date.now());
  void fetch(`/api/music/warm?url=${encodeURIComponent(url)}&q=${getAudioQuality()}`).catch(
    () => undefined,
  );
}

/** Warm a small run of upcoming tracks (queue continuation). */
export function warmTracks(tracks: Track[]): void {
  for (const t of tracks.slice(0, 3)) warmTrack(t);
}

/**
 * Warms resolution for the first few tracks of a visible list in the
 * background, so clicking play usually starts instantly. Runs the batch
 * concurrently (verified: the upstream API does not serialise parallel
 * requests for different tracks) and only resolves — no audio bytes are
 * downloaded, so this costs no data. Errors are ignored — the real play
 * path surfaces them.
 */
export async function prefetchTracks(tracks: Track[], count = 2): Promise<void> {
  const candidates: Track[] = [];
  const seen = new Set<string>();
  for (const track of tracks.slice(0, Math.max(1, count))) {
    if (resolvedCache.has(track.id) || prefetching.has(track.id) || seen.has(track.id)) continue;
    seen.add(track.id);
    prefetching.add(track.id);
    candidates.push(track);
  }
  if (!candidates.length) return;
  await Promise.allSettled(
    candidates.map(async (track) => {
      try {
        await resolveAudio(track, false, { prefetch: true });
      } catch {
        /* not playable — the play path will show it */
      } finally {
        prefetching.delete(track.id);
      }
    }),
  );
}

/**
 * Route playback through our stream proxy tagged with the track id.
 * The service worker keys its device cache on `tid`, so a song stays
 * one cache entry for its whole life even though resolved CDN links
 * (signed, expiring) change between plays. Replays are then served
 * from the device — instant, and offline-capable.
 */
function audioSourceFor(resolved: ResolvedAudio, track: Track): string {
  const url = resolved.audioUrl;
  if (!url || /^(blob:|data:)/.test(url)) return url;
  // Engine-host audio (Railway, stable IP) is range-friendly, CORS-open
  // and cache-headered — play it directly. Re-proxying it through the
  // app would only add a hop and break the host allow-list.
  if (resolved.engineHost && /^https?:\/\//.test(url)) return url;
  if (url.startsWith("/api/music/stream")) {
    // The server pre-proxies range-hostile sources — retag the track id
    // AND the permanent recovery params (u/t/a) so an expired signed url
    // can be re-resolved server-side with no client JS (iOS PWA resume).
    const tagged = new URL(url, "http://local");
    tagged.searchParams.set("tid", track.id);
    tagged.searchParams.set("q", getAudioQuality());
    if (track.url) tagged.searchParams.set("u", track.url);
    if (track.title) tagged.searchParams.set("t", track.title);
    if (track.artist) tagged.searchParams.set("a", track.artist);
    if (track.duration) tagged.searchParams.set("d", String(Math.round(track.duration)));
    return tagged.pathname + tagged.search;
  }
  return `/api/music/stream?${stableStreamSearch(track)}&url=${encodeURIComponent(url)}`;
}

function loadSource(url: string, autoplay: boolean) {
  if (!audio) return;
  audio.src = url;
  audio.load();
  if (autoplay) {
    const promise = audio.play();
    if (promise) {
      promise.catch(() => {
        // Autoplay was blocked by the browser — reflect reality.
        usePlayerStore.setState({ isPlaying: false, status: "paused" });
      });
    }
  }
}

function setMediaPlaybackState(state: "playing" | "paused") {
  if (typeof window === "undefined" || !("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.playbackState = state;
  } catch { /* unsupported */ }
}

/**
 * Wire the OS control-center actions. Next/prev/seek need JavaScript;
 * play/pause are registered EXPLICITLY because on iOS standalone PWAs the
 * "native resume with no handler" path silently fails once WebKit
 * suspends the page in the background — the control-center play button
 * would do nothing until the app was reopened. A registered handler makes
 * iOS wake the page to deliver the action, and our element listeners keep
 * the store in sync either way.
 */
function installMediaSessionHandlers() {
  if (typeof window === "undefined" || !("mediaSession" in navigator)) return;
  const st = () => usePlayerStore.getState();
  const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
    ["previoustrack", () => st().prev()],
    ["nexttrack", () => st().next()],
    ["play", () => {
      if (!audio) return;
      const el = audio;
      userPauseAt = 0;
      if (!el.currentSrc || el.readyState >= 3) {
        // Healthy element (or mid source-swap): a plain resume is instant.
        void el.play().catch(() => {
          if (el.currentSrc) kickStream(el, el.currentTime || 0, true);
        });
        return;
      }
      // The element is stalled or empty — most often the stream died while
      // the page was backgrounded. A plain play() here RESOLVES into
      // silence, so the control-center button looks dead. The pause/play
      // toggle re-issues the element's requests and usually restores sound
      // at the same position; the stall watchdog takes over from there.
      nudgeStream(el);
      // If the nudge produces nothing either, fall back to a full
      // re-resolve once the page has had time to run it.
      cancelKickFallback();
      kickTimer = setTimeout(() => {
        kickTimer = null;
        const a = audio;
        if (!a || (!a.paused && a.readyState >= 2)) return;
        const s = usePlayerStore.getState();
        if (s.current) void startTrack(s.current, s.queue, s.index, a.currentTime || 0);
      }, 6000);
    }],
    ["pause", () => {
      // A control-center pause is a USER pause. Stamping it here is what
      // keeps the song paused: unstamped, the element's pause listener
      // reads the pause as a system stall and auto-resumes — the "I have
      // to tap pause three times before it stays paused" bug.
      userPauseAt = Date.now();
      clearColdStart();
      disarmStallWatchdog();
      cancelKickFallback();
      audio?.pause();
    }],
    ["seekto", (details) => {
      const t = (details as { seekTime?: number }).seekTime;
      if (typeof t === "number") st().seek(t);
    }],
    ["seekbackward", () => st().seek(Math.max(0, (audio?.currentTime ?? 0) - 10))],
    ["seekforward", () => st().seek((audio?.currentTime ?? 0) + 10)],
  ];
  for (const [action, handler] of handlers) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      /* action unsupported on this platform */
    }
  }
}

function updateMediaSession(track: Track, resolved: ResolvedAudio | null) {
  if (typeof window === "undefined" || !("mediaSession" in navigator)) return;
  try {
    const artworkSrc = track.artwork || resolved?.artwork || "";
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album ?? "Lenzo Music",
      artwork: artworkSrc
        ? [{ src: artworkSrc, sizes: "512x512", type: "image/jpeg" }]
        : [],
    });
    // Honest state: the element knows. The `playing` listener flips this
    // the moment sound actually flows.
    navigator.mediaSession.playbackState = audio && !audio.paused ? "playing" : "paused";
  } catch {
    /* unsupported */
  } finally {
    // iOS quirk (esp. standalone PWA): assigning metadata can drop the
    // action handlers — always re-arm, even when the metadata set failed.
    installMediaSessionHandlers();
  }
}

/* ---------- last-session persistence ---------- */
// iOS discards backgrounded PWAs under memory pressure — a cold restart
// used to lose the song entirely. Persist the playing context so a relaunch
// comes back paused on the same track at the same position.

const SESSION_KEY = "lenzo-player-session";
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_QUEUE_MAX = 150;
let lastSessionSave = 0;

function saveSessionSnapshot(force = false): void {
  try {
    if (typeof localStorage === "undefined") return;
    const { current, queue, index, progress } = usePlayerStore.getState();
    if (!current) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    const now = Date.now();
    if (!force && now - lastSessionSave < 5000) return;
    lastSessionSave = now;
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        track: current,
        queue: queue.slice(0, SESSION_QUEUE_MAX),
        index: Math.min(index, SESSION_QUEUE_MAX - 1),
        position: Math.max(0, Math.floor(progress || 0)),
        playing: usePlayerStore.getState().isPlaying,
        at: now,
      }),
    );
  } catch {
    /* private mode / quota — best-effort */
  }
}

function loadSessionSnapshot(): { track: Track; queue: Track[]; index: number; position: number; playing: boolean; at: number } | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as { track: Track; queue: Track[]; index: number; position: number; at: number; playing?: boolean };
    if (!s?.track?.id || !Array.isArray(s.queue) || !s.queue.length) return null;
    if (!Number.isFinite(s.at) || Date.now() - s.at > SESSION_MAX_AGE_MS) return null;
    const index = Math.max(0, Math.min(s.index, s.queue.length - 1));
    const track = s.queue[index]?.id === s.track.id ? s.track : s.queue[index] || s.track;
    return { track, queue: s.queue, index, position: Math.max(0, Number(s.position) || 0), playing: Boolean(s.playing), at: s.at };
  } catch {
    return null;
  }
}

async function startTrack(
  track: Track,
  queue: Track[],
  index: number,
  resumeAt = 0,
  opts: { forceFreshResolve?: boolean; fromUser?: boolean; isRetry?: boolean } = {},
) {
  const token = ++resolveToken;
  const store = usePlayerStore.getState();
  dropPreload();
  // The track we're leaving played for a bit — file its full audio into
  // the device cache (deferred, the SW waits out live streams itself) so
  // going back to it later starts instantly instead of re-downloading.
  const outgoing = store.current;
  if (
    outgoing &&
    outgoing.id !== track.id &&
    !isOffline() &&
    !usePlayerStore.getState().unplayable[outgoing.id] &&
    audio &&
    (audio.currentTime >= 20 || (outgoing.duration > 0 && audio.currentTime >= outgoing.duration * 0.2))
  ) {
    scheduleOutgoingWarm(outgoing);
  }
  // A fresh track gets a fresh recovery budget (each track may need up to
  // two stream re-kicks and three system-pause auto-resumes).
  streamKicks = 0;
  autoResumes = 0;
  userPauseAt = 0;
  lastWatchdogPos = -1;
  freshResolves = 0;
  recoveryInFlight = false;
  clearColdStart();
  coldRequeued = false;
  coldFreshResolved = false;
  // The user's pick has top priority on the converter wire — kill any
  // background prefetch so it can't queue ahead of this resolution.
  abortPrefetches();

  // The new click owns the player immediately: stop and drop the old
  // stream so the old song never keeps playing while the new one loads.
  if (audio) {
    try {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    } catch {
      /* element already detached */
    }
  }

  usePlayerStore.setState({
    current: track,
    queue,
    index,
    resolved: null,
    lyrics: null,
    error: null,
    progress: 0,
    duration: track.duration || 0,
    status: "resolving",
    isPlaying: false,
  });
  saveSessionSnapshot(true);

  // Claim the OS now-playing card from the first tap, before the resolve
  // finishes — a late card lets the last music app used keep the control
  // center, and its card then steals the user's play button.
  updateMediaSession(track, null);

  try {
    // Prefer the device's stored copy of this song when it exists: the
    // URL never expires, so control-center play/pause still works after a
    // long background pause (expired signed CDN links play silence while
    // the frozen PWA can't re-resolve), and replays start instantly.
    let resolved: ResolvedAudio;
    // The device-cache lookup only runs when the RESOLVER is unreachable:
    // online, the stream proxy serves the same stored bytes by itself
    // (the service worker answers /api/music/stream?tid=… from its cache).
    // Skipping the lookup online removes an await from every track start —
    // auto-advance needs the swap as close to the ended event as possible.
    const cachedLocal = isOffline() ? await offlineStreamSource(track) : null;
    if (cachedLocal) {
      resolved = {
        audioUrl: cachedLocal,
        artwork: track.artwork,
        duration: track.duration,
        provider: "ytmp3",
        quality: `${getAudioQuality()} kbps`,
      } as ResolvedAudio;
      cacheResolved(memoKey(track), resolved);
    } else {
      // A track marked unplayable re-resolves with force: the device and
      // server caches would otherwise keep serving the same dead/wrong
      // answer on every retap.
      const wasUnplayable = Boolean(store.unplayable[track.id]);
      // A resume-recovery start (expired url mid-session) must not hand the
      // memoised dead source back to itself.
      resolved = await resolveAudio(track, wasUnplayable || opts.forceFreshResolve, {
        failedUrl: opts.forceFreshResolve ? usePlayerStore.getState().resolved?.audioUrl : undefined,
        // A user tap gets a leash: if the converter queue is stalled, the
        // retry below re-asks (the server keeps cooking and caches the
        // result) instead of leaving the listener on an unbounded spinner.
        timeoutMs: wasUnplayable ? 6000 : opts.fromUser ? 14000 : undefined,
      });
    }
    if (token !== resolveToken) return; // user skipped ahead while resolving

    usePlayerStore.setState({ resolved, lyrics: resolved.lyrics ?? null });
    if (resolved.duration) usePlayerStore.setState({ duration: resolved.duration });

    loadSource(audioSourceFor(resolved, track), true);
    // Cold-start guard: if the element never actually starts (claiming play
    // while stuck in waiting), re-request and later re-resolve on its own —
    // the first tap must not depend on the user tapping again.
    coldStartTimer = setTimeout(() => coldStartCheck(track, 1), 6000);
    // Name this track in the device-cache index so the profile cache
    // manager can show "Title — Artist" instead of a raw id.
    rememberCachedTrackMeta(track);
    // Restoring a pause position (control-center resume after the URL
    // expired): jump back once the new source can seek.
    if (resumeAt > 0 && audio) {
      const restore = () => {
        try {
          audio!.currentTime = resumeAt;
        } catch { /* metadata not ready yet */ }
      };
      if (audio.readyState >= 1) restore();
      else audio.addEventListener("loadedmetadata", restore, { once: true });
    }
    // Honest play state: the "playing" flip happens ONLY in the element's
    // "playing" handler — the moment real audio flows. Claiming it here,
    // while the element may still be stuck on a source that never loads,
    // is the fake play-then-pause bounce the user sees when a source dies.
    // Status stays "resolving" (spinner) through buffering, exactly like
    // the stall path already treats a waiting element.
    usePlayerStore.setState({ status: "resolving" });

    updateMediaSession(track, resolved);

    // Start resolving the next queue entry right away — a converter takes
    // several seconds, which is longer than the idle gap before "ended" if
    // the listener skips early. Resolution warms the client cache; the byte
    // preload keeps its own window (PRELOAD_AHEAD_SEC). The entries after
    // next get link-only warms so they are ~1-3s starts too when the
    // listener skips twice.
    void (async () => {
      if (token !== resolveToken) return;
      const state = usePlayerStore.getState();
      const ni = computeNextIndex(state, true);
      if (ni !== null) {
        const nt = state.queue[ni];
        if (nt) {
          try {
            await resolveAudio(nt, false, { prefetch: true });
          } catch { /* skip path handles it */ }
        }
      }
      warmTracks(state.queue.filter((t, i) => i !== ni && i > index && t.id !== track.id));
    })();
  } catch (err) {
    if (token !== resolveToken) return;
    // An aborted resolve is NOT an unplayable song — it is a cancelled
    // background wire (navigation, a newer tap). Marking it unplayable
    // here once sent the ladder skipping through three queue entries.
    // Leave the tapped song claimable: a retap resolves fresh.
    // A user tap's OWN leash expiring is different: fall through to the
    // retry below instead of parking the song in paused.
    const aborted = err instanceof Error && err.name === "AbortError";
    if (aborted && (!opts.fromUser || opts.isRetry)) {
      usePlayerStore.setState({ status: "paused", isPlaying: false, error: null });
      return;
    }

    // Offline: the resolver is unreachable, but songs already played are
    // still stored on the device — play directly from the audio cache.
    if (isOffline()) {
      const cachedSource = await offlineStreamSource(track);
      if (token !== resolveToken) return;
      if (!cachedSource) {
        // Not saved on this device: hop to the next saved song in the
        // queue (bounded by a failure streak so it can never loop).
        failureStreak += 1;
        const skipState = usePlayerStore.getState();
        if (failureStreak <= skipState.queue.length && skipState.queue.length > 1) {
          const playable = await firstPlayableOffset(skipState.index + 1, 1);
          if (token === resolveToken && playable !== null) {
            void startTrack(skipState.queue[playable], skipState.queue, playable);
            return;
          }
        }
        if (token !== resolveToken) return;
        usePlayerStore.setState({
          status: "error",
          error: "You're offline — this song isn't saved on your device.",
          isPlaying: false,
        });
        return;
      }
      const cachedResolved = {
        audioUrl: cachedSource,
        artwork: track.artwork,
        duration: track.duration,
        provider: "ytmp3",
      } as ResolvedAudio;
      usePlayerStore.setState({
        resolved: cachedResolved,
        lyrics: null,
        status: "playing",
        isPlaying: true,
      });
      loadSource(audioSourceFor(cachedResolved, track), true);
      rememberCachedTrackMeta(track);
      updateMediaSession(track, cachedResolved);
      return;
    }

    // A USER-TAPPED song is never swapped for a different one by the
    // failure ladder: on a cold cache the page's own background prefetches
    // queue ahead of the tap on the converter, the tap's resolve can hit
    // its leash, and auto-skipping then played a neighbouring track the
    // listener never asked for. Re-ask ONCE without force — the server
    // keeps cooking the original request and shares its result (a forced
    // retry would also wipe cached conversions for the whole album). If
    // the retry fails too, surface the error and leave the next move to
    // the listener. Auto-advance keeps its skip ladder.
    if (opts.fromUser && !opts.isRetry) {
      usePlayerStore.setState({ status: "resolving", error: null });
      void startTrack(track, usePlayerStore.getState().queue, usePlayerStore.getState().index, 0, {
        fromUser: true,
        isRetry: true,
        forceFreshResolve: opts.forceFreshResolve,
      });
      return;
    }

    const message = err instanceof Error ? err.message : "This track is unavailable right now.";
    usePlayerStore.setState({ status: "error", error: message, isPlaying: false });
    markUnplayable(track.id, message);

    // Don't strand the listener on an unresolvable track: auto-skip to the
    // next queue entry unless failures stack up (max 3 in a row means the
    // network or every converter is down — stop and surface the error).
    const state = usePlayerStore.getState();
    failureStreak += 1;
    if (!opts.fromUser && failureStreak <= 3 && state.queue.length > 1) {
      useUi.getState().showToast(`Skipping "${track.title}" — unavailable`, "info");
      state.next(true);
    } else if (opts.fromUser) {
      failureStreak = 0;
    }
  }
}

function orderedIndices(count: number, start: number): number[] {
  const rest = Array.from({ length: count }, (_, i) => i).filter((i) => i !== start);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [start, ...rest];
}

export const usePlayerStore = create<PlayerState>((set, get) => ({
  queue: [],
  index: 0,
  current: null,
  resolved: null,
  status: "idle",
  isPlaying: false,
  progress: 0,
  duration: 0,
  volume: 0.8,
  muted: false,
  shuffle: false,
  repeat: "off",
  error: null,
  unplayable: {},
  lyrics: null,
  expanded: false,
  panelTab: "now",
  seeking: false,

  attachAudio: (el) => {
    audio = el;
    if (!el) return;
    el.volume = get().volume;
    wireIosUnlock();

    // Cold restart: iOS threw the backgrounded PWA away, or the router
    // fell back to a full page load — bring the last song back. When the
    // snapshot is only seconds old and the song WAS playing (the sign of
    // an accidental reload, e.g. a navigation that fell back), resume
    // playing right away instead of coming back paused: a tap that
    // navigates must never stop the music. isPlaying stays false until
    // the audio element actually fires "playing" — claiming play state
    // before there is audio just shows a fake play icon that collapses
    // back to pause when the resolve fails.
    const restored = loadSessionSnapshot();
    if (restored && !get().current) {
      const freshReload = restored.playing && Date.now() - restored.at < 20_000;
      if (freshReload) {
        set({
          current: restored.track,
          queue: restored.queue,
          index: restored.index,
          progress: restored.position,
          status: "resolving",
        });
        void startTrack(restored.track, restored.queue, restored.index, restored.position);
      } else {
        set({
          current: restored.track,
          queue: restored.queue,
          index: restored.index,
          progress: restored.position,
          status: "paused",
          isPlaying: false,
        });
      }
    }

    // iOS fires pagehide for reloads and navigations — snapshot so a
    // fresh load can pick the song back up at the right second.
    if (!pageHideWired) {
      pageHideWired = true;
      window.addEventListener("pagehide", () => saveSessionSnapshot(true));
    }

    el.addEventListener("timeupdate", () => {
      if (!usePlayerStore.getState().seeking) {
        set({ progress: el.currentTime });
      }
      if (el.duration && Number.isFinite(el.duration)) {
        const d = Math.round(el.duration);
        if (usePlayerStore.getState().duration !== d) set({ duration: d });
      }
      saveSessionSnapshot(); // throttled inside
      void maybePreloadNext();
    });

    el.addEventListener("waiting", () => {
      set({ status: "resolving" });
      armStallWatchdog(el);
    });
    el.addEventListener("stalled", () => armStallWatchdog(el));
    el.addEventListener("playing", () => {
      disarmStallWatchdog();
      cancelKickFallback();
      clearColdStart();
      lastWatchdogPos = -1; // progress tracking restarts with this source
      failureStreak = 0;
      const id = usePlayerStore.getState().current?.id;
      if (id) markPlayable(id);
      set({ status: "playing", isPlaying: true, error: null });
      setMediaPlaybackState("playing");
    });
    el.addEventListener("pause", () => {
      if (!el.ended) {
        set({ isPlaying: false, status: "paused" });
        setMediaPlaybackState("paused");
      }
      cancelKickFallback();
      // A pause nobody ordered (no recent user pause, no seek, not ended)
      // is the system suspending the stream — the thing users "fix" by
      // tapping pause then play. Auto-resume once, briefly. Bounded so a
      // stubborn system pause never becomes a play/pause fight.
      if (el.ended || usePlayerStore.getState().seeking) return;
      // A USER pause (in-app or control center) sets userPauseAt and only
      // resume() clears it — while it is set, the song stays paused. The
      // old 1.2s window let a scheduled auto-resume fire after the user
      // had been paused for a while, un-pausing their pause.
      if (userPauseAt) return;
      if (autoResumes >= MAX_AUTO_RESUMES) return;
      autoResumes++;
      setTimeout(() => {
        if (usePlayerStore.getState().seeking) return;
        if (Date.now() - userPauseAt < 1200) return; // user paused meanwhile
        if (el.paused && !el.ended) void el.play().catch(() => undefined);
      }, 800);
    });
    el.addEventListener("error", () => {
      const state = usePlayerStore.getState();
      clearColdStart(); // the error path re-resolves on its own
      if (!state.current || !el.src || !el.currentSrc) {
        // Source intentionally dropped (startTrack swap) — not a failure.
        return;
      }
      // Signed CDN links expire. A resume from the control center after a
      // long background pause hits a dead URL and plays silence: recover by
      // re-resolving the SAME track and restoring the position, instead of
      // surfacing an error (or letting the song sit dead until the app is
      // reopened).
      const position = el.currentTime || 0;
      const track = state.current;
      if (recoveryInFlight) return; // the running recovery owns the swap
      recoveryInFlight = true;
      void (async () => {
        try {
          // Name the dead url: the server must hand back a DIFFERENT source.
          const resolved = await resolveAudio(track, true, { failedUrl: state.resolved?.audioUrl });
          if (usePlayerStore.getState().current?.id !== track.id) return;
          loadSource(audioSourceFor(resolved, track), usePlayerStore.getState().isPlaying);
          el.currentTime = position;
          // Same play-intent rule as freshResolveRecover: the dead source's
          // element pause already flipped isPlaying — a user pause is the
          // only reason to stay paused after the swap.
          const still = usePlayerStore.getState();
          resumeAfterSwap(el, still.isPlaying || Date.now() - userPauseAt > 2500);
          if (still.isPlaying) {
            set({ resolved, status: "playing", error: null });
            setMediaPlaybackState("playing");
          } else {
            set({ resolved, status: "paused", error: null });
          }
        } catch {
          const message = isOffline()
            ? "You're offline — this song isn't saved on your device."
            : "The audio source stopped working. Trying the next available source…";
          if (!isOffline() && track) markUnplayable(track.id, message);
          set({
            error: message,
            status: "error",
          });
          setMediaPlaybackState("paused");
        }
        finally {
          recoveryInFlight = false;
        }
      })();
    });

    el.addEventListener("ended", () => {
      // The song finished — good moment to file its full audio into the
      // device cache (replays then start instantly and work offline).
      // Short defer only; the SW holds the copy behind the next track's
      // live stream by itself.
      const finished = usePlayerStore.getState().current;
      if (finished) {
        setTimeout(() => {
          void cacheTrackAudio(finished);
        }, 3000);
      }
      const { repeat, shuffle, queue, index } = usePlayerStore.getState();
      if (repeat === "one") {
        el.currentTime = 0;
        el.play().catch(() => undefined);
        return;
      }
      if (!shuffle && index >= queue.length - 1 && repeat === "off") {
        set({ isPlaying: false, status: "paused", progress: 0 });
        return;
      }
      usePlayerStore.getState().next(true);
    });

    installMediaSessionHandlers();

    // Standalone PWAs (iOS, Android) can drop media-session handlers when
    // the app is backgrounded/resumed. Re-arm on every visibility change —
    // cheap, and the handlers close over getState() only.
    document.addEventListener("visibilitychange", () => {
      installMediaSessionHandlers();
      // Last reliable moment to snapshot: iOS may discard the app next.
      if (document.visibilityState === "hidden") saveSessionSnapshot(true);
    });
  },

  playQueue: (tracks, startIndex = 0) => {
    if (!tracks.length) return;
    // Shuffle ON + Play = start a RANDOM song (Spotify behaviour), then
    // continue through the rest shuffled. The shuffle toggle itself never
    // starts playback.
    const randomized = get().shuffle && tracks.length > 1;
    const start = randomized ? Math.floor(Math.random() * tracks.length) : startIndex;
    const ordered = randomized ? reorder(tracks, start) : tracks;
    const idx = randomized ? start : startIndex;
    void startTrack(ordered[idx], ordered, idx, 0, { fromUser: true });
  },

  playTrack: (track, context) => {
    const state = get();
    // Same-song retap: the element still holds this track's stream, so
    // restart it in place — no teardown, no resolve round-trip, no
    // re-download. Spotify semantics: playing row replays from the top,
    // paused row resumes where it stopped.
    if (state.current?.id === track.id && audio && audio.src && !state.unplayable[track.id]) {
      const queue = context && context.length ? context : state.queue.length ? state.queue : [track];
      const index = Math.max(0, queue.findIndex((t) => t.id === track.id));
      const atEnd = state.duration > 0 && audio.currentTime >= state.duration - 0.5;
      if (queue !== state.queue) set({ queue, index });
      userPauseAt = 0;
      clearColdStart();
      disarmStallWatchdog();
      streamKicks = 0;
      autoResumes = 0;
      try {
        audio.currentTime = state.isPlaying || atEnd ? 0 : audio.currentTime;
      } catch { /* not seekable yet — play() still works from the top */ }
      audio
        .play()
        .then(() => set({ isPlaying: true, status: "playing", error: null }))
        .catch(() => {
          // The source went dead while idle — fall back to the full path.
          void startTrack(track, queue, index, 0, { fromUser: true });
        });
      return;
    }
    const queue = context && context.length ? context : [track];
    const index = Math.max(0, queue.findIndex((t) => t.id === track.id));
    void startTrack(track, queue, index, 0, { fromUser: true });
  },

  toggle: () => {
    const { current, isPlaying, queue } = get();
    if (!current) {
      if (queue.length) void startTrack(queue[0], queue, 0);
      return;
    }
    if (isPlaying) get().pause();
    else get().resume();
  },

  pause: () => {
    // Mark USER intent BEFORE the element pauses — the element's pause
    // listener uses this to tell user pauses from system stall-pauses.
    userPauseAt = Date.now();
    clearColdStart(); // a pause the user asked for must not be fought
    disarmStallWatchdog(); // a running watchdog must never re-play it
    audio?.pause();
    set({ isPlaying: false, status: "paused" });
    saveSessionSnapshot(true);
  },

  resume: () => {
    const state = get();
    if (!audio || !state.current) return;
    userPauseAt = 0;
    if (!audio.src) {
      // Nothing loaded yet — a hard refresh, or a cold restart restored
      // the last session paused: resume at the remembered position.
      void startTrack(state.current, state.queue, state.index, get().progress || 0);
      return;
    }
    const position = audio.currentTime || 0;
    const { current: track, queue, index } = state;
    // Safari can leave a post-pause play() pending FOREVER (empty buffer +
    // dead connection): the button clicks, nothing happens, no error ever
    // fires. If "playing" hasn't happened within 6s, force a fresh source
    // at the same position instead of leaving the song dead.
    let started = false;
    const onPlaying = () => { started = true; };
    audio.addEventListener("playing", onPlaying, { once: true });
    const pendingTimer: ReturnType<typeof setTimeout> = setTimeout(() => {
      audio?.removeEventListener("playing", onPlaying);
      const now = usePlayerStore.getState();
      if (started || !now.current || now.isPlaying || now.seeking) return;
      if (now.current.id !== track.id) return;
      void startTrack(track, queue, index, position, { forceFreshResolve: true });
    }, 6000);
    audio.play()
      .then(() => {
        clearTimeout(pendingTimer);
        audio?.removeEventListener("playing", onPlaying);
        set({ isPlaying: true, status: "playing", error: null });
      })
      .catch(() => {
        // The signed CDN URL expired while the app was in the background.
        // Some mobile browsers report this as a play() rejection without an
        // element error event — recover by fully re-resolving the SAME track
        // at the same position (a genuinely fresh source, never the memoised
        // dead url) instead of silently staying paused.
        clearTimeout(pendingTimer);
        audio?.removeEventListener("playing", onPlaying);
        void startTrack(track, queue, index, position, { forceFreshResolve: true });
      });
  },

  next: (auto = false) => {
    const { queue } = get();
    if (!queue.length) return;
    const nextIndex = computeNextIndex(get(), auto);
    if (nextIndex === null) {
      set({ isPlaying: false, status: "paused", progress: 0 });
      return;
    }
    void (async () => {
      let idx = nextIndex;
      // Offline: land on the next SAVED song, skipping dimmed ones.
      if (isOffline()) {
        const playable = await firstPlayableOffset(nextIndex, 1);
        if (playable === null) {
          set({ isPlaying: false, status: "paused", error: "You're offline — no saved songs left in this queue." });
          useUi.getState().showToast("Offline — no more saved songs in this queue", "info");
          return;
        }
        idx = playable;
      }
      void startTrack(queue[idx], queue, idx);
    })();
  },

  prev: () => {
    const { queue, index } = get();
    if (!queue.length) return;
    if (audio && audio.currentTime > 3) {
      audio.currentTime = 0;
      set({ progress: 0 });
      return;
    }
    void (async () => {
      let idx = index <= 0 ? queue.length - 1 : index - 1;
      // Offline: previous SAVED song instead of a dead one.
      if (isOffline()) {
        const playable = await firstPlayableOffset(idx, -1);
        if (playable === null) {
          useUi.getState().showToast("Offline — no saved songs behind this one", "info");
          return;
        }
        idx = playable;
      }
      void startTrack(queue[idx], queue, idx);
    })();
  },

  seek: (seconds) => {
    if (!audio) return;
    const clamped = Math.max(0, Math.min(seconds, audio.duration || seconds));
    audio.currentTime = clamped;
    set({ progress: clamped, seeking: false });
  },

  setVolume: (v) => {
    const volume = Math.max(0, Math.min(1, v));
    if (audio) {
      audio.volume = volume;
      audio.muted = volume === 0;
    }
    set({ volume, muted: volume === 0 });
  },

  toggleMute: () => {
    const muted = !get().muted;
    if (audio) audio.muted = muted;
    set({ muted });
  },

  toggleShuffle: () => set({ shuffle: !get().shuffle }),
  setShuffle: (on) => set({ shuffle: on }),

  cycleRepeat: () => {
    const order: RepeatMode[] = ["off", "all", "one"];
    const current = get().repeat;
    set({ repeat: order[(order.indexOf(current) + 1) % order.length] });
  },

  addToQueue: (track) => {
    const { queue, current } = get();
    if (!current) {
      void startTrack(track, [track], 0);
      return;
    }
    set({ queue: [...queue, track] });
  },

  playNext: (track) => {
    const { queue, index, current } = get();
    if (!current) {
      void startTrack(track, [track], 0);
      return;
    }
    const next = [...queue];
    next.splice(index + 1, 0, track);
    set({ queue: next });
  },

  removeFromQueue: (index) => {
    const { queue, index: current } = get();
    if (index === current) return;
    const next = queue.filter((_, i) => i !== index);
    set({ queue: next, index: index < current ? current - 1 : current });
  },

  moveQueue: (from, to) => {
    const { queue, index: current } = get();
    if (from === to || from < 0 || to < 0 || from >= queue.length || to >= queue.length) return;
    const next = [...queue];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    let newCurrent = current;
    if (current === from) newCurrent = to;
    else if (from < current && to >= current) newCurrent = current - 1;
    else if (from > current && to <= current) newCurrent = current + 1;
    set({ queue: next, index: newCurrent });
  },

  clearQueue: () => {
    const { current } = get();
    set({ queue: current ? [current] : [], index: 0 });
  },

  saveQueueAsTracks: () => get().queue,

  setExpanded: (expanded) => set({ expanded }),
  setPanelTab: (panelTab) => set({ panelTab }),
  setSeeking: (seeking) => set({ seeking }),
  setLyrics: (lyrics) => set({ lyrics }),
}));

// Debug handle for headless probes and support diagnostics.
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__lenzoPlayer = usePlayerStore;
}

function reorder(tracks: Track[], startIndex: number): Track[] {
  const indices = orderedIndices(tracks.length, startIndex);
  return indices.map((i) => tracks[i]);
}
