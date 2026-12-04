import { NextResponse } from "next/server";
import { lenzoSearchSuggest } from "@/lib/api/lenzoApi";

/* ============================================================
   ONBOARDING ARTISTS — the pick-your-artists grid. A curated,
   REAL name list (Nigerian lead, then African, then a few
   global) resolved to live Spotify artist cards through lenzo's
   search-suggest, so every tile carries the artist's true id
   and image — nothing invented. Resolved once, cached hard.
   ============================================================ */

export const revalidate = 0;

/** Nigerian lead — the home crowd first. */
const NIGERIAN = [
  "Burna Boy", "Wizkid", "Davido", "Asake", "Rema", "Ayra Starr", "Tems",
  "Fireboy DML", "Olamide", "Kizz Daniel", "Zinoleesky", "Ruger", "BNXN",
  "Omah Lay", "Joeboy", "CKay", "Patoranking", "Tiwa Savage", "Yemi Alade",
  "Phyno", "Flavour", "Mayorkun", "Seyi Vibez", "Bella Shmurda",
  "Shallipopi", "Odumodublvck", "Adekunle Gold", "Simi", "Wande Coal",
  "Timaya", "Peruzzi", "Lojay", "Fave", "Cruel Santino",
];

/** African neighbours. */
const AFRICAN = [
  "Diamond Platnumz", "Sarkodie", "Black Coffee", "Kabza De Small",
  "Fally Ipupa", "Master KG", "Nasty C", "Stonebwoy",
];

/** A few global anchors. */
const GLOBAL = [
  "Drake", "The Weeknd", "Travis Scott", "Dua Lipa", "Billie Eilish", "Ed Sheeran",
];

interface OnboardArtist {
  id: string;
  name: string;
  image: string;
}

interface ResolverState {
  at: number;
  promise: Promise<OnboardArtist[]>;
}

let cached: ResolverState | null = null;
const CACHE_TTL_MS = 24 * 60 * 60_000;

/** Resolve one name to its real Spotify artist card (id + image). */
async function resolveName(name: string): Promise<OnboardArtist | null> {
  try {
    const suggestions = await lenzoSearchSuggest(name);
    const hit = suggestions.find((s) => s.type === "artist" && s.id);
    if (!hit?.id) return null;
    return { id: hit.id, name: hit.text, image: hit.image ?? "" };
  } catch {
    return null;
  }
}

/** Resolve the whole board, small concurrency so lenzo isn't hammered. */
async function resolveBoard(): Promise<OnboardArtist[]> {
  const names = [...NIGERIAN, ...AFRICAN, ...GLOBAL];
  const out: OnboardArtist[] = [];
  const seen = new Set<string>();
  const CONCURRENCY = 6;
  let cursor = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < names.length) {
      const name = names[cursor++];
      const artist = await resolveName(name);
      if (artist && !seen.has(artist.id)) {
        seen.add(artist.id);
        out.push(artist);
      }
    }
  });
  await Promise.all(workers);
  return out;
}

export async function GET() {
  try {
    if (!cached || Date.now() - cached.at > CACHE_TTL_MS) {
      const promise = resolveBoard();
      cached = { at: Date.now(), promise };
      // A failed board must not poison the cache for a day.
      promise
        .then((list) => {
          if (list.length === 0) cached = null;
        })
        .catch(() => {
          cached = null;
        });
    }
    const list = await cached.promise;
    if (list.length === 0) {
      return NextResponse.json({ error: "Artist board unavailable" }, { status: 502 });
    }
    return NextResponse.json(
      { artists: list },
      { headers: { "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400" } },
    );
  } catch {
    return NextResponse.json({ error: "Artist board unavailable" }, { status: 502 });
  }
}
