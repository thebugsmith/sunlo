/* Sunlo, hands free voice flow.
   Speak, it listens. It speaks, you answer. Only the consent and start are taps. */

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// Bump together with the ?v= in index.html whenever js, css or a recorded line
// changes, so Cloudflare cannot answer with yesterday's file.
const ASSET_V = "13";

/* A phone knows where it stands. A computer asks wifi, which is a city block
   or a city out, and often says nothing at all, so the street step has to
   fall back to a name search. Say that up front instead of looking broken. */
const IS_PHONE = (() => {
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|IEMobile|Opera Mini|Windows Phone/i.test(ua)) return true;
  if (navigator.userAgentData && typeof navigator.userAgentData.mobile === "boolean")
    return navigator.userAgentData.mobile;
  return matchMedia("(hover: none)").matches && matchMedia("(pointer: coarse)").matches;
})();

// set while a recording runs, so typing can stop the mic; see stopListening()
let listenAbort = null;
// bumped on every keystroke, so a late answer can tell it was typed over
let typeStamp = 0;

const CFG = {
  silenceMs: 1400,      // stop after this much quiet, once speech started
  minMs: 700,
  noSpeechMs: 7000,     // give up if nothing is said
  maxShort: 15000,
  maxLong: 60000,
  mic: 0.020
};

const S = {
  lang: null, profile: { name: "" }, cats: [], complaint: null,
  streets: [], street: null, photo: null, coords: null, geoErr: null,
  micStream: null, camStream: null, ac: null,
  listening: false, spoke: false, step: 0, manual: false,
  device: "", lastSpoken: ""
};

let PROMPTS = {};
let player = new Audio();
player.preload = "auto";

/* ------------------------------------------------------------ tiny helpers */
const show = (name) => ["consent", "standby", "run", "done", "history"].forEach((n) =>
  $("#screen-" + n).classList.toggle("hide", n !== name));

const setOrb = (state, text) => {
  const o = $("#orb");
  o.className = state;
  $("#orbtext").textContent = text || state;
};
const setCaption = (t) => { $("#caption").textContent = t || ""; };
const setState = (t, cls) => { $("#run-state").textContent = t || ""; $("#run-state").className = "state " + (cls || ""); };
const card = (id, on) => $("#card-" + id).classList.toggle("hide", !on);
const stepLabel = (n, total) => { $("#stepno").textContent = `Step ${n} of ${total}`; };

const LANG_LABEL = { ta: "தமிழ்", hi: "हिंदी", en: "EN" };
function setLangPill() { $("#langpill").textContent = LANG_LABEL[S.lang] || "EN"; }

function beep(freq = 640, ms = 110) {
  const ac = S.ac; if (!ac) return;
  const o = ac.createOscillator(), g = ac.createGain();
  o.frequency.value = freq; o.type = "sine";
  g.gain.value = 0.0001;
  o.connect(g); g.connect(ac.destination);
  const t = ac.currentTime;
  g.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
  o.start(t); o.stop(t + ms / 1000 + 0.02);
}

/* ------------------------------------------------------------ audio out */
function playUrl(url, timeoutMs = 20000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => res(), timeoutMs);   // never let playback stall the flow
    player.onended = () => { clearTimeout(t); res(); };
    player.onerror = () => { clearTimeout(t); rej(new Error("audio")); };
    player.src = url;
    player.play().catch((e) => { clearTimeout(t); rej(e); });
  });
}
async function speakDynamic(text, lang) {
  S.lastSpoken = text || "";
  try {
    const r = await fetch("/api/tts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, lang })
    });
    if (!r.ok) throw new Error("tts");
    const blob = await r.blob();
    await playUrl(URL.createObjectURL(blob));
  } catch (e) { /* silence is better than a crash */ }
}
async function say(id, lang) {
  const l = lang || S.lang || "en";
  setOrb("speaking", "Speaking…");
  S.lastPromptId = id;             // so a language switch can ask the same question again
  S.lastPromptAt = Date.now();
  S.lastSpoken = PROMPTS[id] ? PROMPTS[id][l] : "";
  try {
    // ASSET_V is part of the URL so a re-recorded line is never served from the
    // edge cache, which holds audio for a year.
    await playUrl(`/audio/${l}/${id}.mp3?v=${ASSET_V}`);
  } catch (e) {
    await speakDynamic(PROMPTS[id] ? PROMPTS[id][l] : "", l);
  }
  await new Promise((r) => setTimeout(r, 450));   // let the speaker tail die before the mic opens
}

