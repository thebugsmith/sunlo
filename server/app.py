#!/usr/bin/env python3
"""
PGR voice server. Serves the PWA, keeps a local SQLite of what was filed, and
either answers the keyed AI calls itself (SARVAM_API_KEY present) or forwards
them to the hosted backend in VOICE_BACKEND. Starts with no .env at all.

    GET  /pgr/api/getComplaintCategories      same JSON as the real backend
    POST /pgr/api/register                    urlencoded or multipart, 11 fields
    GET  /pgr/api/getdetails                  duplicate check
    GET  /pgr/api/streets?lat=&lng=           ArcGIS 25 m point lookup (proxied)
    GET  /pgr/api/streets/search?q=           ArcGIS road name search (proxied)

Plus the three helpers our voice layer needs, which the real site does not have:

    POST /api/stt         multipart audio -> Sarvam Saaras translate/transcribe
    POST /api/structure   English text -> complaint JSON via Gemini
    POST /api/interpret   short answer -> {yes|number|name}
    POST /api/tts         live TTS for the complaint readback, hash cached

And for this build:

    GET  /pgr/api/complaints       list what was filed
    GET  /pgr/api/complaints/<n>   one complaint

Static: / -> web/, /audio/ -> assets/audio/, /media/ -> data/media/

stdlib only.    python3 server/app.py
"""
import base64, fcntl, hashlib, hmac, ipaddress, json, mimetypes, os, re, shutil, socket, sqlite3, ssl, sys, threading, time
import urllib.error, urllib.parse, urllib.request
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
MEDIA = DATA / "media"
CACHE = DATA / "audio-cache"
for d in (DATA, MEDIA, CACHE):
    d.mkdir(parents=True, exist_ok=True)

PORT = int(os.environ.get("PORT", "3000"))
HOST = os.environ.get("HOST", "0.0.0.0")
TLS_CERT = os.environ.get("TLS_CERT", "")
TLS_KEY = os.environ.get("TLS_KEY", "")
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-flash-lite-latest")
ARCGIS = ("https://gisgcc.chennaicorporation.gov.in/server/rest/services/"
          "{svc}/FeatureServer/0/query")
CLOUD = os.environ.get("PGR_UPSTREAM", "")  # set to https://gccservices.in to file for real

# The keyed endpoints (/api/stt, /api/structure, /api/interpret, /api/tts) either
# run here when SARVAM_API_KEY is present, or are forwarded to the hosted
# backend that holds the keys. That is how the submitted container works with
# no .env at all: VOICE_BACKEND points at voiceapp.thebugsmith.site.
VOICE_BACKEND = os.environ.get("VOICE_BACKEND", "").rstrip("/")
VOICE_BACKENDS = [u.strip().rstrip("/") for u in VOICE_BACKEND.split(",") if u.strip()]
VOICE_TOKEN = os.environ.get("VOICE_TOKEN", "")
API_ONLY = os.environ.get("API_ONLY", "") not in ("", "0", "false", "False")
RATE_PER_MIN = int(os.environ.get("RATE_PER_MIN", "40"))
DAILY_CAP = int(os.environ.get("DAILY_CAP", "4000"))


def env(key):
    v = os.environ.get(key, "").strip()
    if v:
        return v
    p = ROOT / ".env"
    if p.exists():
        for line in p.read_text().splitlines():
            if line.strip().startswith(key + "="):
                return line.split("=", 1)[1].strip().strip("\"'")
    return ""


def has_keys():
    return bool(env("SARVAM_API_KEY"))


# ---------------------------------------------------------------- proxy + limits

_RL = {}
_RL_DAY = {"day": "", "count": 0}
_RL_LOCK = threading.Lock()


def client_ip(h):
    """The caller's address, as far as the proxy chain can vouch for it.

    Cloudflare overwrites CF-Connecting-IP at the edge, so that is the real
    client when the request came through the tunnel. Otherwise take the LAST
    X-Forwarded-For hop: Caddy appends the peer it actually saw, while every
    hop to its left is whatever the caller chose to send.
    """
    cands = [(h.headers.get("CF-Connecting-IP") or "").strip(),
             (h.headers.get("X-Forwarded-For") or "").split(",")[-1].strip()]
    for c in cands:
        try:
            return str(ipaddress.ip_address(c))      # also stops junk keys in the limiter
        except ValueError:
            continue
    return h.client_address[0]


