/* Route-level loading boundary for the whole app group.
   Next.js only prefetches DYNAMIC routes when a loading boundary exists
   (docs: 01-app → linking-and-navigating). Without it, every <Link> tap
   fired its RSC request live on the user's connection — on a slow or
   flaky network that request could fail, and Next's fallback for a
   failed navigation is a FULL page reload, which destroyed the audio
   element and stopped the song. With this file, shells are prefetched
   and taps navigate from cache; the pages' own skeletons still handle
   their client-side data loading. */

export default function AppLoading() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center" role="status" aria-label="Loading">
      <span className="size-8 animate-spin rounded-full border-2 border-brand border-b-transparent" />
    </div>
  );
}
