"use client";

import { useEffect } from "react";
import { usePlayerStore } from "@/lib/store/player";
import { useSession } from "@/lib/store/session";
import { pushCacheModeToWorker } from "@/lib/client/cachePref";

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
      const s = usePlayerStore.getState();
      const waiting = registration?.waiting;
      if (!waiting) return;
      // NEVER swap workers while the player is doing anything with a
      // stream: the new worker kills every fetch the old one was piping,
      // including the live audio request — a swap mid-resolve or
      // mid-recovery is exactly the "played, then paused forever" bug.
      if (s.status === "resolving" || s.seeking) return;
      if (s.isPlaying) return;
      const a = document.querySelector("audio") as HTMLAudioElement | null;
      if (a && a.src) {
        if (!a.paused) return; // element active even if the store lagged
        // Paused but still re-buffering (stall auto-resume in flight):
        // the pending play() depends on this worker's fetch.
        if (a.readyState < 3 && !a.ended) return;
      }
      waiting.postMessage({ type: "SKIP_WAITING" });
    };

    const register = () => {
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          registration = reg;
          promoteIfIdle();
          reg.addEventListener("updatefound", promoteIfIdle);
          // Hand the worker the retention preference (24h vs saved) and
          // the exempt download ids. Re-sent on every (re)connect — the
          // worker forgets its memory whenever the browser stops it.
          const syncCacheMode = () => {
            const w = window as unknown as { __lenzoDownloadIds?: string[] };
            w.__lenzoDownloadIds = useSession.getState().library.downloads.map((t) => t.id);
            void pushCacheModeToWorker();
          };
          syncCacheMode();
          navigator.serviceWorker.addEventListener("controllerchange", syncCacheMode);
          window.addEventListener("lenzo-cache-mode-changed", syncCacheMode);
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

    // iOS PWA resume: a resumed instance can come back running an old
    // bundle with a worker already waiting. Re-check on every return to
    // the foreground (and when the tab regains focus) — never mid-song.
    const onVisible = () => {
      if (document.visibilityState === "visible") setTimeout(promoteIfIdle, 800);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    return () => {
      unsub();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      registration?.removeEventListener?.("updatefound", promoteIfIdle);
    };
  }, []);

  return null;
}
