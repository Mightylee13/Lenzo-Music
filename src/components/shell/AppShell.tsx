"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { PanelRightClose, PanelRightOpen } from "lucide-react";
import AudioEngine from "@/components/shell/AudioEngine";
import Sidebar from "@/components/shell/Sidebar";
import BottomPlayer from "@/components/shell/BottomPlayer";
import { MiniPlayer, BottomNav } from "@/components/shell/MobileDock";
import FullPlayer from "@/components/shell/FullPlayer";
import RightPanel from "@/components/shell/RightPanel";
import { useSession } from "@/lib/store/session";
import { useUi } from "@/lib/store/ui";

/* ============================================================
   APP SHELL — sidebar + scrolling main + right panel (desktop),
   bottom player everywhere, mini player + dock on mobile.
   Playback state survives navigation because this shell never
   unmounts.
   ============================================================ */

export default function AppShell({ children }: { children: React.ReactNode }) {
  const bootstrap = useSession((s) => s.bootstrap);
  const ready = useSession((s) => s.ready);
  const pathname = usePathname();
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useScrollRestoration(mainRef, pathname);

  useLinkWarmup();

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-bg">
      <AudioEngine />

      <div className="flex min-h-0 flex-1">
        <SidebarBridge />

        {/* Main column */}
        <div className="relative flex min-w-0 flex-1 flex-col">
          {/* Scroll container */}
          <main ref={mainRef} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
            {/* Top padding includes the iPhone status-bar (clock) area in
                standalone PWA mode — otherwise controls hide under it.
                Keyed by route so the slide-up replays on every navigation. */}
            <div key={pathname} className="animate-slide-up mx-auto w-full max-w-[1400px] px-4 pb-40 pt-[calc(1rem+env(safe-area-inset-top))] md:px-6 md:pb-8 md:pt-6">{children}</div>
          </main>

          {/* Desktop right-panel toggle floats at the panel edge */}
          <RightPanelToggle />
        </div>

        <RightPanelBridge />
      </div>

      <BottomPlayer />
      <MiniPlayer />
      <BottomNav />
      <FullPlayer />
      <Toast />
      {!ready && <BootVeil />}
    </div>
  );
}

/* Wires zustand state into plain props so the shell re-renders
   only when the visible pieces change. */
function SidebarBridge() {
  const collapsed = useUi((s) => s.sidebarCollapsed);
  return <Sidebar collapsed={collapsed} />;
}

/**
 * Scroll restoration for the app's <main> overflow container (Next's own
 * restoration only covers window scroll). Each path's offset is remembered
 * when the user leaves it; a popstate (browser back/forward or a Link to
 * the previous entry) restores it — so artist → album → back lands the
 * user exactly where they were, without reloading or losing their place.
 * A forward navigation still opens at the top. Restoration retries for a
 * beat because the returning page paints from cache and grows to height
 * asynchronously; it gives up the moment the user scrolls themselves.
 */
function useScrollRestoration(mainRef: React.RefObject<HTMLElement | null>, pathname: string) {
  const memory = useRef(new Map<string, number>());
  const lastPath = useRef<string | null>(null);
  const poppedAt = useRef(0);

  useEffect(() => {
    const onPop = () => {
      poppedAt.current = Date.now();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const prev = lastPath.current;
    lastPath.current = pathname;
    if (prev && prev !== pathname) memory.current.set(prev, main.scrollTop);

    const isBackForward = Date.now() - poppedAt.current < 250;
    if (!isBackForward || !memory.current.has(pathname)) {
      main.scrollTo({ top: 0 });
      return;
    }
    const target = memory.current.get(pathname) ?? 0;
    let attempts = 0;
    let lastSet = -1;
    const restore = () => {
      attempts += 1;
      if (attempts > 8) return;
      if (Math.abs(main.scrollTop - target) < 4) return;
      if (lastSet >= 0 && Math.abs(main.scrollTop - lastSet) > 4) return; // user took over
      main.scrollTo({ top: target });
      lastSet = main.scrollTop;
      setTimeout(restore, 90);
    };
    restore();
  }, [pathname, mainRef]);
}

/**
 * Warms artist/album data on touch/hover, before the tap commits. The
 * payloads are cached server-side for 5 minutes, so this request usually
 * IS the navigation's data fetch — the page that opens renders from a hot
 * cache instead of waiting a full lenzo+engine round-trip on mobile data.
 */
function useLinkWarmup() {
  useEffect(() => {
    let last = "";
    let lastAt = 0;
    const warm = (target: EventTarget | null) => {
      const a = (target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      const href = a?.getAttribute("href") ?? "";
      const m = /^\/(artists|albums)\/([^/?#]+)/.exec(href);
      if (!m) return;
      const api = `/api/music/${m[1] === "artists" ? "artist" : "album"}/${m[2]}`;
      if (api === last && Date.now() - lastAt < 120_000) return; // server cache is 5min; re-warm after 2
      last = api;
      lastAt = Date.now();
      void fetch(api, { priority: "low" } as RequestInit).catch(() => undefined);
    };
    const onTouch = (e: TouchEvent) => warm(e.target);
    const onMouse = (e: MouseEvent) => warm(e.target);
    window.addEventListener("touchstart", onTouch, { passive: true });
    window.addEventListener("mouseover", onMouse, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouch);
      window.removeEventListener("mouseover", onMouse);
    };
  }, []);
}

function RightPanelBridge() {
  const visible = useUi((s) => s.rightPanelVisible);
  return visible ? <RightPanel /> : null;
}

function RightPanelToggle() {
  const visible = useUi((s) => s.rightPanelVisible);
  return (
    <button
      type="button"
      aria-label="Toggle now-playing panel"
      onClick={() => useUi.getState().toggleRightPanel()}
      className="absolute right-4 top-4 z-30 hidden size-9 place-items-center rounded-full glass text-muted shadow-lg hover:text-ink xl:grid"
    >
      {visible ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
    </button>
  );
}

/** Tiny splash until the session check resolves — prevents auth flicker. */
function BootVeil() {
  return (
    <div className="fixed inset-0 z-[100] grid place-items-center bg-bg" aria-hidden>
      <span className="size-8 animate-spin rounded-full border-2 border-brand border-b-transparent" />
    </div>
  );
}

/* ------------------------------------------------------------------ */

function Toast() {
  const toast = useUi((s) => s.toast);
  if (!toast) return null;
  return (
    <div
      role="status"
      className={`fixed bottom-[140px] left-1/2 z-[96] -translate-x-1/2 rounded-pill px-4 py-2.5 text-sm font-semibold shadow-xl shadow-black/50 md:bottom-24 ${
        toast.tone === "error"
          ? "bg-danger text-white"
          : toast.tone === "success"
            ? "bg-success text-bg"
            : "glass-strong border border-white/10 text-ink"
      }`}
    >
      {toast.message}
    </div>
  );
}