/* ------------------------------------------------------------ api */
async function api(path, opts) {
  const r = await fetch(path, opts);
  const ct = r.headers.get("content-type") || "";
  const body = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) {
    const err = new Error((body && body.error) || r.status);
    err.status = r.status;
    err.body = body;              // callers need the reason, not only the number
    throw err;
  }
  return body;
}
async function stt(blob, mode, lang) {
  const fd = new FormData();
  fd.append("file", blob, "clip.webm");
  fd.append("mode", mode || "translate");
  fd.append("lang", lang || "unknown");
  return api("/api/stt", { method: "POST", body: fd });
}

/* ------------------------------------------------------------ audio in */
function listen(opts = {}) {
  return new Promise((resolve) => {
    if (!S.micStream) return resolve({ error: "no mic" });
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "";
    let rec;
    try { rec = new MediaRecorder(S.micStream, mime ? { mimeType: mime } : undefined); }
    catch (e) { return resolve({ error: "recorder" }); }

    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    let closed = false;
    let cancelled = false;
    const ac = S.ac;
    const src = ac.createMediaStreamSource(S.micStream);
    const an = ac.createAnalyser(); an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    const started = Date.now();
    let lastLoud = Date.now();
    S.spoke = false;
    S.listening = true;
    setOrb("listening", "Speak now");

    const finish = () => {
      if (rec.state === "recording") rec.stop();
    };
    const tick = () => {
      if (!S.listening) { if (!closed) { closed = true; try { src.disconnect(); } catch (e) {} } return; }
      an.getFloatTimeDomainData(buf);
      let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const now = Date.now();
      if (rms > CFG.mic) {
        lastLoud = now;
        if (!S.spoke) { S.spoke = true; setCaption(""); }
      }
      const total = now - started;
      if (S.spoke && now - lastLoud > CFG.silenceMs) return finish();
      if (!S.spoke && total > CFG.noSpeechMs) return finish();
      if (total > (opts.maxMs || CFG.maxShort)) return finish();
      requestAnimationFrame(tick);
    };

    rec.onstop = async () => {
      S.listening = false;
      listenAbort = null;
      closed = true;
      try { src.disconnect(); } catch (e) {}
      if (cancelled) return resolve({ cancelled: true });
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      if (!S.spoke || blob.size < 2500) return resolve({ empty: true });
      setOrb("thinking", "Thinking…");
      try {
        const r = await stt(blob, opts.mode, opts.lang);
        // the mic sometimes catches the tail of our own speaker: drop a transcript
        // that is mostly the line we just said, and listen once more
        if (!opts.noEcho && !opts._retry && isEcho(r.transcript, S.lastSpoken)) {
          return resolve(await listen({ ...opts, _retry: true }));
        }
        // "change the language to tamil", said at any step that expects a short
        // answer. Free text steps pass noSwitch, a complaint can name a language.
        if (await maybeSwitchLanguage(r.transcript, opts)) {
          return resolve(await listen({ ...opts, lang: opts.lang ? S.lang : opts.lang, _switched: true }));
        }
        resolve(r);
      } catch (e) { resolve({ error: e.message }); }
    };

    rec.start(120);
    listenAbort = () => { cancelled = true; if (rec.state === "recording") rec.stop(); };
    beep(560);
    tick();
  });
}

/* A short answer can also be a request to talk in another language. Switch,
   ask the same question again in it, and let the caller listen once more.
   Returns the new language code, or null when nothing changed. */
async function maybeSwitchLanguage(text, opts) {
  if (!opts || opts.noSwitch || opts._switched) return null;
  const sw = Intent.langSwitch(text);
  if (!sw || sw === S.lang) return null;
  S.lang = sw;
  try { localStorage.setItem("pgr.lang", sw); } catch (e) {}
  setLangPill();
  setCaption("");
  if (S.lastPromptId && Date.now() - (S.lastPromptAt || 0) < 15000) await say(S.lastPromptId);
  return sw;
}

/* Somebody started typing, or tapped a row: get the mic out of the way and let
   the pending listen() resolve as cancelled instead of waiting for a timeout. */
function stopListening() {
  const a = listenAbort;
  listenAbort = null;
  if (a) a();
}

async function ask(id, opts = {}) {
  await say(id);
  return listen(opts);
}

/* Spot our own voice leaking into the microphone. A short answer is never an
   echo: "Tamil", "yes", "two" are real replies that happen to be words from the
   question just asked, and the old min() ratio scored those as a perfect match,
   which chewed through the language answer three or four times. An echo repeats
   most of the line we said, so measure how much of that line came back. */
function words(t) {
  return (t || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 1);
}
function isEcho(said, spoken) {
  const A = new Set(words(said)), B = new Set(words(spoken));
  if (A.size < 3 || !B.size) return false;
  let hit = 0;
  for (const w of A) if (B.has(w)) hit++;
  return hit / B.size > 0.35;
}

/* one small LLM call for the short answers rules get wrong */
async function interpret(kind, text, max) {
  try {
    return await api("/api/interpret", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, text, max, lang: S.lang || "en" })
    });
  } catch (e) { return {}; }
}

