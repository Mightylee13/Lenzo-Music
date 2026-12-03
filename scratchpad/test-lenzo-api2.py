import json, time, urllib.request, urllib.parse

BASE = "https://lenzo-api-860w.onrender.com"

def get(path, params=None, timeout=120, headers=None):
    url = BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    t0 = time.time()
    try:
        h = {"User-Agent": "Mozilla/5.0"}
        if headers: h.update(headers)
        req = urllib.request.Request(url, headers=h)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read()
            return r.status, (time.time() - t0) * 1000, dict(r.headers), body
    except urllib.error.HTTPError as e:
        return e.code, (time.time() - t0) * 1000, dict(e.headers), e.read()
    except Exception as e:
        return 0, (time.time() - t0) * 1000, {}, str(e).encode()

def jget(path, params=None, timeout=120):
    st, ms, hd, body = get(path, params, timeout)
    try:
        return st, ms, hd, json.loads(body.decode("utf-8", "replace"))
    except Exception:
        return st, ms, hd, {"_raw": body[:400].decode("utf-8", "replace")}

urls = json.load(open(r"C:/Users/LENZO/AppData/Local/Temp/lenzoapi-trackurls.json"))
water, picanto = urls["water"], urls["picanto"]

# 1. DOWNLOAD (full chain)
st, ms, hd, d = jget("/api/spotify/download", {"url": water}, timeout=120)
print(f"### download(water): HTTP {st} in {ms/1000:.1f}s")
print("   ", json.dumps(d, ensure_ascii=False)[:500])
dl_url = None
if isinstance(d, dict):
    for k in ("downloadUrl", "url", "link", "download"):
        if isinstance(d.get(k), str) and d[k].startswith("http"):
            dl_url = d[k]; break
    if not dl_url:
        for v in (d.get("result") or d.get("data") or {}).values() if isinstance(d.get("result") or d.get("data"), dict) else []:
            if isinstance(v, str) and v.startswith("http"): dl_url = v; break

# 2. verify download URL playability + range
if dl_url:
    st2, ms2, h2, b2 = get("", None, 60) if False else (0,0,{},b"")
    try:
        req = urllib.request.Request(dl_url, headers={"Range": "bytes=0-2047", "User-Agent": "Mozilla/5.0"})
        t0 = time.time()
        with urllib.request.urlopen(req, timeout=60) as r:
            chunk = r.read()
            print(f"\n### download-url RANGE 0-2047: HTTP {r.status} in {(time.time()-t0)*1000:.0f}ms")
            print("    content-type:", r.headers.get("content-type"), "| len:", len(chunk), "| accept-ranges:", r.headers.get("accept-ranges"), "| content-range:", (r.headers.get("content-range") or "")[:40])
    except urllib.error.HTTPError as e:
        print(f"\n### download-url RANGE: HTTP {e.code} — {e.reason}")
    except Exception as e:
        print("\n### download-url RANGE failed:", str(e)[:200])
else:
    print("   (no download url extracted)")

# 3. STREAM endpoint (serves MP3 with Range)
st, ms, hd, body = get("/api/spotify/stream", {"url": water}, headers={"Range": "bytes=0-65535"}, timeout=120)
print(f"\n### stream(water) RANGE 0-64K: HTTP {st} in {ms/1000:.1f}s")
print("    content-type:", hd.get("Content-Type") or hd.get("content-type"), "| bytes:", len(body), "| accept-ranges:", hd.get("Accept-Ranges") or hd.get("accept-ranges"))
print("    content-range:", (hd.get("Content-Range") or hd.get("content-range") or "none")[:60])

# 4. stream first-byte time (TTFB matters for playback start)
t0 = time.time()
req = urllib.request.Request(BASE + "/api/spotify/stream?" + urllib.parse.urlencode({"url": picanto}), headers={"Range": "bytes=0-2047", "User-Agent": "Mozilla/5.0"})
try:
    with urllib.request.urlopen(req, timeout=120) as r:
        r.read(2048)
        print(f"\n### stream(picanto) first 2KB: HTTP {r.status} in {(time.time()-t0)*1000:.0f}ms, type={r.headers.get('content-type')}")
except Exception as e:
    print(f"\n### stream(picanto) failed: {str(e)[:200]}")

# 5. LYRICS
st, ms, d = jget("/api/spotify/lyrics", {"title": "Water", "artist": "Tyla"}, timeout=60)
print(f"\n### lyrics(water): HTTP {st} in {ms/1000:.1f}s")
if isinstance(d, dict):
    plain = d.get("plainLyrics") or (d.get("result") or {}).get("plainLyrics") or ""
    synced = d.get("syncedLyrics") or (d.get("result") or {}).get("syncedLyrics") or ""
    print("    plain:", len(plain or ""), "chars | synced:", len(synced or ""), "chars | first line:", (plain or synced or "NONE")[:80].replace("\n", " / "))
else:
    print("   ", json.dumps(d, ensure_ascii=False)[:300])

# 6. ARTIST BIO
st, ms, d = jget("/api/music/artist-bio", {"artist": "Tyla"}, timeout=90)
print(f"\n### artist-bio(tyla): HTTP {st} in {ms/1000:.1f}s")
if isinstance(d, dict):
    print("    keys:", list(d.keys())[:12])
    r = d.get("result") or d.get("data") or d
    print("   ", json.dumps(r, ensure_ascii=False)[:350])
