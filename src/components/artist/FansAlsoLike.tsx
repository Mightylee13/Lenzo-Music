"use client";

import Link from "next/link";
import { BadgeCheck } from "lucide-react";
import Artwork from "@/components/ui/Artwork";
import type { Artist } from "@/types";

/** Circular "Fans also like" row — real avatars only, verification badge when known. */
export default function FansAlsoLike({ related }: { related: Artist[] }) {
  if (related.length === 0) return null;
  return (
    <section>
      <h2 className="mb-3 text-lg font-bold text-ink">Fans Also Like</h2>
      <div className="hide-scrollbar -mx-1 flex gap-4 overflow-x-auto px-1 pb-1">
        {related.slice(0, 12).map((a) => (
          <Link key={a.id} href={`/artists/${encodeURIComponent(a.id)}`} className="w-16 shrink-0 text-center md:w-20">
            <div className="relative">
              <Artwork
                src={a.image}
                seed={a.id}
                label={a.name}
                alt={a.name}
                className="aspect-square w-full rounded-full object-cover"
              />
              {a.verified && (
                <span className="absolute -right-0.5 bottom-0 grid size-4 place-items-center rounded-full bg-electric text-white">
                  <BadgeCheck className="size-3" />
                </span>
              )}
            </div>
            <p className="mt-1 truncate text-[11px] font-semibold text-muted">{a.name}</p>
          </Link>
        ))}
      </div>
    </section>
  );
}