async function yesNo(text) {
  const t = (text || "").trim();
  if (!t) return null;
  if (isYes(t)) return true;
  if (isNo(t)) return false;
  const j = await interpret("yesno", t);
  return typeof j.yes === "boolean" ? j.yes : null;
}

/* ------------------------------------------------------------ language */
const LANG_OF = { "ta-IN": "ta", "hi-IN": "hi", "en-IN": "en" };
function pickLang(r) {
  const t = (r && r.transcript) || "";
  const byWord = Intent.language(t);          // "Tamil", "தமிழ்", "हिंदी" ...
  if (byWord) return byWord;
  const det = LANG_OF[r && r.language_code];
  if (det && (r.language_probability || 0) > 0.85) return det;
  return null;
}

/* ------------------------------------------------------------ history */
/* "Show my past complaints" opens the list. "My complaint is there is no water"
   must not: the singular noun is how people start a complaint. So the bare form
   needs the plural, or an explicit ask verb, and the sentence has to be short. */
const HIST_RE = /(show|list|see|open|view|display|what are)\b[^.]{0,40}\b(complaints?|grievances?|reports?|history)\b|(my|past|previous|old|earlier)\s+(complaints|grievances|reports)\b|complaints?\s+(list|history)|புகார்\s*பட்டியல்|पिछली\s*शिकायत|मेरी\s*शिकायतें/i;
function isHistoryAsk(t) {
  const s = String(t || "").trim();
  if (!s || !HIST_RE.test(s)) return false;
  return s.split(/\s+/).length <= 9;     // a request is short, a complaint is not
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function openHistory() {
  show("history");
  $("#hist-list").innerHTML = "";
  $("#hist-empty").textContent = "Loading…";
  try {
    const d = await api("/pgr/api/complaints?device=" + encodeURIComponent(S.device));
    renderHistory(d.complaints || []);
  } catch (e) {
    $("#hist-empty").textContent = "Could not load: " + e.message;
  }
}

function renderHistory(rows) {
  $("#hist-list").innerHTML = rows.map((c) => `
    <li>
      ${c.photo ? `<img src="/media/${esc(c.photo)}" alt="">` : ""}
      <div class="meta">
        <div class="t">${esc(c.title)}</div>
        <div class="d">${esc(c.createdAt)}${c.street ? " · " + esc(c.street) : ""}</div>
        <div class="n">${esc(c.complaintNumber)}</div>
      </div>
    </li>`).join("");
  $("#hist-count").textContent = rows.length ? `${rows.length} filed` : "";
  $("#hist-empty").textContent = rows.length ? "" : "Nothing filed from this phone yet.";
  if (rows.length) say("P31_HISTORY"); else say("P32_NO_HISTORY");
}

/* ------------------------------------------------------------ answers */
/* Short answers are parsed by web/intent.js: pure rules, no model, no network.
   It covers yes/no, choice numbers and the language name in Tamil, Hindi and
   English, including romanised ASR output and common misspellings. */
const isYes = (t) => Intent.yesNo(t, S.lang || "en") === "yes";
const isNo = (t) => Intent.yesNo(t, S.lang || "en") === "no";
function parseNumber(t, max) { return Intent.number(t, max || 6, S.lang || "en"); }

/* ------------------------------------------------------------ permissions */
function humanErr(e) {
  if (!e) return "failed";
  if (e.name === "NotAllowedError") return "blocked";
  if (e.name === "NotFoundError") return "not found";
  return e.name || "failed";
}
function geo() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error("no geo"));
    const done = (fn, v) => { clearTimeout(t); fn(v); };
    const t = setTimeout(() => rej(new Error("geo timeout")), 11000);   // belt and braces
    navigator.geolocation.getCurrentPosition(
      (p) => done(res, { lat: p.coords.latitude, lng: p.coords.longitude }),
      (e) => done(rej, e),
      { enableHighAccuracy: IS_PHONE, timeout: 10000, maximumAge: 30000 });
  });
}

/* The three rows on the consent screen carry a live state: a green check when
   the browser has already granted it, a warning triangle when it has not. The
   query API lets us paint the truth before the user taps anything, and again
   when they grant it from inside the browser. */
const PERM_NAMES = { mic: "microphone", geo: "geolocation", cam: "camera" };
function markPerm(key, ok) {
  const el = document.querySelector(`#needs li[data-perm="${key}"] .mark`);
  if (!el) return;
  el.textContent = ok ? "✓" : "⚠";
  el.classList.toggle("ok", !!ok);
  el.classList.toggle("warn", !ok);
}
async function paintPerms() {
  for (const [key, name] of Object.entries(PERM_NAMES)) {
    try {
      const st = await navigator.permissions.query({ name });
      markPerm(key, st.state === "granted");
      st.onchange = () => markPerm(key, st.state === "granted");
    } catch (e) { /* Firefox and Safari do not expose camera or mic state */ }
  }
}