def token_ok(h):
    """Compare in constant time, and treat an unset token as a refusal upstream."""
    got = (h.headers.get("X-Voice-Token") or "").strip()
    return bool(VOICE_TOKEN) and hmac.compare_digest(got, VOICE_TOKEN)


def browser_ok(h):
    """A same-origin call from our own page.

    Browsers send Origin on POST and set Sec-Fetch-Site themselves, and page
    script cannot forge either. That keeps a public, keyed UI usable by its own
    visitors while turning back the scripts that scan for open relays.
    """
    host = (h.headers.get("Host") or "").split(":")[0].strip().lower()
    origin = (h.headers.get("Origin") or "").strip()
    if origin:
        try:
            return (urllib.parse.urlparse(origin).hostname or "").lower() == host
        except ValueError:
            return False
    return (h.headers.get("Sec-Fetch-Site") or "").lower() in ("same-origin", "same-site")


def rate_ok(ip):
    """Cheap in-memory guard: the public backend holds real keys."""
    now = time.time()
    day = time.strftime("%Y-%m-%d")
    with _RL_LOCK:
        if _RL_DAY["day"] != day:
            _RL_DAY["day"], _RL_DAY["count"] = day, 0
        if _RL_DAY["count"] >= DAILY_CAP:
            return False, "daily quota reached, try again tomorrow"
        hits = [t for t in _RL.get(ip, []) if now - t < 60]
        if len(hits) >= RATE_PER_MIN:
            return False, "too many requests, wait a minute"
        hits.append(now)
        _RL[ip] = hits
        _RL_DAY["count"] += 1
    return True, ""


def forward(path, body, ctype):
    """POST a keyed call to the first backend that answers.

    VOICE_BACKEND may hold a comma separated list, tried in order, so the
    pretty hostname can be primary and a path based route on an existing
    domain can be the fallback.
    """
    headers = {"Content-Type": ctype or "application/octet-stream",
               "User-Agent": "PGR-Voice/1.0",   # Cloudflare blocks the default Python UA
               "Accept": "application/json, audio/mpeg, */*"}
    if VOICE_TOKEN:
        headers["X-Voice-Token"] = VOICE_TOKEN
    last = "no backend configured"
    for base in VOICE_BACKENDS:
        req = urllib.request.Request(base + path, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=150) as r:
                return r.status, r.read(), r.headers.get("Content-Type", "application/json")
        except urllib.error.HTTPError as e:
            if e.code >= 500:                       # try the next one on a server fault
                last = "HTTP %d from %s" % (e.code, base)
                continue
            return e.code, e.read(), e.headers.get("Content-Type", "application/json")
        except Exception as e:
            last = "%s: %s" % (base, e)
            continue
    return 503, json.dumps({"error": "voice backend unreachable: %s" % last}).encode(), "application/json"


# ---------------------------------------------------------------- database

DB = DATA / "pgr.db"


def db():
    c = sqlite3.connect(DB, timeout=15)
    c.row_factory = sqlite3.Row
    return c


def init_db():
    with db() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS complaints(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            complaint_number TEXT UNIQUE,
            created_at TEXT,
            device TEXT, name TEXT, gender TEXT, mobile TEXT,
            title TEXT, ctype TEXT, subtype TEXT, details TEXT,
            street TEXT, street_id TEXT, landmark TEXT,
            lat TEXT, lng TEXT, photo TEXT, raw TEXT)""")
        c.execute("CREATE INDEX IF NOT EXISTS idx_device ON complaints(device)")
        c.execute("CREATE INDEX IF NOT EXISTS idx_created ON complaints(created_at)")
    # one time import of the old jsonl log
    old = DATA / "complaints.jsonl"
    if old.exists():
        c = db()
        try:
            n = c.execute("SELECT COUNT(*) FROM complaints").fetchone()[0]
            if n == 0:
                moved = 0
                for line in old.read_text().splitlines():
                    try:
                        r = json.loads(line)
                    except Exception:
                        continue
                    f = r.get("fields", {})
                    c.execute("""INSERT OR IGNORE INTO complaints
                        (complaint_number, created_at, device, name, gender, mobile, title, ctype,
                         subtype, details, street, street_id, landmark, lat, lng, photo, raw)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                              (r.get("complaintNumber"), r.get("receivedAt"), f.get("device", ""),
                               f.get("ComplainantName", ""), f.get("gender", ""), f.get("MobileNo", ""),
                               f.get("ComplaintTitle", ""), f.get("ComplaintType", ""), f.get("ComplaintTitle", ""),
                               f.get("ComplaintDetails", ""), f.get("ComplainantAddr", ""), f.get("StreetId", ""),
                               f.get("Landmark", ""), f.get("latitude", ""), f.get("longtitude", ""),
                               (r.get("media") or [""])[0], json.dumps(r, ensure_ascii=False)))
                    moved += 1
                c.commit()
                print(f"  migrated {moved} old complaints into {DB.name}", flush=True)
        finally:
            c.close()


