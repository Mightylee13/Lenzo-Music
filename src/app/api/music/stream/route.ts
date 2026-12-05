import { NextResponse } from "next/server";
import { resolveTrack } from "@/lib/api/music";
import { isSoundCloudSet } from "@/lib/api/normalizers";
import { engineYtAudio, markYtStreamDead } from "@/lib/server/spotifyEngine";
import type { Track } from "@/types";

// The stream proxies a full song through this function for as long as the
// browser keeps downloading it. When the function hits its duration cap it
// is killed mid-response: the element's buffer runs dry a minute or two
// later and the song stops — on slow connections right around the time the
// user navigates somewhere (page fetches drain the same thin pipe). 300 s
// (Vercel Fluid cap on this plan) covers even the slowest full-song
// streams; the client watchdog re-kicks anything that still dies.
export const maxDuration = 300;

/* ============================================================
   AUDIO STREAM PROXY
   Some converter CDNs (e.g. the ytmp3 host) serve MP3s WITHOUT
   Range support (plain HTTP 200). An <audio> element cannot seek
   cleanly in such a stream — dragging forward snaps playback
   back toward the start. This proxy adds real range support:
   it forwards Range to range-capable upstreams, and manually
   slices the byte stream for those that ignore the header.
   ============================================================ */

/** Hosts the resolver may produce — no open relay. */
const ALLOWED_HOSTS = [
  "api.theresav.eu",
  "spotidown.app",
  "dlapi.app",
  "googlevideo.com",
  "soundcloud.cloud",
  "sndcdn.com",
  "lenzo-api-860w.onrender.com",
];

function hostAllowed(hostname: string): boolean {
  return ALLOWED_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

/** Skip `start` bytes, then emit at most `length` bytes (when finite). */
function sliceStream(
  body: ReadableStream<Uint8Array>,
  start: number,
  length: number | undefined,
): ReadableStream<Uint8Array> {
  let skipped = 0;
  let sent = 0;
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (length !== undefined && sent >= length) {
        controller.terminate();
        return;
      }
      let piece = chunk;
      if (skipped < start) {
        const need = start - skipped;
        if (piece.length <= need) {
          skipped += piece.length;
          return;
        }
        piece = piece.subarray(need);
        skipped = start;
      }
      if (length !== undefined && piece.length > length - sent) {
        piece = piece.subarray(0, length - sent);
      }
      sent += piece.length;
      controller.enqueue(piece);
      if (length !== undefined && sent >= length) controller.terminate();
    },
  });
  return body.pipeThrough(transform);
}

/**
 * THE iOS PWA CONTROL-CENTER RESCUE.
 * On iPhone, <audio> requests can bypass the service worker entirely, so
 * when a signed CDN url expires during a long background pause, the media
 * element re-requests the stream directly and no page JS is running to
 * fix it. The client therefore packs the track's PERMANENT provider link
 * (open.spotify.com/... or youtube.com/... — never signed, never expires)
 * into every stream request as `u` (+ title/artist for identity
 * checking). This route rebuilds the track from those params and
 * re-resolves server-side: zero client JavaScript required.
 */