/* One tip, two sentences, the same opener on both: a phone is the good case,
   a laptop has no GPS, so its street is found by name rather than by fix. */
function paintDevice() {
  const note = $("#device-note");
  if (IS_PHONE) {
    note.textContent = "Phones work best: the mic, camera and location are all there. " +
      "Turn GPS on before you start, it makes the street selection process smooth.";
    return;
  }
  note.innerHTML = "<b>Phones work best.</b> A computer's location is a rough guess from wifi, " +
    "so on a laptop you pick your street by name. The mic and camera still work.";
}

async function giveAccess() {
  const btn = $("#give-access");
  btn.disabled = true;
  $("#perm-state").textContent = "Asking the browser…";
  const rows = [];

  try {
    S.micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    rows.push(["Microphone", true, "allowed"]);
  } catch (e) { rows.push(["Microphone", false, humanErr(e)]); }
  markPerm("mic", !!S.micStream);

  let camOk = false;
  try {
    const c = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } } });
    c.getTracks().forEach((t) => t.stop());
    camOk = true;
    rows.push(["Camera", true, "allowed"]);
  } catch (e) { rows.push(["Camera", false, humanErr(e)]); }
  markPerm("cam", camOk);

  try {
    S.coords = await geo();
    rows.push(["Location", true, `${S.coords.lat.toFixed(4)}, ${S.coords.lng.toFixed(4)}`]);
  } catch (e) { rows.push(["Location", false, e.code === 1 ? "blocked" : "GPS off"]); }
  markPerm("geo", !!S.coords);

  $("#perm-list").innerHTML = rows.map(([n, ok, why]) =>
    `<li class="${ok ? "yes" : "no"}">${ok ? "✓" : "✗"} ${n}: ${why}</li>`).join("");

  if (!S.micStream) {
    $("#perm-state").textContent = "Microphone is required. Allow it in the site settings, then reload.";
    btn.disabled = false;
    return;
  }
  $("#perm-state").textContent = "";
  show("standby");
  $("#standby-state").textContent = S.coords
    ? "Location is ready. Tap the circle."
    : "Location is off. Tap the circle, and turn on GPS at the street step.";
}

/* ------------------------------------------------------------ flow */
async function startFlow() {
  show("run");
  setLangPill();
  // unlock audio + create the shared AudioContext inside the gesture
  try {
    S.ac = new (window.AudioContext || window.webkitAudioContext)();
    if (S.ac.state === "suspended") S.ac.resume().catch(() => {});   // never await this, it can hang without a gesture
    await playUrl("data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=", 1500);
  } catch (e) {}
  setCaption("");

  if (!S.lang) {                        // asked once per device, then remembered
    stepLabel(1, 5);
    await say("P00_LANG", "en");
    let r = await listen({ mode: "transcribe", noEcho: true });
    let lang = pickLang(r);
    if (!lang) {
      await say("P00_LANG", "en");
      r = await listen({ mode: "transcribe", noEcho: true });
      lang = pickLang(r);
    }
    S.lang = lang || "en";
    localStorage.setItem("pgr.lang", S.lang);
    setLangPill();
    await say("P22_SWITCHED", S.lang);
  }
  if (S.profile.name) return doComplaint();
  return doName();
}

async function doName() {
  stepLabel(2, 5);
  setCaption("Say your name after the beep.");
  const r = await ask("P23_NAME", { mode: "transcribe", lang: S.lang });
  let parsed = Intent.name(r.transcript);
  let name = parsed.name;
  if (!name) {
    await say("P04_AGAIN");
    const r2 = await listen({ mode: "transcribe", lang: S.lang });
    parsed = Intent.name(r2.transcript);
    name = parsed.name;
    r.transcript = r2.transcript || "";
  }
  if (!name) { setCaption("Type your name below."); card("name", true); return; }
  if (!parsed.clean) {                        // still looks like a sentence: ask the model
    const j = await interpret("name", r.transcript);
    if (j.name) name = j.name;
  }

  $("#name-input").value = name;
  card("name", true);
  setCaption(name);
  await speakDynamic(`${name}. ${PROMPTS.P30_NAME_CONFIRM[S.lang]}`, S.lang);
  let a = await listen({ mode: "transcribe", lang: S.lang });
  let verdict = await yesNo(a.transcript);
  if (verdict === true) return acceptName(name);
  if (verdict === false) { card("name", false); return doName(); }

  await speakDynamic(PROMPTS.P30_NAME_CONFIRM[S.lang], S.lang);
  a = await listen({ mode: "transcribe", lang: S.lang });
  verdict = await yesNo(a.transcript);
  if (verdict === true) return acceptName(name);
  setCaption("Tap “That is me” if the name above is right.");
}

