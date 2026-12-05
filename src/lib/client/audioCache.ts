"use client";

/**
 * Device audio cache stats — the service worker stores played and
 * downloaded songs on THIS device (Cache Storage, audio-cache-v1,
 * keys under /__audio__/<trackId>). Nothing is uploaded anywhere.
 */

const AUDIO_CACHE = "audio-cache-v2";
const AUDIO_KEY_PREFIX = "/__audio__/";

export interface AudioCacheStats {
  /** Number of songs stored on this device. */
  songs: number;
  /** Total bytes of stored audio (from content-length, blob fallback). */
  bytes: number;
}

export async function getAudioCacheStats(): Promise<AudioCacheStats> {
  const empty = { songs: 0, bytes: 0 };
  if (typeof caches === "undefined") return empty;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    let songs = 0;
    let bytes = 0;
    for (const key of keys) {
      if (!new URL(key.url).pathname.startsWith(AUDIO_KEY_PREFIX)) continue;
      songs++;
      const res = await cache.match(key);
      if (!res) continue;
      const len = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(len) && len > 0) bytes += len;
      else bytes += (await res.blob()).size; // streamed entries without a header
    }
    return { songs, bytes };
  } catch {
    return empty;
  }
}

/** Removes every stored song from THIS device. Returns songs removed. */
export async function clearAudioCache(): Promise<number> {
  if (typeof caches === "undefined") return 0;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    let removed = 0;
    for (const key of keys) {
      if (!new URL(key.url).pathname.startsWith(AUDIO_KEY_PREFIX)) continue;
      if (await cache.delete(key)) removed++;
    }
    forgetAllCachedTrackMeta();
    return removed;
  } catch {
    return 0;
  }
}

/* ============================================================
   PER-SONG CACHE MANAGEMENT
   A wrong resolve used to stick: retapping played the same
   cached audio. These helpers list individual entries, delete
   one song, and remember human names (title/artist) for each
   cached track id in localStorage.
   ============================================================ */

interface CachedTrackMeta {
  title?: string;
  artist?: string;
}

const META_STORAGE_KEY = "lenzo-cache-meta";

function readCacheMeta(): Record<string, CachedTrackMeta> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, CachedTrackMeta>) : {};
  } catch {
    return {};
  }
}

function writeCacheMeta(meta: Record<string, CachedTrackMeta>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // quota or private mode — names are a nicety, not load-bearing
  }
}

/** Remember the display name for a track that was stored on this device. */
export function rememberCachedTrackMeta(track: { id: string; title: string; artist: string }): void {
  if (!track?.id) return;
  const meta = readCacheMeta();
  meta[track.id] = { title: track.title, artist: track.artist };
  writeCacheMeta(meta);
}

/** Drop the display name for one track. */
export function forgetCachedTrackMeta(trackId: string): void {
  if (!trackId) return;
  const meta = readCacheMeta();
  if (!(trackId in meta)) return;
  delete meta[trackId];
  writeCacheMeta(meta);
}

/** Drop every display name (used by Clear all). */
export function forgetAllCachedTrackMeta(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(META_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export interface AudioCacheEntry {
  trackId: string;
  bytes: number;
  title?: string;
  artist?: string;
}

/** Cache keys carry a quality suffix (/__audio__/<tid>__q256) — strip it. */
function trackIdFromKey(pathname: string): string {
  const raw = decodeURIComponent(pathname.slice(AUDIO_KEY_PREFIX.length));
  return raw.replace(/__q\d+$/, "");
}

/** Every song stored on THIS device, with per-song sizes and names. Quality variants of the same song merge into one row. */
export async function listAudioCacheEntries(): Promise<AudioCacheEntry[]> {
  if (typeof caches === "undefined") return [];
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    const meta = readCacheMeta();
    const byId = new Map<string, AudioCacheEntry>();
    for (const key of keys) {
      const url = new URL(key.url);
      if (!url.pathname.startsWith(AUDIO_KEY_PREFIX)) continue;
      const trackId = trackIdFromKey(url.pathname);
      let bytes = 0;
      const res = await cache.match(key);
      if (res) {
        const len = Number(res.headers.get("content-length") ?? "");
        if (Number.isFinite(len) && len > 0) bytes = len;
        else bytes = (await res.blob()).size;
      }
      const existing = byId.get(trackId);
      if (existing) {
        existing.bytes += bytes;
        continue;
      }
      const m = meta[trackId];
      byId.set(trackId, { trackId, bytes, title: m?.title, artist: m?.artist });
    }
    const entries = [...byId.values()];
    entries.sort((a, b) => {
      const an = a.title || a.trackId;
      const bn = b.title || b.trackId;
      return an.localeCompare(bn);
    });
    return entries;
  } catch {
    return [];
  }
}

/** Delete ONE song from this device — every stored quality of it. Returns true when an entry was removed. */
export async function deleteAudioCacheEntry(trackId: string): Promise<boolean> {
  if (typeof caches === "undefined" || !trackId) return false;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const prefix = `${AUDIO_KEY_PREFIX}${encodeURIComponent(trackId)}`;
    let removed = false;
    for (const key of await cache.keys()) {
      const url = new URL(key.url);
      if (!url.pathname.startsWith(prefix)) continue;
      if (await cache.delete(key)) removed = true;
    }
    forgetCachedTrackMeta(trackId);
    return removed;
  } catch {
    return false;
  }
}

/** True when this device already holds the song's full audio (any quality). */
export async function hasCachedAudio(trackId: string): Promise<boolean> {
  if (typeof caches === "undefined" || !trackId) return false;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const prefix = `${AUDIO_KEY_PREFIX}${encodeURIComponent(trackId)}`;
    for (const key of await cache.keys()) {
      if (new URL(key.url).pathname.startsWith(prefix)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / 1024 / 1024;
  if (mb < 1) return `${Math.round(bytes / 1024)} KB`;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