async function reResolve(
  request: Request,
  trackId: string | null,
  providerUrl: string | null,
  title: string | null,
  artist: string | null,
  failedYt: string | null = null,
  durationSec: number | null = null,
): Promise<Response | null> {
  const fail = (reason: string): Response | null => {
    console.error(`[stream] rescue bailed: ${reason}`);
    return null;
  };
  if (!providerUrl) return fail("no-provider-url");
  if (isSoundCloudSet(providerUrl)) return fail("soundcloud-set");
  try {
    const track: Track = {
      id: trackId ?? "recovered",
      title: title ?? "",
      artist: artist ?? "",
      url: providerUrl,
      source: /spotify\.com/.test(providerUrl) ? "spotify" : "youtube",
      artwork: "",
      // The real catalogue duration (client-tagged `d`) keeps the resolve
      // gates armed: with duration 0 a 20s preview passes every check and
      // replaces the full song (measured on Sisi Eko during a lenzo 502
      // window — the rescue's engine pick was a clip).
      duration: durationSec && durationSec > 0 ? durationSec : 0,
    };
    const audio = await resolveTrack(track, true);
    if (!audio?.audioUrl) return fail("resolve-empty");
    // Unwrap our own proxy paths. The engine path carries `yt` (no signed
    // url behind it) — re-key the rescue params onto it and redirect; the
    // streaming instance resolves the googlevideo url itself, same-IP.
    if (audio.audioUrl.startsWith("/api/music/stream")) {
      const inner = new URL(audio.audioUrl, request.url);
      const yt = inner.searchParams.get("yt");
      // LOOP GUARD: the engine just failed for THIS video id (that is why
      // the rescue is running). Redirecting the browser back to the same
      // yt re-enters the same dead engine call — an infinite 307 chain the
      // browser surfaces as ERR_TOO_MANY_REDIRECTS after ~20s of retries.
      // Bail instead: the honest 502 lets the client's recovery ladder
      // force a resolve that names the failure and picks another source.
      if (failedYt && yt && yt === failedYt) return fail(`same-dead-yt:${yt}`);
      if (yt && YT_ID_RE.test(yt)) {
        const rebuilt = new URL("/api/music/stream", request.url);
        rebuilt.searchParams.set("yt", yt);
        if (trackId) rebuilt.searchParams.set("tid", trackId);
        if (providerUrl) rebuilt.searchParams.set("u", providerUrl);
        if (title) rebuilt.searchParams.set("t", title);
        if (artist) rebuilt.searchParams.set("a", artist);
        if (durationSec) rebuilt.searchParams.set("d", String(Math.round(durationSec)));
        return NextResponse.redirect(rebuilt, 307);
      }
      const innerUrl = inner.searchParams.get("url");
      if (!innerUrl) return fail("no-inner-url");
      const target = new URL(innerUrl);
      if (target.protocol !== "https:" || !hostAllowed(target.hostname)) return fail(`bad-target:${target.protocol}://${target.hostname}`);
      return NextResponse.redirect(new URL(rebuildStreamUrl(innerUrl, trackId, providerUrl, title, artist, durationSec), request.url), 307);
    }
    // A direct (non-proxied) audio url — redirect to it through the proxy.
    const target = new URL(audio.audioUrl);
    if (target.protocol !== "https:" || !hostAllowed(target.hostname)) return fail(`bad-target:${target.protocol}://${target.hostname}`);
    // LOOP GUARD (direct form): never redirect a `url=` request back to the
    // exact same url it already failed on.
    const redirected = new URL(rebuildStreamUrl(audio.audioUrl, trackId, providerUrl, title, artist, durationSec), request.url);
    const incomingUrlParam = new URL(request.url).searchParams.get("url");
    if (incomingUrlParam && incomingUrlParam === audio.audioUrl) return fail("same-dead-url");
    return NextResponse.redirect(redirected, 307);
  } catch (err) {
    return fail(`resolve-failed:${err instanceof Error ? err.message : "unknown"}`);
  }
}

/** Stream URL for a freshly resolved source, keeping the recovery params. */
function rebuildStreamUrl(
  audioUrl: string,
  trackId: string | null,
  providerUrl: string | null,
  title: string | null,
  artist: string | null,
  durationSec: number | null = null,
): string {
  const params = new URLSearchParams({ url: audioUrl });
  if (trackId) params.set("tid", trackId);
  if (providerUrl) params.set("u", providerUrl);
  if (title) params.set("t", title);
  if (artist) params.set("a", artist);
  if (durationSec && durationSec > 0) params.set("d", String(Math.round(durationSec)));
  return `/api/music/stream?${params.toString()}`;
}

/** The engine's playback hand-off is a video id, never a googlevideo url. */
const YT_ID_RE = /^[A-Za-z0-9_-]{8,16}$/;

