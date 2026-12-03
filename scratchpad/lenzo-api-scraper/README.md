# Lenzo Music Scraper — drop-in fix pack for lenzo-api

Four self-contained ESM modules (Node 18+, zero deps besides express)
extracted from the working Lenzo Music engine. They replace the parts
of the API that testing showed weak, and keep the existing
`{ ok, result }` response shape.

## What each file fixes

| File | Replaces | Fixes |
|---|---|---|
| `spotifySession.js` | spotmp3.net dependency for auth | Your OWN Spotify session (TOTP + client token + live persisted-query hash discovery). Works even when wrapper sites die. |
| `spotifySearch.js` | `/api/spotify/search` upstream | Real Spotify catalogue: SPOTIFY ids (not Deezer), album/albumType/year/durationMs/explicit on every row Spotify has — no more null metadata on covers, no more ids that don't work for artist/album pages. Tracks + albums + artists sections. |
| `spotifyPlaylist.js` | spotsaver.net playlist chain | Title/owner/description come straight from Spotify (fixes the null title/owner bug), up to 200 tracks, Spotify track ids, clear permanent-vs-transient errors. |
| `streamProxy.js` | raw tunnel redirect | REAL HTTP Range: forwards 206 when the upstream supports it, byte-slices locally when it doesn't (their tunnels don't). Fixes seeking/forwarding. Also rejects tunnels that serve the cover image instead of audio. |
| `routes.js` | — | Express router wiring it all up with the same paths your API already uses. |

## Install

1. Copy the 5 files into your lenzo-api project (e.g. `src/scraper/`).
2. In your server file:

```js
import { scraperRoutes } from "./scraper/routes.js";

app.use(scraperRoutes);   // mounts the four GET endpoints
```

3. Keep your existing `/api/spotify/download` chain — the stream route
   reuses it internally to resolve Spotify URLs before proxying.

## Endpoints added

```
GET /api/spotify/search?q=water+tyla&limit=8
    -> { ok, result: { count, tracks:[...], albums:[...], artists:[...] } }

GET /api/spotify/album?id=<spotify album id>
    -> { ok, result: { id, name, artist, albumType, year, cover, totalTracks, tracks:[...] } }

GET /api/music/playlist?url=https://open.spotify.com/playlist/...
    -> { ok, result: { title, owner, description, totalCount, tracks:[...] } }

GET /api/spotify/stream?url=<spotify track url | tunnel url>
    Range: bytes=0-65535  ->  206 + Accept-Ranges + Content-Range (audio/mpeg)
```

## Notes

- `warmScraper()` runs at import: the Spotify session and search hash are
  pre-warmed, so the first search is ~1-2s, not ~20s.
- Search results cache 5 min per query (failures 30s) in-process. On a
  single Render instance that's all you need.
- The search returns Spotify-native fields. If you still want
  label/genres/Deezer previews, merge your Deezer enrichment on top by
  matching on title+artist — but prefer the Spotify ids for anything you
  store or link to.
- The stream proxy accepts ANY upstream url (not just your tunnels) and
  gives it Range support, so you can also point it at googlevideo or
  any other direct audio url.