init_db()


def row_to_dict(r):
    d = dict(r)
    return {
        "complaintNumber": d["complaint_number"], "createdAt": d["created_at"],
        "device": d["device"], "name": d["name"], "title": d["title"],
        "type": d["ctype"], "details": d["details"], "street": d["street"],
        "streetId": d["street_id"], "landmark": d["landmark"],
        "lat": d["lat"], "lng": d["lng"], "photo": d["photo"],
    }


# ---------------------------------------------------------------- categories

def categories():
    p = DATA / "categories.json"
    if not p.exists():
        raise SystemExit("data/categories.json missing: fetch /pgr/api/getComplaintCategories once")
    return json.loads(p.read_text())["ComplaintCategoryListResult"]


# ---------------------------------------------------------------- multipart

def parse_body(ctype, raw):
    """Return (fields: dict[str,str], files: dict[str,bytes])."""
    fields, files = {}, {}
    if not raw:
        return fields, files
    if ctype.startswith("application/x-www-form-urlencoded"):
        for k, v in urllib.parse.parse_qs(raw.decode("utf-8", "replace")).items():
            fields[k] = v[0]
        return fields, files
    if ctype.startswith("multipart/form-data"):
        head = b"Content-Type: " + ctype.encode() + b"\r\nMIME-Version: 1.0\r\n\r\n"
        msg = BytesParser(policy=email_policy).parsebytes(head + raw)
        for part in msg.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if not name:
                continue
            payload = part.get_payload(decode=True) or b""
            if part.get_filename():
                files[name] = payload
            else:
                fields[name] = payload.decode("utf-8", "replace")
        return fields, files
    return fields, files


def encode_multipart(fields, files):
    boundary = "----hermes" + hashlib.md5(str(time.time()).encode()).hexdigest()
    out = []
    for k, v in fields.items():
        out.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode())
    for k, (fn, blob, ct) in files.items():
        out.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"; filename=\"{fn}\"\r\n"
                   f"Content-Type: {ct}\r\n\r\n".encode() + blob + b"\r\n")
    out.append(f"--{boundary}--\r\n".encode())
    return b"".join(out), "multipart/form-data; boundary=" + boundary


# ---------------------------------------------------------------- upstream calls

