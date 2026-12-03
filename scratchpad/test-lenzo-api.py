import json, time, urllib.request, urllib.parse

BASE = "https://lenzo-api-860w.onrender.com"
results = []

def get(path, params=None, timeout=90):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    t0 = time.time()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read()
            ms = (time.time() - t0) * 1000
            return r.status, ms, body
    except urllib.error.HTTPError as e:
        ms = (time.time() - t0) * 1000
        return e.code, ms, e.read()
    except Exception as e:
        ms = (time.time() - t0) * 1000
        return 0, ms, str(e).encode()

def jget(path, params=None, timeout=90):
    st, ms, body = get(path, params, timeout)
    try:
        return st, ms, json.loads(body.decode("utf-8", "replace"))
    except Exception:
        return st, ms, {"_raw": body[:300].decode("utf-8", "replace")}

def show(name, st, ms, d, keys=None):
    print(f"\n### {name}: HTTP {st} in {ms:.0f}ms")
    if keys and isinstance(d, dict):
        print("   top keys:", list(d.keys())[:10])
    else:
        s = json.dumps(d, ensure_ascii=False)[:400] if not isinstance(d, str) else d[:400]
        print("   ", s)

QUERIES = ["water tyla", "picanto", "alakori falz"]
track_urls = {}

for q in QUERIES:
    st, ms, d = jget("/api/spotify/search", {"q": q, "limit": 8})
    print(f"\n=== SEARCH '{q}': HTTP {st} in {ms:.0f}ms")
    rows = None
    if isinstance(d, dict):
        rows = d.get("result") or d.get("results") or d.get("data") or d.get("tracks")
        if rows and isinstance(rows, dict):
            rows = rows.get("tracks") or rows.get("result") or list(rows.values())[0]
    if isinstance(d, list):
        rows = d
    if not rows:
        print("   raw:", json.dumps(d, ensure_ascii=False)[:300])
        continue
    print(f"   {len(rows)} rows")
    for t in rows[:6]:
        title = (t.get("title") or t.get("name") or "?")[:38]
        artist = (t.get("artist") or t.get("artists") or "?")
        if isinstance(artist, list): artist = ", ".join(str(a) for a in artist)
        print(f"   {title[:38]:40} | {str(artist)[:30]:32} | dur={t.get('duration','?')}")
        tid = t.get("id") or t.get("trackId")
        url = t.get("url") or t.get("spotifyUrl") or (f"https://open.spotify.com/track/{tid}" if tid else None)
        if url and q == "water tyla" and len(track_urls) == 0:
            track_urls["water"] = url
        if url and q == "picanto" and "picanto_url" not in track_urls:
            track_urls["picanto"] = url

print("\ntrack urls:", track_urls)
with open(r"C:/Users/LENZO/AppData/Local/Temp/lenzoapi-trackurls.json", "w") as f:
    json.dump(track_urls, f)
