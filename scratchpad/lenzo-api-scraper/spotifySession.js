// ============================================================
// SPOTIFY SESSION — anonymous web-player auth for api-partner
// pathfinder queries. Ported verbatim from the Lenzo Music
// engine (engine/server.js) — the part that keeps working when
// wrapper sites (spotmp3.net etc.) break.
//
//   1. TOTP (HMAC-SHA1, 30s window) -> open.spotify.com/api/token
//   2. clienttoken.spotify.com granted token
//   3. persisted-query sha256 discovery from the live web-player bundle
//
// Node 18+, zero dependencies (global fetch + crypto).
// ============================================================
import crypto from "node:crypto";

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0";
export const SECRET = "376136387538459893883312310911992847112448894410210511297108";
export const TOTP_VERSION = 61;
export const APP_VERSION = "1.2.92.50.g97692e81";
export const FALLBACK_HASHES = [
  "eff59fa0a3d026b88b56fddbcf4bdfa16a186b8175a5c1a358c072e053c2e5b0",
  "21b3fe49546912ba782db5c47e9ef5a7dbd20329520ba0c7d0fcfadee671d24e",
];

export const BASE = {
  referer: "https://open.spotify.com/",
  origin: "https://open.spotify.com",
  "user-agent": UA,
  "accept-language": "en",
};

/** fetch with a hard timeout — every upstream call below uses this. */
export async function tf(url, init = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); } finally { clearTimeout(t); }
}

const S = { token: null, clientToken: null, expires: 0, discoveredHash: null };

/** 6-digit TOTP from the shared web-player secret. */
function totp(tsms) {
  const counter = Math.floor(tsms / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", Buffer.from(SECRET, "utf8")).update(buf).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, "0");
}

/** Anonymous session (Bearer + client-token), cached ~50min. */
export async function getAuth(force = false) {
  if (!force && S.token && Date.now() < S.expires - 60000) return S;
  const now = Date.now();
  const params = new URLSearchParams({
    reason: "init", productType: "web-player",
    totp: totp(now), totpServer: totp(now), totpVer: String(TOTP_VERSION),
  });
  const token = await (await tf(`https://open.spotify.com/api/token?${params}`, { headers: BASE }, 10000)).json();
  if (!token?.accessToken) throw new Error("Spotify token request failed");
  const client = await (await tf("https://clienttoken.spotify.com/v1/clienttoken", {
    method: "POST",
    headers: { ...BASE, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_data: {
        client_version: APP_VERSION, client_id: token.clientId,
        js_sdk_data: { device_brand: "unknown", device_model: "unknown", os: "windows", os_version: "NT 10.0", device_id: crypto.randomUUID(), device_type: "computer" },
      },
    }),
  }, 10000)).json();
  if (!client?.granted_token?.token) throw new Error("Spotify client token failed");
  S.token = token.accessToken;
  S.clientToken = client.granted_token.token;
  S.expires = token.accessTokenExpirationTimestampMs || now + 3000000;
  return S;
}

/**
 * Pull the CURRENT searchDesktop persisted-query hash out of the live
 * web-player bundle. Runs once per process; result cached forever (a
 * stale hash only matters when the fallbacks below all fail first).
 */
export async function discoverHash() {
  if (S.discoveredHash !== null) return S.discoveredHash || null;
  S.discoveredHash = "";
  try {
    const html = await (await tf("https://open.spotify.com/", { headers: { "user-agent": UA } }, 10000)).text();
    const mainUrl = (html.match(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/) || [])[0];
    if (!mainUrl) return null;
    const mainJs = await (await tf(mainUrl, { headers: { "user-agent": UA, referer: "https://open.spotify.com/" } }, 10000)).text();
    const candidates = [...new Set([...mainJs.matchAll(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/[\w.\-]*search[\w.\-]*\.js/g)].map((x) => x[0]))];
    for (const url of candidates) {
      const chunk = await (await tf(url, { headers: { "user-agent": UA, referer: "https://open.spotify.com/" } }, 10000)).text();
      const hash = (chunk.match(/"searchDesktop","query","([a-f0-9]{64})"/) || [])[1];
      if (hash) { S.discoveredHash = hash; break; }
    }
  } catch { S.discoveredHash = ""; }
  return S.discoveredHash || null;
}
