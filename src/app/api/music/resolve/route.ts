import { NextResponse } from "next/server";
import { resolveTrack } from "@/lib/api/music";
import type { Track } from "@/types";

// Converters legitimately take 5–30s to prepare a full track; Vercel's
// default function timeout is far below that (playback would fail or be
// retried endlessly). This route is exactly the slow-but-bounded path.
export const maxDuration = 60;

/**
 * POST /api/music/resolve — turns a catalogue track into a directly
 * streamable audio URL. Strategy: return whatever we can play, prefer the
 * best source; when no stream exists, surface a real error (never a fake
 * success).
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as
    | { track?: Track; force?: boolean; quality?: string; failedUrl?: string }
    | null;

  if (!body?.track?.id) {
    return NextResponse.json({ error: "A track id is required" }, { status: 400 });
  }

  // Audio bitrate preference from the profile (320/256/96 kbps). Anything
  // unrecognized falls back to the 256 default on the server side too.
  const quality = body.quality === "320" || body.quality === "96" || body.quality === "64" ? body.quality : "256";

  try {
    // force invalidates THIS track's cached answer (inside resolveTrack) —
    // deliberately not a whole-cache clear: one stale song must not wipe
    // every other track's finished conversion while the converter queue is
    // already behind (that starved whole albums during an upstream blip).
    // failedUrl: the client reports the exact source that just died on it.
    // A forced re-resolve must hand back a DIFFERENT working source, never
    // the same dead url again.
    const audio = await resolveTrack(body.track, Boolean(body.force), quality, typeof body.failedUrl === "string" ? body.failedUrl : undefined);
    return NextResponse.json({ audio });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not resolve audio" },
      { status: 404 }
    );
  }
}