def http_json(url, data=None, headers=None, timeout=60):
    req = urllib.request.Request(url, data=data, headers=headers or {},
                                 method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def arcgis(svc, params):
    return http_json(ARCGIS.format(svc=svc) + "?" + urllib.parse.urlencode(params))


def streets_at(lat, lng):
    data = arcgis("GCCDepts/EDPMobile2025", {
        "geometry": json.dumps({"y": lat, "x": lng}), "geometryType": "esriGeometryPoint",
        "inSR": "4326", "defaultSR": "4326", "spatialRel": "esriSpatialRelIntersects",
        "distance": "25", "units": "esriSRUnit_Meter",
        "outFields": "region,new_zone,new_ward,road_id,road_name,gis_id,type",
        "returnGeometry": "false", "f": "geojson"})
    seen, out = set(), []
    for f in data.get("features", []):
        p = f["properties"]
        if p["road_id"] in seen:
            continue
        seen.add(p["road_id"])
        out.append({"road_id": p["road_id"], "road_name": p["road_name"], "type": p["type"],
                    "zone": p.get("new_zone"), "ward": p.get("new_ward"),
                    "region": p.get("region")})
    return out


def streets_search(q):
    # The site's own autocomplete calls Hosted/Road_API, which now returns
    # "Service not found". The EDPMobile2025 layer answers the same where query.
    qq = q.upper().replace("'", "").strip()
    if not qq:
        return []
    data = arcgis("GCCDepts/EDPMobile2025", {
        "where": f"UPPER(road_name) LIKE '%{qq}%'",
        "outFields": "region,new_zone,new_ward,road_id,road_name,type",
        "returnGeometry": "false", "resultRecordCount": "24", "f": "geojson"})
    seen, out = set(), []
    for f in data.get("features", []):
        p = f["properties"]
        if p["road_id"] in seen:
            continue
        seen.add(p["road_id"])
        out.append({"road_id": p["road_id"], "road_name": p["road_name"], "type": p.get("type", ""),
                    "zone": p.get("new_zone"), "ward": p.get("new_ward"), "region": p.get("region")})
    return out[:12]


def sarvam_stt(audio, filename, ctype, lang="unknown", mode="translate"):
    lang = {"ta": "ta-IN", "hi": "hi-IN", "en": "en-IN"}.get(lang, lang)  # short code -> BCP-47
    body, ct = encode_multipart(
        {"model": "saaras:v4", "mode": mode, **({"language_code": lang} if lang not in ("", "unknown") else {})},
        {"file": (filename, audio, ctype)})
    req = urllib.request.Request("https://api.sarvam.ai/speech-to-text", data=body,
                                 headers={"api-subscription-key": env("SARVAM_API_KEY"),
                                          "Content-Type": ct}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"error": e.read().decode(errors="replace")[:400], "status": e.code}


def gemini(system, user, schema_hint=None, retries=3):
    key = env("GEMINI_API_KEY")
    if not key:
        return {"error": "GEMINI_API_KEY missing"}
    body = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": user}]}],
        "generationConfig": {"temperature": 0, "responseMimeType": "application/json"},
    }
    url = (f"https://generativelanguage.googleapis.com/v1beta/models/"
           f"{GEMINI_MODEL}:generateContent?key={key}")
    last = "unknown"
    for attempt in range(retries):
        try:
            d = http_json(url, json.dumps(body).encode(), {"Content-Type": "application/json"}, 90)
            txt = d["candidates"][0]["content"]["parts"][0]["text"]
            return json.loads(txt)
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
            if e.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                time.sleep(1.5 * (attempt + 1))     # free tier rate limits are easy to hit
                continue
            break
        except Exception as e:
            last = f"{type(e).__name__}: {e}"
            break
    print(f"  gemini: {last}", flush=True)
    return {"error": last}


def sarvam_chat(system, user):
    """Sarvam's chat model. Used when Gemini is rate limited (free tier is 5 rpm)."""
    key = env("SARVAM_API_KEY")
    if not key:
        raise RuntimeError("SARVAM_API_KEY missing")
    body = {"model": os.environ.get("SARVAM_MODEL", "sarvam-105b"),
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "temperature": 0, "max_tokens": 800}
    d = http_json("https://api.sarvam.ai/v1/chat/completions", json.dumps(body).encode(),
                  {"api-subscription-key": key, "Content-Type": "application/json"}, 120)
    msg = d["choices"][0]["message"]
    txt = (msg.get("content") or msg.get("reasoning_content") or "").strip()
    txt = re.sub(r"^```(?:json)?|```$", "", txt, flags=re.M).strip()
    m = re.search(r"\{.*\}", txt, re.S)
    return json.loads(m.group(0) if m else txt)


def llm(system, user):
    """Gemini first, Sarvam chat as the fallback. Both must answer with JSON."""
    out = gemini(system, user)
    if "error" not in out:
        return out
    try:
        return sarvam_chat(system, user)
    except Exception as e:
        return {"error": f"gemini: {out.get('error')}; sarvam: {e}"}


