"use client";

import { useSyncExternalStore } from "react";

/**
 * AUDIO QUALITY PREFERENCE
 *
 * Lenzo's stream endpoint serves the same track at different MP3 bitrates
 * (quality=320|256|96|64 — each cached separately on their server). The
 * app exposes three levels; 256 kbps is the default because 320 doubles
 * the data per song for a difference most phone speakers can't hear.
 *
 * The choice is stored in localStorage and read by the player at resolve
 * time; songs already playing keep their current stream until the next
 * one starts. The service worker keys the device cache per quality, so a
 * cached 256 file never masks a switch to 96.
 */

export type AudioQuality = "320" | "256" | "96";

const STORAGE_KEY = "lenzo-audio-quality";
const DEFAULT_QUALITY: AudioQuality = "256";

export const QUALITY_OPTIONS: Array<{ value: AudioQuality; label: string; hint: string }> = [
  { value: "320", label: "High", hint: "320 kbps · best sound, most data" },
  { value: "256", label: "Mid", hint: "256 kbps · recommended" },
  { value: "96", label: "Low", hint: "96 kbps · saves data" },
];

export const AUDIO_QUALITIES: AudioQuality[] = ["320", "256", "96"];

function load(): AudioQuality {
  if (typeof localStorage === "undefined") return DEFAULT_QUALITY;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === "320" || raw === "96" ? raw : DEFAULT_QUALITY;
  } catch {
    return DEFAULT_QUALITY;
  }
}

let current: AudioQuality = DEFAULT_QUALITY;
let hydrated = false;

const listeners = new Set<() => void>();

function ensureHydrated(): void {
  if (!hydrated) {
    current = load();
    hydrated = true;
  }
}

export function getAudioQuality(): AudioQuality {
  ensureHydrated();
  return current;
}

export function setAudioQuality(q: AudioQuality): void {
  ensureHydrated();
  if (q === current) return;
  current = q;
  try {
    localStorage.setItem(STORAGE_KEY, q);
  } catch {
    // private mode / quota — the choice just won't survive a reload
  }
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React hook — the current quality setting. */
export function useAudioQuality(): AudioQuality {
  return useSyncExternalStore(subscribe, getAudioQuality, getAudioQuality);
}

/** Display label for a resolved quality string ("256 kbps"). */
export function qualityLabel(q: string | undefined): string {
  if (q === "320" || q === "256" || q === "96" || q === "64") return `${q} kbps`;
  return q || "MP3";
}
