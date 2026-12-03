"use client";

import { useEffect } from "react";
import { usePlayerStore } from "@/lib/store/player";

/* ============================================================
   SERVICE WORKER BOOT — registers the device audio cache and
   manages worker updates.

   Update policy: the worker itself never skipWaiting()s on
   install, because a mid-session takeover orphans every
   in-flight response the previous worker was piping — including
   the live audio stream. Instead, THIS page promotes a waiting
   worker itself, but only while no music is playing. Updates
   therefore apply on the next app open (or the moment playback
   stops) and never cut a song off.
   ============================================================ */

export default function ServiceWorkerBoot() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    let registration: ServiceWorkerRegistration | null = null;

    const promoteIfIdle = () => {
      const playing = usePlayerStore.getState().isPlaying;
      const waiting = registration?.waiting;
      if (!playing && waiting) {
        waiting.postMessage({ type: "SKIP_WAITING" });
      }
    };

    const register = () => {
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          registration = reg;
          promoteIfIdle();
          reg.addEventListener("updatefound", promoteIfIdle);
        })
        .catch(() => {
          /* best-effort — playback still works without the cache */
        });
    };

    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });

    // The moment playback stops, an installed-but-waiting worker can
    // safely take over.
    const unsub = usePlayerStore.subscribe((state, prev) => {
      if (prev.isPlaying && !state.isPlaying) {
        setTimeout(promoteIfIdle, 1000);
      }
    });

    return () => {
      unsub();
      registration?.removeEventListener?.("updatefound", promoteIfIdle);
    };
  }, []);

  return null;
}
