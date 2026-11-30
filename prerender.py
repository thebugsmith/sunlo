#!/usr/bin/env python3
"""
Pre-render every fixed prompt to mp3, once.

Reads prompts/prompts.json, synthesizes each line with the voice configured for
that language, writes assets/audio/<lang>/<ID>.mp3 and keeps a content-hash
manifest so a re-run only touches lines whose text actually changed.

    python3 prerender.py            # build what is missing or changed
    python3 prerender.py --force    # re-synthesize everything
    python3 prerender.py --check    # report what would be built, no API calls

stdlib only.
"""
import argparse, base64, hashlib, json, os, sys, urllib.error, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROMPTS = ROOT / "prompts" / "prompts.json"
OUT = ROOT / "assets" / "audio"
MANIFEST = ROOT / "assets" / "manifest.json"
API = "https://api.sarvam.ai/text-to-speech"


def api_key():
    k = os.environ.get("SARVAM_API_KEY", "").strip()
    if k:
        return k
    env = ROOT / ".env"
    for line in env.read_text().splitlines():
        if line.strip().startswith("SARVAM_API_KEY"):
            return line.split("=", 1)[1].strip().strip("\"'")
    sys.exit("SARVAM_API_KEY missing")


def key_for(lang, text, voice):
    h = hashlib.sha256()
    h.update("|".join([voice["model"], voice["speaker"], lang, "1.0", text]).encode())
    return h.hexdigest()[:16]


def synth(text, lang, voice):
    body = {
        "text": text,
        "language_code": {"ta": "ta-IN", "hi": "hi-IN", "en": "en-IN"}[lang],
        "model": voice["model"],
        "speaker": voice["speaker"],
        "pace": 1.0,
        "output_audio_codec": "mp3",
        "speech_sample_rate": 22050,
    }
    req = urllib.request.Request(
        API, data=json.dumps(body).encode(),
        headers={"api-subscription-key": api_key(), "Content-Type": "application/json"},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return base64.b64decode(json.load(r)["audios"][0])
    except urllib.error.HTTPError as e:
        sys.exit(f"{lang} HTTP {e.code}: {e.read().decode(errors='replace')[:300]}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()

    cfg = json.loads(PROMPTS.read_text(encoding="utf-8"))
    prompts, voices, langs = cfg["prompts"], cfg["voice"], cfg["languages"]
    manifest = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else {}

    built = skipped = chars = 0
    for lang in langs:
        voice = voices[lang]
        (OUT / lang).mkdir(parents=True, exist_ok=True)
        for pid, texts in prompts.items():
            text = texts[lang]
            chars += len(text)
            h = key_for(lang, text, voice)
            entry = manifest.get(f"{lang}/{pid}")
            dest = OUT / lang / f"{pid}.mp3"
            if not a.force and entry == h and dest.exists():
                skipped += 1
                continue
            if a.check:
                print(f"would build {lang}/{pid}  {len(text):3d} chars  {voice['speaker']}")
                continue
            dest.write_bytes(synth(text, lang, voice))
            manifest[f"{lang}/{pid}"] = h
            built += 1
            print(f"{lang}/{pid}.mp3  {len(text):3d} chars  {voice['model']} {voice['speaker']}")

    if a.check:
        print(f"\n{len(prompts)} prompts x {len(langs)} languages, {chars} chars total")
        return

    MANIFEST.parent.mkdir(exist_ok=True)
    MANIFEST.write_text(json.dumps(manifest, indent=1, sort_keys=True))
    print(f"\nbuilt {built}, skipped {skipped} unchanged, {chars} chars processed")
    print("cost at v4-flash ₹2/1k, v3 ₹3/1k is in the run above; see FLOW.md")


if __name__ == "__main__":
    main()