def structure(text, lang="en", hint=""):
    cats = categories()
    stage_a = llm(
        "You classify a Chennai civic complaint into exactly one complaint group. "
        "The text is an English translation of speech and may contain ASR errors. Return JSON only: "
        '{"group_id": "<one of the ids>", "confidence": 0.0, "reason": "short"}. '
        "Never invent a group id. If it is not a complaint, use group_id \"\" and confidence 0.",
        "Groups:\n" + "\n".join(f'{c["groupid"]}: {c["groupname"]}' for c in cats) + f"\n\nComplaint: {text}")
    if "error" in stage_a:
        return stage_a
    gid = str(stage_a.get("group_id", "")).strip()
    if not gid:                                      # the model found no complaint at all
        return {"error": "I could not find a complaint in that", "not_complaint": True}
    group = next((c for c in cats if str(c["groupid"]) == gid), None)
    if not group:                                    # the model sometimes answers with the name
        group = next((c for c in cats if c["groupname"].strip().lower() == gid.lower()), None)
    if not group:
        print(f"  structure: unknown group {gid!r} raw={stage_a}", flush=True)
        return {"error": "model returned an unknown group", "raw": stage_a}

    stage_b = llm(
        "You fill a municipal complaint form. Pick exactly one subtype id from the list and write "
        "the title and details in English. Rules: subtype_id must be one of the listed ids verbatim; "
        "details 2 to 3 short sentences, factual, no newlines; title under 80 characters and specific; "
        "location_text is the street or landmark exactly as spoken, or empty; never invent a street, "
        "a duration or a landmark. Return JSON only: "
        '{"subtype_id": "", "title": "", "details": "", "location_text": "", '
        '"missing": [], "confidence": 0.0}',
        f"Group: {group['groupname']}\nSubtypes:\n"
        + "\n".join(f'{s["id"]}: {s["complaintname"]}' for s in group["group"])
        + f"\n\nComplaint: {text}\nLanguage hint: {lang}\nPrevious draft: {hint}")
    if "error" in stage_b:
        return stage_b
    sid = str(stage_b.get("subtype_id", "")).strip()
    sub = next((s for s in group["group"] if str(s["id"]) == sid), None)
    if not sub:                                      # accept the name too
        sub = next((s for s in group["group"] if s["complaintname"].strip().lower() == sid.lower()), None)
    if not sub:
        print(f"  structure: unknown subtype {sid!r} raw={stage_b}", flush=True)
        return {"error": "model returned an unknown subtype", "raw": stage_b}

    return {
        "is_complaint": bool(gid),
        "group_id": group["groupid"], "group_name": group["groupname"],
        "subtype_id": sub["id"], "subtype_name": sub["complaintname"],
        "title": str(stage_b.get("title", ""))[:120],
        "details": re.sub(r"\s+", " ", str(stage_b.get("details", ""))).strip(),
        "location_text": str(stage_b.get("location_text", ""))[:200],
        "missing": stage_b.get("missing", []),
        "confidence": min(float(stage_a.get("confidence") or 0), float(stage_b.get("confidence") or 0)),
    }


_INTERP_CACHE = {}


def interpret(kind, text, mx=None, lang="en"):
    """Small, cheap LLM call for the short answers that rules get wrong."""
    text = (text or "").strip()
    if not text:
        return {"error": "empty answer"}
    ck = (kind, text.lower(), mx)
    if ck in _INTERP_CACHE:
        return _INTERP_CACHE[ck]
    system = ("You interpret one short spoken answer given to a Chennai voice complaint assistant. "
              "The text may be an English translation of Tamil or Hindi speech, and may be noisy. "
              "Answer with JSON only, never explain.")
    if kind == "yesno":
        user = (f'The assistant asked "is this correct?". The person answered: "{text}". '
                'Return {"yes": true} or {"yes": false} or {"yes": null} if unclear.')
    elif kind == "number":
        n = int(mx or 6)
        user = (f'Numbered choices 1 to {n} are on screen. The person said: "{text}". '
                f'Return {{"number": <1 to {n}>}}, or {{"number": null}} if they did not pick one.')
    elif kind == "name":
        user = (f'The person was asked their name and said: "{text}". '
                'Return {"name": "just the name"} with no other words.')
    else:
        return {"error": "unknown kind"}

    out = llm(system, user)
    if "error" in out:
        return out

    if kind == "yesno":
        v = out.get("yes")
        if isinstance(v, str):
            v = v.strip().lower() in ("true", "yes", "1")
        res = {"yes": v if isinstance(v, bool) else None}
    elif kind == "number":
        v = out.get("number")
        try:
            v = int(v)
        except Exception:
            v = None
        res = {"number": v if v and 1 <= v <= int(mx or 6) else None}
    elif kind == "name":
        v = str(out.get("name", "")).strip()[:60]
        res = {"name": v or None}
    else:
        return {"error": "unknown kind"}

    _INTERP_CACHE[ck] = res
    return res


