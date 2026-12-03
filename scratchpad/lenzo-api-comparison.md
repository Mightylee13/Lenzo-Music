# lenzo-api-860w.onrender.com vs our stack — benchmark 2026-12-02

## RETEST after their "improvements" (same day, uptime ~19min)
- /api/spotify/search NOW RICH: album, albumType (Single/Album/EP/Compilation), releaseDate (exact), explicit, artistId+albumId (DEEZER numeric ids, NOT Spotify), totalTracks, label, genres, previewUrl (signed Deezer CDN, expiring). Speed 1.9-3.4s. CAVEATS: unmatched rows (covers) get all-null metadata (e.g. "Rush|Ayra Starr" album=None); ids are Deezer -> can't power our Spotify-id artist/album pages; still TRACKS ONLY (no albums/artists/playlists sections).
- /api/spotify/download: image/jpeg bug FIXED — byte-wise verification; all 3 tunnels (water/picanto/alakori) served audio/mpeg. Still NO Range on tunnels (200, no accept-ranges) -> seek broken on direct download URLs; their /stream is the seekable path. 5.6-6.4s.
- /api/music/playlist: title/owner/cover STILL null. Tracks fine (number,id,title,artist,album,thumbnail,duration,previewUrl,durationText). 0.6s warm.
- /api/spotify/stream: cold 6.2s, warm 0.6s, 206 + accept-ranges. Unchanged.
- artist-bio unchanged (1.3s, TheAudioDB+Deezer). No artist top-tracks/albums endpoint (ours has them).
- Same day 8-search burst: no rate limits. Render free-tier sleep risk unchanged.


## Their music endpoints (all tested live)
- /api/spotify/search (q, limit 1-50): 1.3-2.3s fresh. Rows: title, artist, album(NULL), duration string, cover, tid, spotifyUrl. NO date/explicit/preview/artistId. Results clean, real catalogue, correct artists, no spam.
- /api/spotify/stream (url): first hit 5.8-5.9s (resolve+proxy), warm 0.9s, 206 Range OK, audio/mpeg, content-range OK (8,019,591 B for Water).
- /api/spotify/download (url): 1.9-3.7s -> signed tunnel URL on yt1s-worker-*.dlsrv.online (expires). BUGS: one tunnel for Water served image/jpeg 38KB (cover, not MP3); Picanto tunnels served audio/mpeg but NO Range (HTTP 200, no content-range) -> seeking broken on direct tunnel URLs.
- /api/spotify/lyrics (title, artist): 1.5s, plain 1473 chars + synced 2270 chars (LRCLIB — same source we use).
- /api/music/artist-bio (artist, lang): 1.3s, TheAudioDB bio + Deezer stats. Real Tyla bio.
- /api/music/playlist (url, mode=info): 1.4s, 50 tracks + 30s previews; BUG: title/owner null.
- /api/search/getdl (platform, query): 1.7s, Spotify rows w/ Deezer CDN covers.
- No auth, no rate limit hit in 8-search burst (docs claim Unlimited). Upstreams: spotmp3.net, spotsaver.net, getdl.space, loader.to, LRCLIB, TheAudioDB.
- Host: Render free tier — sleeps when idle (observed uptimeSec 78 on first hit; cold start can be 30-60s+).

## Our stack same tests
- Search (prod, fresh): 1.5-5.6s typical, 9.2s worst. Rows richer: album+albumId+albumType (iTunes dates), explicit, artistId, artwork, source. searchAll merges soundcloud+youtube, suggestions, album/artist/playlist sections.
- Resolve (Water): app /api/music/resolve 5.7s cold; engine /resolve direct 0.6s (mirror:ytmp3 prematch).
- Engine /stream (with token): 206 Range OK, content-range, seek to 4MB in 0.9s, audio/mpeg. Vercel /api/music/stream adds manual byte-slicing for range-less upstreams.
- Lyrics: LRCLIB (same).
- Engine uptime: Railway always-on, no sleep. Token-protected.
- No rate limits hit in 8-search burst.

## Verdict
- Their search: faster (~1-2s) + cleaner song list, but thin data (no albums/dates/explicit/preview) -> cannot power album/artist pages or the app's data model.
- Their stream: comparable to ours warm; ours has more fallback legs.
- Their extra goodies we lack: artist-bio (bio+stats), playlist import WITH 30s previews.
- Their reliability risks: Render sleep, third-party wrapper upstreams, download tunnel bugs.
- Sensible adoption candidates (not tested/integrated): artist-bio for profile About section; playlist import previews; optionally their search as one more leg when our engine/mirror miss.
