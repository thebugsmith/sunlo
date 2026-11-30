# Voice complaint app prototype

File a Chennai Corporation (GCC) complaint by speaking, in Tamil, Hindi or English.
A PWA talks to a small Python server, which fills the portal's form with the
spoken complaint: category, sub type, title, details, street and photo.

```bash
docker compose up --build
```

Then open **http://localhost:3000**. That is the app, not a splash page.
The same app also runs live at **https://voiceapp.thebugsmith.site**.

## No .env needed

The app starts with no configuration. The four AI endpoints (speech to text,
structuring, short-answer parsing, speech synthesis) are forwarded to a hosted
backend that holds the Sarvam and Gemini keys:

```
browser  ──►  container :3000  ──►  https://voiceapp.thebugsmith.site  ──►  Sarvam / Gemini
                  │
                  ├── serves the PWA
                  ├── /pgr/api/*  portal stand-in, SQLite inbox
                  └── ArcGIS street lookups
```

Nothing secret is in the image. To run the AI locally instead, copy
`.env.example` to `.env` and fill in your own keys; when `SARVAM_API_KEY` is
present the server stops forwarding and answers locally.

## Who can call `/api/*`

The keyed endpoints cost money, so they are gated in both modes:

- **Server holding keys** (the hosted backend): a request must carry
  `X-Voice-Token`, or come from the app's own page. A request with neither gets
  401 before any provider is touched.
- **Server without keys** (this container): same rule, then it forwards with the
  token attached. It is not an open relay.
- **No token configured on a backend:** it answers 503 instead of falling open.
- **Limits:** `RATE_PER_MIN` per caller and `DAILY_CAP` for the day, with the
  caller read from `CF-Connecting-IP` or the last `X-Forwarded-For` hop, never
  the first one a client can write.

The built-in token is a shared key, not a secret: it is in this repo because the
container has to reach the backend with no setup. It stops scanners and casual
abuse; the per-IP limit and the daily cap are the real ceiling.

## What to try

1. Open the page, tap **Give access**, allow microphone, camera and location.
2. Tap the circle. Say **Tamil**, **Hindi** or **English**.
3. Say your name. It is asked once per device.
4. Say a complaint, for example *"garbage has not been collected on my street
   for three days"*.
5. Confirm the form, pick the street by saying its number, take a photo.
6. The complaint number appears and the filing is stored locally.

Every filing is visible in the inbox at **http://localhost:3000/admin**, with
its photo, street, category and the spoken details. Data lives in the
`pgr-data` volume, so it survives `docker compose down`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `VOICE_BACKEND` | `https://voiceapp.thebugsmith.site` | where keyed AI calls are forwarded (comma separated list, first that answers wins) |
| `VOICE_TOKEN` | built in | sent as `X-Voice-Token`; the backend rejects calls without it |
| `SARVAM_API_KEY` | empty | run STT/TTS locally instead of forwarding |
| `GEMINI_API_KEY` | empty | run structuring locally |
| `PGR_UPSTREAM` | empty | set to `https://gccservices.in` to file for real |

## Layout

```
server/app.py        the whole backend, stdlib only, no pip installs
web/                 the PWA: consent, voice flow, history, inbox
prompts/prompts.json every line the app speaks, per language
assets/audio/        84 pre-rendered mp3 clips, so speech costs nothing at runtime
data/categories.json the live portal category tree, 17 groups, 327 subtypes
docs/pgr-site.md     the portal protocol, with evidence
FLOW.md              the end-to-end design
prerender.py         rebuilds the audio assets when prompt text changes
```

## Notes

- **Microphone needs a secure context.** `http://localhost` counts as one, so
  running the container locally is enough. Opening the page from another machine
  over plain HTTP will hide the mic button, which is a browser rule, not a bug.
- **Tamil is the default.** English and Hindi share the same flow and the same
  voice identity.
- **No OTP, no mobile number.** The new portal form only needs a name; gender is
  skipped in this prototype, and both are asked once per device.
- If the page loads but the transcript never appears, the hosted backend is
  unreachable: check `curl http://localhost:3000/healthz`, then either set the
  keys in `.env` or restore the backend.
