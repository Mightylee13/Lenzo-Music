"use client";

import { useSyncExternalStore } from "react";

/**
 * SONG-RETENTION PREFERENCE (per device, like the audio quality setting)
 *
 * The service worker stores played songs on the device. This setting
 * controls how long they stay:
 *
 *   "on"  — songs you play are saved on this device and kept (until you
 *           clear them or the 250-song device cap evicts the oldest).
 *   "24h" — played songs are kept for 24 hours, then removed quietly by
 *           the service worker. Songs you explicitly downloaded always
 *           stay — the cache never breaks your library.
 *
 * The choice lives in localStorage and is forwarded to the service worker
 * (which owns the cache) on boot and on every change.
 */

export type CacheMode = "on" | "24h";

const STORAGE_KEY = "lenzo-cache-mode";
const DEFAULT_MODE: CacheMode = "24h";

function load(): CacheMode {
  if (typeof localStorage === "undefined") return DEFAULT_MODE;
  try {
    return localStorage.getItem(STORAGE_KEY) === "on" ? "on" : DEFAULT_MODE;
  } catch {
    return DEFAULT_MODE;
  }
}

let current: CacheMode = DEFAULT_MODE;
let hydrated = false;

const listeners = new Set<() => void>();

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  current = load();
}

export function getCacheMode(): CacheMode {
  ensureHydrated();
  return current;
}

export function setCacheMode(mode: CacheMode): void {
  ensureHydrated();
  if (mode === current) return;
  current = mode;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch { /* private mode — session-only */ }
  // The service worker may not be running: it picks the mode up from this
  // event when the page (re)connects, and live via the message below.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("lenzo-cache-mode-changed"));
    if (navigator.serviceWorker?.controller) {
      void pushCacheModeToWorker();
    }
  }
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React hook for UI toggles. */
export function useCacheMode(): CacheMode {
  return useSyncExternalStore(subscribe, getCacheMode, () => DEFAULT_MODE);
}

/** Ids of songs exempt from the 24h purge (explicit downloads). */
function downloadedIds(): string[] {
  try {
    // The session store hydrates from the server/local cache; read it
    // through the hook-free global to avoid an import cycle.
    const w = window as unknown as { __lenzoDownloadIds?: string[] };
    return Array.isArray(w.__lenzoDownloadIds) ? w.__lenzoDownloadIds : [];
  } catch {
    return [];
  }
}

/**
 * Forward mode + exempt ids to the service worker. Called by
 * ServiceWorkerBoot on connect and by setCacheMode on change. The boot
 * component publishes the downloaded ids on window.__lenzoDownloadIds.
 */
export async function pushCacheModeToWorker(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.ready;
    reg?.active?.postMessage({ type: "CACHE_MODE", mode: getCacheMode(), keep: downloadedIds() });
  } catch {
    /* no worker — nothing to retain */
  }
}