export async function GET(request: Request) {
  const searchParams = new URL(request.url).searchParams;
  const trackId = searchParams.get("tid");
  const providerUrl = searchParams.get("u");
  const title = searchParams.get("t");
  const artist = searchParams.get("a");
  const rawTarget = searchParams.get("url");
  const dRaw = Number(searchParams.get("d"));
  const durationSec = Number.isFinite(dRaw) && dRaw > 0 ? dRaw : null;
  let parsed: URL | null = null;

  const ytId = searchParams.get("yt");
  let engineTrusted = false;
  if (ytId) {
    if (!YT_ID_RE.test(ytId)) {
      return NextResponse.json({ error: "Invalid engine playback token" }, { status: 403 });
    }
    // SAME-IP RESOLUTION: the youtubei player call happens HERE, in the
    // streaming instance, so the googlevideo url it returns is bound to
    // the same egress IP that pipes the bytes (cross-IP fetches are
    // rejected by Google — verified live). Cached per instance for 25min.
    // When Google bot-blocks our IP, engineYtAudio falls back to trusted
    // public instance proxies (engine-validated video id, their IP) —
    // those URLs are engine-trusted and skip the static allow-list.
    const audio = (await engineYtAudio(ytId)) ?? (await engineYtAudio(ytId, true));
    if (!audio) {
      // Re-resolve through the track registry / provider link instead —
      // naming the dead video id so the rescue can never bounce the
      // browser back to the same failed yt (redirect loop).
      const recovered = await reResolve(request, trackId, providerUrl, title, artist, ytId, durationSec);
      if (recovered) return recovered;
      return NextResponse.json({ error: "No clear audio available for this track" }, { status: 502 });
    }
    parsed = new URL(audio.url);
    if (parsed.protocol !== "https:") parsed = null;
    engineTrusted = parsed !== null;
  } else if (rawTarget) {
    try {
      parsed = new URL(rawTarget);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || parsed.protocol !== "https:" || (!hostAllowed(parsed.hostname) && !engineTrusted)) {
    // Either an iOS media request touched only `tid` (SW bypassed), or the
    // url param is broken. Re-resolve from the permanent provider link.
    const recovered = await reResolve(request, trackId, providerUrl, title, artist, null, durationSec);
    if (recovered) return recovered;
    return NextResponse.json({ error: "A valid allow-listed audio url is required" }, { status: 403 });
  }

  const rangeHeader = request.headers.get("range");
  // Bounded CONNECT: a dead upstream that HANGS (lenzo tunnels killed
  // mid-life sometimes never answer) must not hold this response open
  // forever — the element would sit silent with no error to recover from
  // (the exact "tapped again and it never played" stall). Abort only the
  // header wait; once headers arrive the body streams unbounded.
  const fetchUpstream = (target: URL): Promise<Response> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    return fetch(target.toString(), {
      headers: rangeHeader ? { Range: rangeHeader } : undefined,
      cache: "no-store",
      signal: ctl.signal,
    }).finally(() => clearTimeout(timer));
  };

  let upstream: Response | null = null;
  try {
    upstream = await fetchUpstream(parsed);
  } catch {
    upstream = null;
  }
  // A yt-backed url that just failed may only need FRESH signed params —
  // googlevideo links expire mid-life while the video itself is still
  // fine. Force one re-mint for the SAME id before abandoning the video:
  // re-resolving instead cannot heal this (the engine's pick memo hands
  // back the same id, the failedYt guard bails, an expiry becomes a hard
  // failure), and skipping the guard loops on the dead url forever.
  if ((!upstream || !upstream.ok || !upstream.body) && ytId) {
    const fresh = await engineYtAudio(ytId, true);
    if (fresh && fresh.url.startsWith("https://")) {
      try {
        upstream = await fetchUpstream(new URL(fresh.url));
      } catch {
        upstream = null;
      }
    }
  }
  if (!upstream || !upstream.ok && upstream.status !== 206 || !upstream.body) {
    // This video's audio just failed twice (memo url + forced re-mint).
    // Mark it so the engine's picker, the rescue re-pick and the client's
    // recovery resolve all skip it for a few minutes instead of handing it
    // back — that repetition was the "loads 3 times, never plays" churn.
    if (ytId) markYtStreamDead(ytId);
    // Last resort: re-resolve through the track registry / provider link.
    // Naming the dead video id (yt path) keeps the rescue from bouncing the
    // browser back to the same failed yt — the 307-loop guard in reResolve
    // turns that into an honest 502 the client's recovery ladder handles.
    const recovered = await reResolve(request, trackId, providerUrl, title, artist, ytId, durationSec);
    if (recovered) return recovered;
    return NextResponse.json({ error: "Upstream audio unavailable" }, { status: 502 });
  }

  const headers = new Headers({
    "Content-Type": upstream.headers.get("content-type") ?? "audio/mpeg",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  });

  const upstreamHonoursRange = upstream.status === 206 && upstream.headers.has("content-range");

  if (rangeHeader && upstreamHonoursRange) {
    // Pass the upstream's range answer straight through.
    headers.set("Content-Range", upstream.headers.get("content-range") as string);
    const len = upstream.headers.get("content-length");
    if (len) headers.set("Content-Length", len);
    return new Response(upstream.body, { status: 206, headers });
  }

  if (rangeHeader) {
    // Upstream ignored Range (returned 200 full body) — slice it ourselves.
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? parseInt(m[2], 10) : undefined;

    const total = upstream.headers.get("content-length");
    const lastByte = end !== undefined ? end : total ? parseInt(total, 10) - 1 : undefined;
    const length = lastByte !== undefined ? lastByte - start + 1 : undefined;

    if (total) headers.set("Content-Range", `bytes ${start}-${lastByte ?? "*"}/${total}`);
    else headers.set("Content-Range", `bytes ${start}-${lastByte ?? "*"}/*`);
    if (lastByte !== undefined) headers.set("Content-Length", String(length));

    return new Response(sliceStream(upstream.body, start, length), { status: 206, headers });
  }

  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  return new Response(upstream.body, { status: 200, headers });
}