function acceptName(name) {
  S.profile.name = name;
  localStorage.setItem("pgr.profile", JSON.stringify(S.profile));
  card("name", false);
  setCaption("");
  return doComplaint();
}

async function doComplaint() {
  stepLabel(3, 5);
  setCaption("");
  $("#run-hint").classList.remove("hide");
  await say("P01_GREET");
  let r = await listen({ mode: "translate", maxMs: CFG.maxLong, noSwitch: true });
  $("#run-hint").classList.add("hide");
  if (r.empty || !r.transcript) {
    await say("P04_AGAIN");
    r = await listen({ mode: "translate", maxMs: CFG.maxLong, noSwitch: true });
  }
  if (r.empty || !r.transcript) {
    setCaption("Type the complaint below.");
    card("complaint", true);
    return;
  }
  if (isHistoryAsk(r.transcript)) return openHistory();   // "show my complaints"
  return structureAndConfirm(r.transcript);
}

/* Nothing understood twice. Put the words we did get into the form and let the
   user finish by hand instead of leaving the screen on an error. */
function manualComplaint(text, why) {
  setOrb("idle", "Type");
  setState("");
  setCaption(why && why.not_complaint
    ? "This line takes civic complaints. Type yours below."
    : "I could not read that. Type it below.");
  if (text) $("#f-details").value = text;
  card("complaint", true);
}

async function structureAndConfirm(text, hint, attempt) {
  attempt = attempt || 0;
  setOrb("thinking", "Filling the form…");
  setCaption(text);
  let j;
  try {
    j = await api("/api/structure", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, lang: S.lang, hint: hint || "" })
    });
  } catch (e) {
    setState("");
    const why = (e && e.body) || {};
    // "I need to go home" is not a complaint. Say what this line is for instead
    // of pretending we misheard, and give the user one more try.
    if (attempt < 1) {
      setOrb("idle", why.not_complaint ? "Hmm" : "Again");
      setCaption("");
      await say(why.not_complaint ? "P35_NOT_COMPLAINT" : "P04_AGAIN");
      const again = await listen({ mode: "translate", maxMs: CFG.maxLong, noSwitch: true });
      if (again.transcript && !again.empty) {
        return structureAndConfirm(again.transcript, hint, attempt + 1);
      }
    }
    return manualComplaint(text, why);
  }
  S.complaint = j;
  S.rawText = text;
  await renderComplaint(j);
  card("complaint", true);
  setOrb("idle", "Check");
  await say("P09_CONFIRM");
  const a = await listen({ mode: "transcribe", lang: S.lang });
  const verdict = await yesNo(a.transcript);
  if (verdict === true) { card("complaint", false); return doLocation(); }
  if (verdict === false) {
    await say("P19_EDIT");
    const fix = await listen({ mode: "translate", noSwitch: true });
    if (fix.transcript) return structureAndConfirm(text + ". Correction: " + fix.transcript, text);
  }
  setCaption("Tap Correct, or say what to change.");
}

async function renderComplaint(j) {
  await loadCats();
  $("#f-group").value = String(j.group_id);
  fillSubtypes(j.group_id);
  $("#f-subtype").value = String(j.subtype_id);
  $("#f-details").value = j.details || "";
  setCaption(j.title || j.details || "");
}

async function loadCats() {
  if (S.cats.length) return;
  const d = await api("/pgr/api/getComplaintCategories");
  S.cats = d.ComplaintCategoryListResult || [];
  $("#f-group").innerHTML = S.cats.map((c) => `<option value="${c.groupid}">${c.groupname}</option>`).join("");
  fillSubtypes();
}
function fillSubtypes(gid) {
  const g = S.cats.find((c) => String(c.groupid) === String(gid || $("#f-group").value));
  $("#f-subtype").innerHTML = (g ? g.group : []).map((s) => `<option value="${s.id}">${s.complaintname}</option>`).join("");
}

async function doLocation() {
  stepLabel(4, 5);
  card("street", true);
  setOrb("idle", "Pick");
  setCaption("Finding your street…");
  if (!S.coords) { try { S.coords = await geo(); } catch (e) { S.geoErr = e; } }
  if (!S.coords) return locationOff();
  await loadStreets();
}

/* No fix. Say it, show the button, and wait: the only way out of a GPS that
   was off at the start is to ask the browser again after the user turns it on. */
