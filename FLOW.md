# Voice complaint app — flow (v3, hands free)

Chennai Corporation complaint by voice, PWA, Tamil / Hindi / English.
Two taps at the start, then the app talks and listens on its own.

Portal protocol: `docs/pgr-site.md`. Everything marked measured was run.

---

## 1. What runs

```bash
cd ~/aaa/apushtogh/voice_complain_app
./run-lan.sh          # https://<lan-ip>:8443 for anyone on the wifi
python3 prerender.py  # rebuild prompt audio after editing prompts.json
```

`server/dummy.py` mimics the portal API (`/pgr/api/register`,
`getComplaintCategories`, `streets`, `getdetails`) and adds `/api/stt`,
`/api/structure`, `/api/interpret`, `/api/tts`. Set
`PGR_UPSTREAM=https://gccservices.in` to file for real. `web/` is the PWA,
`assets/audio/` the pre-rendered clips.

Every filing is also written to **SQLite** at `data/pgr.db` (table
`complaints`), and `https://<ip>:8443/admin` is a small inbox that lists them
with photos, searchable by number, street, name or title. That is the local
database to verify submissions.

Verified in a real browser against the running server (2026-11-29):

| Check | Result |
|---|---|
| consent screen, permissions request path | renders, asks mic / camera / location |
| stubbed end to end run | language `ta`, name ராமு, Garbage > Removal of Garbage, street Vth Avenue (road_id 76370) picked by saying “ஒண்ணு”, photo step reached |
| submit | `GCC100006`, stored with photo |
| street search | `?q=Vth Avenue` → 76370 (the portal's own autocomplete service is dead, see docs) |
| real STT on 15 s Tamil | translate mode, 620 ms, `ta-IN` 1.0 |

The container used for the browser run has no microphone, so the STT and VAD
calls were stubbed with canned answers; the STT endpoint itself was exercised
with a real clip. The audio path on a phone is the one thing still untested by
me, and it is the first thing to try on a handset.

---

## 2. Voices: Roopa

| Language | Model | Speaker | Why |
|---|---|---|---|
| Tamil | `bulbul:v3` | `roopa` | v4 Flash has no female Tamil persona at all |
| Hindi | `bulbul:v4-flash` | `roopa_hi_conversational` | native v4 persona |
| English | `bulbul:v4-flash` | `roopa_en_conversational` | native v4 persona |

28 lines x 3 languages = 84 clips, 3,485 chars, **₹8.15 once**, 3.4 MB.
Runtime cost of app speech: zero. Only the name confirmation sentence is
synthesized live (it contains the citizen's name), hash cached.

---

## 3. The two taps, then hands free

### Tap 1: Give access

The first screen explains, in plain words:

* the app needs microphone, location and camera
* turn GPS on first, it makes the street step instant
* we do not store your data, the complaint goes to the Corporation portal

One button asks for all three at once. The browser remembers the answer per
site (`Remember this decision` where offered). Per-permission results are shown
under the button, so a blocked camera does not stop the flow.

### Tap 2: Start

A big circle. Tapping it unlocks audio (browser policy) and starts the flow.
After this the only touch left in the happy path is the shutter at the end.

---

## 4. The loop

After every line the app speaks: 220 ms of silence, a short beep, then the mic
is live. The orb turns red and the text says **Speak now**. When the citizen
stops talking for 1.4 s the recording closes by itself, and the app answers.

```
speak -> beep -> listen -> (1.4 s silence) -> stop -> process -> speak ...
```

If nothing is said for 7 s it gives up, repeats the question once, then shows a
tap fallback. Every step keeps a typed or tapped fallback on screen.

Two guards against the app hearing itself: the mic opens 450 ms after playback
ends, and a transcript that mostly repeats the line just spoken is thrown away
and recorded again. That was the bug behind “I said no and it accepted my name
anyway”: it was answering its own confirmation question.

### Step 1, language (first use per device)

App speaks in English: “Welcome. Which language would you like? Tamil, Hindi,
or English.” Mic opens. The answer is matched by keyword first (`tamil`,
`தமிழ்`, `तमिल` …), acoustics only as a fallback above 0.85 confidence, because
one-word answers defeat language detection. The choice is stored in
`localStorage`, so “new complaint” goes straight to the complaint question.

### Step 2, name (first use only)

“What can I call you?” → mic → the name appears in a text box → the app reads
it back with “is this correct?” → yes accepts, no re-records. The name is
stored in `localStorage`, so it is asked once per device, not per complaint.

### Step 3, complaint

“Tell me what the problem is.” → mic, up to 60 s → Saaras translate → English
→ Gemini picks the group then the exact subtype from 327 options, and writes
title and details → the form card shows on screen → “This is what I will file.
Say yes…” → yes goes on, no asks what to change, the correction text is
appended and the form is rebuilt.

### Step 4, street by number

Location is grabbed (it was already granted at tap 1). The ArcGIS point query
returns the roads within 25 m and the app shows them numbered 1, 2, 3…

“Say the number next to your street.” The answer is parsed from digits or
words in all three languages (`one`, `ஒண்ணு`, `एक`, `first`, `முதல்` …). The
chosen row highlights and the app moves on. No GPS: it searches the street name
from the complaint text instead. No match: a search box and tappable rows.

### Step 5, photo and submit

The camera preview opens in the page (rear camera), with a `choose a file`
input under it. “Tap the button to take a picture.” One tap captures, the frame
is resized to 1400 px JPEG, the camera closes, and the complaint is submitted
automatically. No extra confirm.

### Done

Complaint number in large type, subtype and street underneath, spoken out loud,
plus a “new complaint” button.

### How short answers are understood

`web/intent.js` parses yes/no, the street number, the language name and the
person's name on the device: 5 KB gzipped, no model, no network, under a
millisecond. Word lists in Tamil, Hindi and English, romanised forms (`rendu`,
`nahi`, `sari`), ordinals (`ரெண்டாவது`, `दूसरा`, `2nd`), transliteration
folding (`rendhu` = `randu` = `rendu`), one-edit typo tolerance and negation
handling ("not correct" is a no, "no, it is correct" is a yes). 373 test
assertions pass.

Names get their lead-in stripped before anything is stored: "it's john" and
"My name's John" both become `John`, `என் பேரு ராமு` becomes `ராமு`, and a
bare "it's" becomes empty so the app re-asks instead of filing a verb.
Anything still looking like a sentence goes to the model.

Two details make it work:

- **Short answers are transcribed with `mode=transcribe` and the language
  pinned.** Only the complaint goes through `mode=translate`. Translation was
  destroying exactly the words the parser needs to match.
- **A single street on screen is selected without asking for a number.**

The LLM fallback stays, but only fires when no rule matches.

### Anytime: “show my complaints”

Saying “show my complaints”, “என் புகார்”, “मेरी शिकायत” at the complaint step,
or tapping **My past complaints** on the home screen, lists what was filed from
this device: title, date and time, complaint number, photo. Identity is a UUID
kept in `localStorage`, stored with each filing and sent as `X-Device-Id`, never
as a form field, so the portal payload stays exactly the 11 fields it expects.

---

## 5. What we send to the portal

The 11 fields of the live site, no OTP, no mobile, no email.

| Field | Value |
|---|---|
| `ComplainantName` | the spoken name |
| `ComplainantAddr` | selected `road_name` |
| `MobileNo`, `Email` | empty |
| `ComplaintTitle` | subtype name, e.g. Removal of Garbage |
| `ComplaintType` | subtype id, e.g. 97 |
| `ComplaintDetails` | Gemini details |
| `StreetId` | ArcGIS `road_id` |
| `Comp_Image` | base64 data URL |
| `latitude`, `longtitude` | GPS, if available |
| `Landmark` | spoken location text |
| `gender` | `male` (not asked in the prototype) |

---

## 6. Cost and time per complaint

| Step | Cost | Time |
|---|---|---|
| app speech | ₹0, pre-rendered | 0, local file |
| STT translate | ₹0.12 to ₹0.16 | 0.6 s measured, 15 s audio |
| Gemini group + subtype | Gemini quota | **2.2 s measured** on `gemini-flash-lite-latest` |
| yes/no, number, name parse | Gemini quota, cached per phrase | 0.9 to 1.5 s, only when the rules miss |
| name confirmation TTS | ₹0.03, cached per name | 1 s first time |
| street lookup | free | 0.2 to 0.5 s |
| submit | free | 0.1 s on the dummy |

Gemini's free tier allows **5 requests per minute** on `gemini-2.5-flash`, which
one complaint can exhaust. The model is now `gemini-flash-lite-latest`, and any
Gemini failure falls back to Sarvam's chat model (`sarvam-105b`), so a rate limit
degrades speed instead of breaking the flow.

---

## 7. Files

```
web/                  consent, standby, run flow, history, done, /admin inbox
web/admin.html        the complaint inbox (table of everything filed)
server/dummy.py       portal API + STT/structure/interpret/tts proxy, SQLite
prompts/prompts.json  31 lines x ta/hi/en + voice table
prerender.py          builds assets/audio/<lang>/*.mp3, skips unchanged text
assets/audio/         clips, 3.4 MB
data/categories.json  live tree, 17 groups, 327 subtypes
data/pgr.db           SQLite: every complaint, queryable
data/complaints.log   plain text tail for humans
docs/pgr-site.md      portal protocol with evidence
run-lan.sh            HTTPS server for the local network
```

---

## 8. Open items

1. **Real handset test.** The browser container has no mic, so VAD thresholds
   and echo from the phone speaker are unproven. Expect to tune `CFG.mic`
   (0.020) and `CFG.silenceMs` (1400) once on a real phone in a noisy room.
2. **One real filing** with `MobileNo` empty, to confirm the portal accepts it
   and whether it takes `Comp_Image` as a data URL.
3. **Consent copy.** “We do not store your data” is the requested line. Note
   that audio is processed by Sarvam and text by Gemini to fill the form, and
   this demo server keeps filings in `data/complaints.jsonl` as the portal
   stand-in. For production, say “we do not keep your complaint; voice is
   processed to fill the form” and drop the local store.
4. **Camera on iOS.** Safari may refuse to start the camera without a gesture at
   that point in the flow; the “Start camera” button is the fallback.
5. **Language switching mid flow** works on full sentences only; a name or a
   number in another language does not flip the app.
6. **Duplicate complaints** are not checked, because no mobile number is sent.
