// ============================================================
// STREAM PROXY with REAL Range support — forwards Range to
// range-capable upstreams and manually byte-slices the stream
// for upstreams that ignore the header (their yt1s tunnel
// workers return plain 200s, which breaks seeking).
// Ported from the Lenzo Music app (src/app/api/music/stream).
// Express-friendly: (upstreamUrl, req, res) => Promise.
// Node 18+, zero deps.
// ============================================================
import { Readable } from "node:stream";

/** Skip `start` bytes of a web stream, then emit at most `length` bytes. */
function sliceStream(body, start, length) {
  let skipped = 0;
  let sent = 0;
  const transform = new TransformStream({
    transform(chunk, controller) {
      if (length !== undefined && sent >= length) { controller.terminate(); return; }
      let piece = chunk;
      if (skipped < start) {
        const need = start - skipped;
        if (piece.length <= need) { skipped += piece.length; return; }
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

/** Parse "bytes=a-b" (open-ended "bytes=a-" allowed). Null when absent/invalid. */
export function parseRange(header) {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const end = m[2] === "" ? undefined : parseInt(m[2], 10);
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== undefined && end < start) return null;
  return { start, end };
}

/**
 * Proxy `upstreamUrl` to the client with full HTTP Range semantics.
 * - No client Range: stream 200 from byte 0 (with Accept-Ranges: bytes).
 * - Client Range + upstream supports it: pipe the upstream's own 206.
 * - Client Range + upstream ignores it (200): fetch from byte `start`
 *   via a Range request anyway; when the upstream STILL returns 200,
 *   slice the first `start` bytes off locally, then cap at the range end.
 */
export async function proxyWithRange(upstreamUrl, req, res, { contentType = "audio/mpeg" } = {}) {
  const range = parseRange(req.headers.range);

  // ---- upstream fetch (always send Range upstream when we have one) ----
  const headers = { "user-agent": "Mozilla/5.0", accept: "*/*" };
  if (range) headers.range = `bytes=${range.start}-${range.end ?? ""}`;
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, { headers, redirect: "follow" });
  } catch (err) {
    res.status(502).json({ ok: false, error: `upstream fetch failed: ${err.message}` });
    return;
  }
  if (!upstream.ok && upstream.status !== 206) {
    res.status(upstream.status === 404 ? 404 : 502).json({ ok: false, error: `upstream ${upstream.status}` });
    return;
  }

  const lenHeader = upstream.headers.get("content-length");
  const upstreamType = upstream.headers.get("content-type") || contentType;
  const upstreamSupportsRange = upstream.status === 206 || upstream.headers.get("accept-ranges") === "bytes";
  const totalLen = lenHeader ? parseInt(lenHeader, 10) : null;

  // Guard: some tunnels serve the cover image instead of audio.
  if (upstreamType.startsWith("image/")) {
    res.status(502).json({ ok: false, error: "upstream served an image, not audio" });
    return;
  }

  // ---- no client range: plain 200 passthrough ----
  if (!range) {
    res.writeHead(200, {
      "content-type": upstreamType,
      ...(totalLen ? { "content-length": String(totalLen) } : {}),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    Readable.fromWeb(upstream.body).pipe(res);
    return;
  }

  const end = range.end ?? (totalLen ? totalLen - 1 : undefined);

  // ---- upstream honored the Range: forward its 206 as-is ----
  if (upstreamSupportsRange) {
    res.writeHead(206, {
      "content-type": upstreamType,
      ...(totalLen ? { "content-length": String(totalLen) } : {}),
      "accept-ranges": "bytes",
      "content-range": upstream.headers.get("content-range") ?? `bytes ${range.start}-${end ?? "*"}/${totalLen ?? "*"}`,
      "cache-control": "no-store",
    });
    Readable.fromWeb(upstream.body).pipe(res);
    return;
  }

  // ---- upstream ignored Range (plain 200): slice locally ----
  // We requested bytes=start- but got 200: the body starts at byte 0.
  // Slice off the first `start` bytes, cap at the range end, emit a
  // synthetic 206.
  const sliceLen = end !== undefined ? end - range.start + 1 : undefined;
  res.writeHead(206, {
    "content-type": upstreamType,
    "accept-ranges": "bytes",
    "content-range": `bytes ${range.start}-${end ?? "*"}/${totalLen ? totalLen : "*"}`,
    "cache-control": "no-store",
  });
  Readable.fromWeb(sliceStream(upstream.body, range.start, sliceLen)).pipe(res);
}