async function locationOff() {
  markPerm("geo", false);
  $("#loc-off").classList.remove("hide");
  $("#street-list").innerHTML = "";
  $("#loc-hint").textContent = !IS_PHONE
    ? "A computer's location comes from wifi and is often wrong. Search for your street below, or tap to try anyway."
    : (S.geoErr && S.geoErr.code === 1
      ? "It is blocked for this site. Allow it in the browser, then tap."
      : "Turn on GPS and tap Detect location, or just say your street name.");
  setOrb("idle", "GPS");
  // No fix is not a dead end any more: ask for the street name straight away and
  // leave Detect location on screen for anyone who would rather use GPS.
  await say("P34_LOC_OFF").catch(() => {});
  return askStreetName(0, true);
}

async function detectLocation() {
  const b = $("#detect-loc");
  b.disabled = true;
  b.textContent = "Detecting…";
  setCaption("Getting your location…");
  S.coords = null;
  try { S.coords = await geo(); } catch (e) { S.geoErr = e; }
  b.disabled = false;
  b.textContent = "Detect location";
  if (!S.coords) {
    const denied = S.geoErr && (S.geoErr.code === 1 || S.geoErr.name === "NotAllowedError" ||
      /denied/i.test(S.geoErr.message || ""));
    $("#loc-hint").textContent = denied
      ? "It is blocked for this site. Allow it in the browser, then tap again."
      : "Still no fix. Check that GPS is on, then tap again.";
    setCaption("");
    return;
  }
  markPerm("geo", true);
  $("#loc-off").classList.add("hide");
  await loadStreets();
}

async function loadStreets() {
  setCaption("Finding your street…");
  let list = [];
  try {
    const d = await api(`/pgr/api/streets?lat=${S.coords.lat}&lng=${S.coords.lng}`);
    list = d.streets || [];
  } catch (e) {}
  if (!list.length && S.complaint && S.complaint.location_text) {
    const words = S.complaint.location_text.replace(/[^\p{L}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
    for (const n of [3, 2, 1]) {                     // 3 words is often too strict for ArcGIS
      if (words.length < n) continue;
      try {
        const d = await api("/pgr/api/streets/search?q=" + encodeURIComponent(words.slice(0, n).join(" ")));
        if ((d.streets || []).length) { list = d.streets; break; }
      } catch (e) {}
    }
  }
  if (!list.length) {
    setCaption(!IS_PHONE
      ? "Location on a computer is a rough guess. Search for your street below."
      : "No street found near you. Search below, or tap one.");
    setOrb("idle", "Pick");
    return;
  }
  S.streets = list.slice(0, 6);
  if (S.streets.length) renderStreets();
  setOrb("idle", "Pick");
  if (S.streets.length === 1) {                 // nothing to choose, just take it
    setCaption(S.streets[0].road_name);
    return pickStreet(0);
  }
  return askStreetName(0);
}

/* Three ways to name a street: say it, say a number from the list on screen, or
   type. Saying a name searches ArcGIS and shows what matched, then the number
   is asked for the same way it always was. */
async function askStreetName(attempt, alreadyAsked) {
  setOrb("idle", "Pick");
  setCaption(S.streets.length
    ? "Tap a street, say its number, or type a name."
    : (!IS_PHONE
      ? "Location on a computer is a rough guess. Say the name, or type it below."
      : "No street found near you. Say the name, or type it below."));
  const stamp = typeStamp;
  const r = alreadyAsked
    ? await listen({ mode: "translate" })     // the line we just said asked for it
    : await ask("P36_STREET_NAME", { mode: "translate" });
  if (!r || r.cancelled || typeStamp !== stamp) return;   // they typed instead
  const said = (r.transcript || "").trim();
  if (!said) { setCaption("Tap your street, or type to search."); return; }

  const n = parseNumber(said, Math.max(S.streets.length, 6));
  if (n && S.streets[n - 1]) return pickStreet(n - 1);

  const found = await searchStreets(said);
  if (!found) {
    if (attempt < 1) return askStreetName(attempt + 1);
    setCaption("Type the street name below.");   // say(empty) would loop
    return;
  }
  const picked = await numberFromVoice();
  if (!picked) setCaption("Tap your street, or type to search.");
}

/* ArcGIS matches the whole string, so a spoken address walks off the end of it:
   "Balamurugan Nagar First Street" finds nothing while "Balamurugan Nagar"
   finds twelve. Strip the full stop the recogniser adds, then drop trailing
   words until a query answers, and stop at two words. */
async function searchStreets(q) {
  const clean = String(q || "").replace(/[.,!?;:"'`]+$/g, "").replace(/^(in|at|on|near|the)\s+/i, "").trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  const tries = [];
  for (let n = Math.min(parts.length, 6); n >= 2; n--) tries.push(parts.slice(0, n).join(" "));
  tries.push(parts[0]);
  for (const t of tries.slice(0, 4)) {
    if (t.length < 3) continue;
    setCaption("Searching for " + t + "…");
    const d = await api("/pgr/api/streets/search?q=" + encodeURIComponent(t)).catch(() => null);
    const list = (d && d.streets) || [];
    if (!list.length) continue;
    S.streets = list.slice(0, 6);
    renderStreets();
    setOrb("idle", "Pick");
    return true;
  }
  S.streets = [];                    // stale rows from the last search would lie
  $("#street-list").innerHTML = "";
  setOrb("idle", "Pick");
  setCaption("No street matched " + clean + ". Type it below.");
  return false;
}

/* The list is on screen and numbered. Ask for a number twice, then give up and
   leave it to a tap. Returns true when a street was taken. */
async function numberFromVoice() {
  for (let tries = 0; tries < 2; tries++) {
    const stamp = typeStamp;
    const r = await ask(tries ? "P26_NUM_AGAIN" : "P25_STREET_NUM", { mode: "transcribe", lang: S.lang });
    if (r && r.cancelled) return false;
    if (typeStamp !== stamp) return false;          // typing took over, leave the list
    const said = (r && r.transcript || "").trim();
    if (!said) continue;
    let n = parseNumber(said, S.streets.length);
    if (n == null) {
      const j = await interpret("number", said, S.streets.length);
      n = j.number;
    }
    if (n && S.streets[n - 1]) { await pickStreet(n - 1); return true; }
  }
  return false;
}

/* Typing wins over talking. The first keystroke or a tap in the box stops the
   mic, and the matches follow as they type, so Find is only a fallback. */
function wireStreetSearch() {
  const input = $("#street-q");
  let timer = null;
  const run = async () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) return;
    if (await searchStreets(q)) setCaption("Tap your street below.");
  };
  input.oninput = () => {
    stopListening();
    typeStamp++;
    setOrb("idle", "Pick");
    clearTimeout(timer);
    if (input.value.trim().length < 3) return;
    timer = setTimeout(run, 350);
  };
  input.onfocus = () => { stopListening(); typeStamp++; setOrb("idle", "Pick"); };
  input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } };
  $("#street-search").onclick = run;
}