def tts(text, lang="ta"):
    key = hashlib.sha256(f"{lang}|{text}".encode()).hexdigest()[:20]
    dest = CACHE / f"{key}.mp3"
    if dest.exists():
        return dest.read_bytes()
    voices = json.loads((ROOT / "prompts" / "prompts.json").read_text())["voice"]
    v = voices[lang]
    body = {"text": text, "language_code": {"ta": "ta-IN", "hi": "hi-IN", "en": "en-IN"}[lang],
            "model": v["model"], "speaker": v["speaker"], "output_audio_codec": "mp3"}
    req = urllib.request.Request("https://api.sarvam.ai/text-to-speech",
                                 data=json.dumps(body).encode(),
                                 headers={"api-subscription-key": env("SARVAM_API_KEY"),
                                          "Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=90) as r:
        blob = base64.b64decode(json.load(r)["audios"][0])
    dest.write_bytes(blob)
    return blob


# ---------------------------------------------------------------- filing

def next_number():
    p = DATA / "counter.txt"
    with open(DATA / "counter.lock", "a+") as lock:      # two servers may share this directory
        fcntl.flock(lock, fcntl.LOCK_EX)
        n = int(p.read_text()) + 1 if p.exists() else 100001
        p.write_text(str(n))
        fcntl.flock(lock, fcntl.LOCK_UN)
    return f"GCC{n}"


def save_complaint(fields, files, device=""):
    num = next_number()
    created = time.strftime("%Y-%m-%d %H:%M:%S")
    title = fields.get("ComplaintTitle") or ""
    if not title:                                    # derive from the id if the client skipped it
        for g in categories():
            for s in g["group"]:
                if str(s["id"]) == str(fields.get("ComplaintType", "")):
                    title = s["complaintname"]
                    break
            if title:
                break
    media = []
    for name, blob in files.items():
        if not blob:
            continue
        fn = f"{num}_{re.sub(r'[^A-Za-z0-9._-]', '_', name)}"
        (MEDIA / fn).write_bytes(blob)
        media.append(fn)
    photo = media[0] if media else ""
    img = fields.get("Comp_Image") or ""
    if img.startswith("data:image/") and "," in img:
        ext = "png" if "png" in img[:30] else "jpg"
        fn = f"{num}_photo.{ext}"
        (MEDIA / fn).write_bytes(base64.b64decode(img.split(",", 1)[1]))
        photo = photo or fn
        media.append(fn)
    stored = dict(fields)
    if "Comp_Image" in stored:
        stored["Comp_Image"] = f"<{len(img) // 1024} KB data url>" if img else ""

    c = db()
    try:
        c.execute("""INSERT INTO complaints
            (complaint_number, created_at, device, name, gender, mobile, title, ctype, subtype,
             details, street, street_id, landmark, lat, lng, photo, raw)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                  (num, created, device,
                   fields.get("ComplainantName", ""), fields.get("gender", ""), fields.get("MobileNo", ""),
                   title, fields.get("ComplaintType", ""), title,
                   fields.get("ComplaintDetails", ""), fields.get("ComplainantAddr", ""), fields.get("StreetId", ""),
                   fields.get("Landmark", ""), fields.get("latitude", ""), fields.get("longtitude", ""),
                   photo, json.dumps({"fields": stored, "files": media}, ensure_ascii=False)))
        c.commit()
    finally:
        c.close()

    with (DATA / "complaints.log").open("a") as f:      # plain text tail for humans
        f.write(json.dumps({"complaintNumber": num, "at": created, "fields": stored,
                            "media": media}, ensure_ascii=False) + "\n")
    return {"complaintNumber": num, "createdAt": created, "fields": stored, "media": media}


def duplicate(fields):
    mobile = fields.get("MobileNo", "")
    cid = fields.get("ComplaintType", "")
    street = fields.get("ComplainantAddr", "")[:12]
    if not mobile:
        return False
    c = db()
    try:
        row = c.execute("""SELECT 1 FROM complaints
                           WHERE mobile=? AND ctype=? AND substr(street,1,12)=? LIMIT 1""",
                        (mobile, cid, street)).fetchone()
        return bool(row)
    finally:
        c.close()


def list_complaints(device="", q="", limit=100):
    c = db()
    try:
        sql, args = "SELECT * FROM complaints", []
        where = []
        if device:
            where.append("device=?")
            args.append(device)
        if q:
            where.append("(title LIKE ? OR street LIKE ? OR name LIKE ? OR complaint_number LIKE ?)")
            like = f"%{q}%"
            args += [like, like, like, like]
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY id DESC LIMIT ?"
        args.append(int(limit))
        return [row_to_dict(r) for r in c.execute(sql, args).fetchall()]
    finally:
        c.close()


# ---------------------------------------------------------------- handler

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    quiet = False

    def log_message(self, fmt, *args):
        if not self.quiet:
            sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def send(self, code, body=b"", ctype="application/json", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_OPTIONS(self):
        self.send(204, b"")

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        p = u.path
        if p == "/healthz":
            return self.send(200, {"ok": True, "keys": has_keys(), "token": bool(VOICE_TOKEN),
                                   "mode": "local" if has_keys() else ("proxy" if VOICE_BACKENDS else "none"),
                                   "backends": VOICE_BACKENDS, "gemini": GEMINI_MODEL})
        if p == "/pgr/api/getComplaintCategories":
            return self.send(200, {"ComplaintCategoryListResult": categories()})
        if p == "/pgr/api/streets":
            try:
                return self.send(200, {"streets": streets_at(q["lat"], q["lng"])})
            except Exception as e:
                return self.send(502, {"error": str(e)})
        if p == "/pgr/api/streets/search":
            try:
                return self.send(200, {"streets": streets_search(q.get("q", ""))})
            except Exception as e:
                return self.send(502, {"error": str(e)})
        if p == "/pgr/api/getdetails":
            return self.send(200, {"duplicate": duplicate(q)})
        if p == "/pgr/api/complaints":
            rows = list_complaints(q.get("device", ""), q.get("q", ""), int(q.get("limit", 100)))
            return self.send(200, {"count": len(rows), "complaints": rows})
        if p.startswith("/pgr/api/complaints/"):
            num = p.rsplit("/", 1)[-1]
            c = db()
            try:
                r = c.execute("SELECT * FROM complaints WHERE complaint_number=?", (num,)).fetchone()
            finally:
                c.close()
            return self.send(200, row_to_dict(r)) if r else self.send(404, {"error": "not found"})
        return self.static(p)

    do_HEAD = do_GET  # send() already suppresses the body for HEAD

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        raw = self.body()
        ctype = self.headers.get("Content-Type", "")

        # keyed endpoints: authenticate and limit before anything else, in every
        # mode, so proxy mode cannot be used as a free relay to the backend
        if u.path.startswith("/api/"):
            if API_ONLY:
                # pure backend: machines only, so the token is the whole gate
                if not VOICE_TOKEN:
                    return self.send(503, {"error": "VOICE_TOKEN is not configured on this server"})
                if not token_ok(self):
                    return self.send(401, {"error": "bad or missing X-Voice-Token"})
            elif not (token_ok(self) or browser_ok(self)):
                return self.send(401, {"error": "bad or missing X-Voice-Token"})
            ok, why = rate_ok(client_ip(self))
            if not ok:
                return self.send(429, {"error": why})
            if not has_keys():
                if not VOICE_BACKENDS:
                    return self.send(503, {"error": "no SARVAM_API_KEY on this server"})
                code, body, rct = forward(u.path, raw, ctype)
                return self.send(code, body, rct)

        if u.path == "/pgr/api/register":
            fields, files = parse_body(ctype, raw)
            if CLOUD:  # forward to the real site when PGR_UPSTREAM is set
                try:
                    up = urllib.request.Request(CLOUD + "/pgr/api/register",
                                                data=urllib.parse.urlencode(fields).encode(),
                                                headers={"Content-Type": "application/x-www-form-urlencoded"},
                                                method="POST")
                    with urllib.request.urlopen(up, timeout=60) as r:
                        return self.send(r.status, r.read(), "application/json")
                except Exception as e:
                    return self.send(502, {"error": f"upstream: {e}"})
            rec = save_complaint(fields, files, self.headers.get("X-Device-Id", ""))
            print(f"  filed {rec['complaintNumber']}  {fields.get('ComplaintTitle','?')[:40]}", flush=True)
            return self.send(200, {"complaintNumber": rec["complaintNumber"], "createdAt": rec["createdAt"]})
        if u.path == "/api/stt":
            fields, files = parse_body(ctype, raw)
            blob = files.get("file") or files.get("audio") or b""
            if not blob:
                return self.send(400, {"error": "no audio part named 'file'"})
            fn = "clip." + (fields.get("ext") or "webm")
            out = sarvam_stt(blob, fn, fields.get("ctype") or "audio/webm",
                             fields.get("lang") or "unknown", fields.get("mode") or "translate")
            # 422, not 502: Cloudflare replaces 502 and 504 bodies with its own
            # error page, which hides the reason from the app. 4xx passes through.
            return self.send(200 if "error" not in out else 422, out)
        if u.path == "/api/structure":
            try:
                req = json.loads(raw or b"{}")
            except Exception:
                return self.send(400, {"error": "bad json"})
            out = structure(req.get("text", ""), req.get("lang", "en"), req.get("hint", ""))
            return self.send(200 if "error" not in out else 422, out)
        if u.path == "/api/interpret":
            try:
                req = json.loads(raw or b"{}")
            except Exception:
                return self.send(400, {"error": "bad json"})
            out = interpret(req.get("kind", ""), req.get("text", ""), req.get("max"), req.get("lang", "en"))
            return self.send(200 if "error" not in out else 422, out)
        if u.path == "/api/tts":
            try:
                req = json.loads(raw or b"{}")
                blob = tts(req["text"], req.get("lang", "ta"))
            except Exception as e:
                return self.send(422, {"error": str(e)})
            return self.send(200, blob, "audio/mpeg")
        return self.send(404, {"error": "no such endpoint"})

    def static(self, path):
        if API_ONLY:                       # the hosted backend serves keys, not pages
            return self.send(404, {"error": "api only"})
        if path in ("/", "/index.html"):
            path = "/index.html"
        if path in ("/admin", "/admin/"):
            path = "/admin.html"
        if path == "/prompts.json":
            return self.send(200, (ROOT / "prompts" / "prompts.json").read_bytes(),
                             "application/json", {"Cache-Control": "no-cache"})
        if path.startswith("/audio/"):
            base = ROOT / "assets" / "audio"
            rel = path[len("/audio/"):]
        elif path.startswith("/media/"):
            base = MEDIA
            rel = path[len("/media/"):]
        else:
            base = ROOT / "web"
            rel = path.lstrip("/")
        target = (base / rel).resolve()
        if not str(target).startswith(str(base.resolve())) or not target.is_file():
            return self.send(404, "not found", "text/plain")
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        extra = {"Cache-Control": "public, max-age=31536000"} if path.startswith(("/audio/", "/media/")) else {
            # Cloudflare otherwise applies its own four hour TTL to .js and .css,
            # which serves a stale app after a deploy.
            "Cache-Control": "no-cache"}
        self.send(200, target.read_bytes(), ctype, extra)


if __name__ == "__main__":
    def lan_ip():
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
        except Exception:
            return "127.0.0.1"
        finally:
            s.close()

    srv = ThreadingHTTPServer((HOST, PORT), H)
    scheme = "http"
    if TLS_CERT and TLS_KEY:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(TLS_CERT, TLS_KEY)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        scheme = "https"
    mode = "local keys" if has_keys() else ("proxy -> " + ", ".join(VOICE_BACKENDS) if VOICE_BACKENDS else "NO KEYS")
    print("PGR voice server on %s://%s:%d  [%s]" % (scheme, HOST, PORT, mode), flush=True)
    print("data: %s   api_only: %s   gemini: %s" % (DATA, API_ONLY, GEMINI_MODEL), flush=True)
    if scheme == "https":
        print("self-signed cert: phones must tap Advanced > Proceed once")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