function renderStreets() {
  $("#street-list").innerHTML = S.streets.map((s, i) =>
    `<li data-i="${i}"><span>${s.road_name}${s.type ? " · " + s.type : ""}</span></li>`).join("");
  $$("#street-list li").forEach((el) => el.onclick = () => pickStreet(+el.dataset.i));
}

async function pickStreet(i) {
  stopListening();
  S.street = S.streets[i];
  $$("#street-list li").forEach((el, k) => el.classList.toggle("on", k === i));
  setCaption(`${S.street.road_name}`);
  await say("P28_OK");
  return doPhoto();
}

/* ------------------------------------------------------------ camera */
async function startCamera() {
  try {
    S.camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }
    });
    $("#cam").srcObject = S.camStream;
    await $("#cam").play();
    $("#cam-start").classList.add("hide");
    return true;
  } catch (e) {
    $("#cam-start").classList.remove("hide");
    setCaption("Camera did not start. Tap “Start camera”, or choose a file.");
    return false;
  }
}
function stopCamera() {
  if (S.camStream) { S.camStream.getTracks().forEach((t) => t.stop()); S.camStream = null; }
}

async function doPhoto() {
  stepLabel(5, 5);
  card("street", false);
  card("complaint", false);
  card("photo", true);
  await startCamera();
  await say("P27_PHOTO_TAP");
  setOrb("idle", "Photo");
  setCaption("Tap “Take picture”.");
}

function shoot() {
  const v = $("#cam");
  if (!v.videoWidth) { setCaption("Camera is not ready. Choose a file instead."); return; }
  const scale = Math.min(1, 1400 / v.videoWidth);
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * scale);
  c.height = Math.round(v.videoHeight * scale);
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  S.photo = c.toDataURL("image/jpeg", 0.8);
  $("#photo-prev").src = S.photo;
  $("#photo-prev").classList.remove("hide");
  stopCamera();
  setCaption("Photo added. Submitting…");
  setTimeout(submit, 700);
}

async function photoFromFile(file) {
  if (!file) return;
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  S.photo = c.toDataURL("image/jpeg", 0.8);
  $("#photo-prev").src = S.photo;
  $("#photo-prev").classList.remove("hide");
  setCaption("Photo added. Submitting…");
  setTimeout(submit, 700);
}

/* ------------------------------------------------------------ submit */
async function submit() {
  if (!S.street) return setCaption("Pick a street first.");
  const gid = $("#f-group").value, sid = $("#f-subtype").value;
  const group = S.cats.find((c) => String(c.groupid) === gid);
  const sub = group && group.group.find((s) => String(s.id) === sid);
  if (!sub) return setCaption("Pick a complaint type first.");
  const details = $("#f-details").value.trim() || (S.complaint && S.complaint.details) || "";
  if (details.length < 10) return setCaption("Details are too short.");

  setOrb("thinking", "Submitting…");
  await say("P11_SUBMIT");
  const payload = {
    ComplainantName: S.profile.name || "Citizen",
    ComplainantAddr: S.street.road_name,
    MobileNo: "", Email: "",
    ComplaintTitle: sub.complaintname,
    ComplaintType: String(sub.id),
    ComplaintDetails: details,
    StreetId: String(S.street.road_id),
    Comp_Image: S.photo || "",
    latitude: S.coords ? String(S.coords.lat) : "",
    longtitude: S.coords ? String(S.coords.lng) : "",
    Landmark: (S.complaint && S.complaint.location_text) || S.street.road_name,
    gender: "male"
  };
  try {
    const r = await api("/pgr/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Device-Id": S.device },
      body: new URLSearchParams(payload).toString()
    });
    $("#complaint-no").textContent = r.complaintNumber || "N/A";
    $("#done-sub").textContent = `${sub.complaintname} · ${S.street.road_name}`;
    show("done");
    setOrb("idle", "Done");
    await say("P12_DONE");
    await say("P14_THANKS");
    await new Promise((res) => setTimeout(res, 2200));   // let the number be read
    if (!$("#screen-done").classList.contains("hide")) backToReady(r.complaintNumber);
  } catch (e) {
    setOrb("idle", "Failed");
    setCaption("Submit failed: " + e.message);
    await say("P13_FAIL");
  }
}

/* ------------------------------------------------------------ wiring */
/* After the final line the app goes back to the mic page by itself, so the next
   complaint starts from the same place without hunting for a button. */
function backToReady(no) {
  resetAll();
  show("standby");
  $("#start").disabled = false;
  $("#standby-state").textContent = no
    ? `Complaint ${no} filed. Tap the circle to report another.`
    : "Tap the circle to report another.";
}

function resetAll() {
  S.complaint = null; S.street = null; S.streets = []; S.photo = null; S.coords = null; S.geoErr = null;
  $("#photo-prev").classList.add("hide");
  $("#loc-off").classList.add("hide");
  ["name", "complaint", "street", "photo"].forEach((c) => card(c, false));
  $("#name-input").value = ""; $("#f-details").value = "";
  setCaption(""); setState("");
}

function boot() {
  PROMPTS = {};
  fetch("/prompts.json").then((r) => r.json()).then((d) => { PROMPTS = d.prompts; }).catch(() => {});
  try { Object.assign(S.profile, JSON.parse(localStorage.getItem("pgr.profile") || "{}")); } catch (e) {}
  S.device = localStorage.getItem("pgr.device") ||
    (crypto.randomUUID ? crypto.randomUUID() : "dev-" + Date.now());
  localStorage.setItem("pgr.device", S.device);
  S.lang = localStorage.getItem("pgr.lang") || null;
  if (S.lang) setLangPill();
  loadCats().catch(() => {});
  setTimeout(() => { if (!S.cats.length) loadCats().catch(() => {}); }, 1500);

  $("#give-access").onclick = giveAccess;
  $("#my-complaints").onclick = openHistory;
  $("#hist-mic").onclick = () => { resetAll(); startFlow(); };   // mic on the history page
  $("#start").onclick = () => { $("#start").disabled = true; startFlow(); };
  $("#name-ok").onclick = () => acceptName($("#name-input").value.trim() || S.profile.name);
  $("#name-retry").onclick = () => { card("name", false); doName(); };
  $("#cmp-ok").onclick = () => { card("complaint", false); doLocation(); };
  $("#cmp-retry").onclick = () => { card("complaint", false); doName(); };
  $("#f-group").onchange = (e) => fillSubtypes(e.target.value);
  $("#street-search").onclick = null;
  wireStreetSearch();
  $("#detect-loc").onclick = detectLocation;
  $("#cam-start").onclick = startCamera;
  $("#shoot").onclick = shoot;
  $("#photo-file").onchange = (e) => photoFromFile(e.target.files[0]);
  $("#again").onclick = () => { resetAll(); show("run"); startFlow(); };

  paintPerms();     // paint the three marks before anything is tapped
  paintDevice();    // phones get a nudge, laptops get told why GPS will not help

  // returning visitor with permission already granted: skip the consent screen
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: "microphone" }).then((p) => {
      if (p.state === "granted") {
        navigator.mediaDevices.getUserMedia({ audio: true }).then((st) => {
          S.micStream = st;
          show("standby");
        }).catch(() => {});
      }
    }).catch(() => {});
  }
  if (navigator.serviceWorker) navigator.serviceWorker.register("/sw.js").catch(() => {});
}

document.addEventListener("DOMContentLoaded", boot);
