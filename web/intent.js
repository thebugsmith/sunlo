/* Local intent parser for short answers. No model, no network, no download.
   Handles yes/no, choice numbers and the language pick in Tamil, Hindi and
   English, including romanised ASR output and common misspellings.

   Language gating matters: romanised words are ambiguous across languages
   (Hindi "do" = two, English "do"), so Latin-script romanised lists are only
   used for the language the app is currently speaking. */
(function (root) {
  "use strict";

  var TAMIL = /[\u0B80-\u0BFF]/;
  var DEVANAGARI = /[\u0900-\u097F]/;

  /* ---------------------------------------------------------------- lists */
  var YES = {
    en: ["yes", "yeah", "yea", "yep", "yup", "ya", "yah", "sure", "correct", "right",
         "ok", "okay", "okey", "true", "definitely", "absolutely", "exactly", "fine",
         "yes yes", "of course", "thats right", "that is right", "that's right"],
    ta: ["ஆமா", "ஆமாம்", "ஆம்", "ஆம்னு", "சரி", "சரிதான்", "ஓகே", "ஓகேவ்", "யெஸ்",
         "சரியா", "ஆமா சரி", "ஆமாம் சரி", "சரி தான்"],
    hi: ["हाँ", "हां", "सही", "सही है", "ठीक", "ठीक है", "बिल्कुल", "जी हाँ", "जी हां",
         "यस", "ओके", "अच्छा", "हाँ जी", "हां जी"],
    ta_ro: ["aama", "aamaa", "aam", "ama", "aamam", "sari", "seri", "sare", "sari da",
            "aama da", "aamada", "yes da", "sari sari", "aama sari"],
    hi_ro: ["haan", "han", "ha", "haanji", "haan ji", "sahi", "sahi hai", "theek",
            "theek hai", "thik", "thik hai", "bilkul", "ji", "ji haan", "acha", "accha"]
  };

  var NO = {
    en: ["no", "nope", "nah", "nay", "not", "dont", "don't", "doesnt", "doesn't", "wrong",
         "incorrect", "change", "different", "false", "never", "not correct", "not right",
         "no no", "change it", "thats wrong", "that is wrong", "that's wrong"],
    ta: ["இல்ல", "இல்லை", "இல்லா", "வேண்டாம்", "வேண்டா", "வேணாம்", "தப்பு", "தவறு",
         "மாத்து", "மாத்தணும்", "நோ", "இல்லைங்க", "தப்பா", "வேற", "இல்ல இல்ல"],
    hi: ["नहीं", "नही", "ना", "मत", "गलत", "बदल", "बदलो", "बदलना", "नो", "नहीं जी",
         "गलत है", "सही नहीं"],
    ta_ro: ["illa", "ille", "illai", "illa da", "vendaam", "vendam", "venda", "thappu",
            "thapu", "tappu", "thavaru", "maathu", "maathanum", "vera", "no da"],
    hi_ro: ["nahi", "nahin", "na", "mat", "galat", "badal", "badlo", "badalna", "no ji"]
  };

  /* phrases that mean "I did not understand", not "no" */
  var UNSURE = ["dont know", "don't know", "do not know", "not sure", "no idea", "maybe",
                "perhaps", "confused", "what", "pardon", "repeat", "again",
                "theriyala", "theriyalai", "தெரியல", "தெரியல", "தெரியவில்லை",
                "pata nahi", "pata nahin", "पता नहीं", "shayad", "शायद", "samajh nahi"];

  var NUM = {
    1: {
      en: ["1", "1st", "one", "first", "number one", "first one", "the first", "option one"],
      ta: ["ஒண்ணு", "ஒன்னு", "ஒன்று", "முதல்", "முதலாவது", "ஒன்னாவது", "ஒண்ணாவது"],
      hi: ["एक", "पहला", "पहली", "पहले", "एक नंबर", "नंबर एक"],
      ta_ro: ["onnu", "onu", "ondru", "mudhal", "mudhala", "mudhalaavathu", "onnaavathu"],
      hi_ro: ["ek", "pehla", "pehli", "pehle", "number ek"]
    },
    2: {
      en: ["2", "2nd", "two", "second", "number two", "second one", "the second", "option two"],
      ta: ["ரெண்டு", "இரண்டு", "ரெண்டாவது", "இரண்டாவது"],
      hi: ["दो", "दूसरा", "दूसरी", "दूसरे", "दो नंबर", "नंबर दो"],
      ta_ro: ["rendu", "randu", "irandu", "rendaavathu", "rendavadhu", "irandaavathu"],
      hi_ro: ["do", "dusra", "doosra", "doosri", "doosre", "number do"]
    },
    3: {
      en: ["3", "3rd", "three", "third", "number three", "third one", "the third"],
      ta: ["மூணு", "மூன்று", "மூணாவது"],
      hi: ["तीन", "तीसरा", "तीसरी", "तीसरे", "तीन नंबर", "नंबर तीन"],
      ta_ro: ["moonu", "munu", "moondru", "moonaavathu"],
      hi_ro: ["teen", "teesra", "tisra", "number teen"]
    },
    4: {
      en: ["4", "4th", "four", "fourth", "number four", "fourth one", "the fourth"],
      ta: ["நாலு", "நான்கு", "நாலாவது"],
      hi: ["चार", "चौथा", "चौथी", "चार नंबर", "नंबर चार"],
      ta_ro: ["naalu", "nalu", "naanghu", "naalavathu"],
      hi_ro: ["chaar", "char", "chautha", "choutha", "number char"]
    },
    5: {
      en: ["5", "5th", "five", "fifth", "number five", "fifth one", "the fifth"],
      ta: ["அஞ்சு", "ஐந்து", "அஞ்சாவது"],
      hi: ["पांच", "पाँच", "पाचवां", "पांचवां", "पांच नंबर", "नंबर पांच"],
      ta_ro: ["anju", "anchu", "aindhu", "anjaavathu"],
      hi_ro: ["paanch", "panch", "paachva", "paanchva", "number paanch"]
    },
    6: {
      en: ["6", "6th", "six", "sixth", "number six", "sixth one", "the sixth"],
      ta: ["ஆறு", "ஆறாவது"],
      hi: ["छह", "छठा", "छठी", "छह नंबर", "नंबर छह"],
      ta_ro: ["aaru", "aru", "aaravathu"],
      hi_ro: ["chhah", "chah", "chhe", "chhatha", "number chhe"]
    }
  };

  var LANG_WORDS = {
    ta: ["tamil", "tamizh", "thamizh", "tamilu", "தமிழ்", "தமிழ்ல", "तमिल"],
    hi: ["hindi", "hindhi", "हिंदी", "हिन्दी", "இந்தி"],
    en: ["english", "inglish", "angilam", "aangilam", "ஆங்கிலம்", "अंग्रेज़ी", "अंग्रेजी"]
  };

  /* ---------------------------------------------------------------- utils */
  function norm(s) {
    return String(s == null ? "" : s)
      .toLowerCase()
      .replace(/[.,!?;:"'`]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /* collapse doubled letters so aamaa / aama / ama meet in the middle */
  function fold(s) {
    return norm(s).replace(/(.)\1+/g, "$1");
  }

  function hasIndic(s) { return TAMIL.test(s) || DEVANAGARI.test(s); }

  function lev(a, b) {
    if (a === b) return 0;
    var m = a.length, n = b.length;
    if (Math.abs(m - n) > 2) return 9;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) {
      cur[0] = i;
      for (j = 1; j <= n; j++) {
        cur[j] = Math.min(
          prev[j] + 1,
          cur[j - 1] + 1,
          prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1)
        );
      }
      prev = cur.slice();
    }
    return prev[n];
  }

  function esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function hit(text, phrase) {
    if (hasIndic(phrase)) return text.indexOf(phrase) !== -1;
    // latin phrase: whole-word-ish match so "no" does not fire inside "north"
    var re = new RegExp("(^|[^a-z0-9])" + esc(phrase) + "($|[^a-z0-9])");
    return re.test(text);
  }

  /* position of the last whole-word occurrence, so "ha" inside "change" is not a match */
  function lastPos(text, list) {
    var best = -1, i, p, re, m, last;
    for (i = 0; i < list.length; i++) {
      var ph = list[i];
      if (hasIndic(ph)) {
        p = text.lastIndexOf(ph);
        if (p > best) best = p;
      } else {
        re = new RegExp("(^|[^a-z0-9])" + esc(ph) + "(?=$|[^a-z0-9])", "g");
        last = -1;
        while ((m = re.exec(text)) !== null) last = m.index + m[1].length;
        if (last > best) best = last;
      }
    }
    return best;
  }

  /* "not correct", "is not right": a negation glued to a yes-word is a no */
  var NEG_BEFORE = /(not|dont|don't|doesnt|doesn't|isnt|isn't|never)\s+(\w+\s+){0,2}(correct|right|ok|okay|true|sure)/;

  /* transliteration-tolerant key: rendu / rendhu / randu collapse together */
  function phon(s) {
    return norm(s)
      .replace(/zh/g, "l").replace(/th/g, "t").replace(/dh/g, "d")
      .replace(/kh/g, "k").replace(/gh/g, "g").replace(/ph/g, "p").replace(/bh/g, "b")
      .replace(/ch/g, "c")
      .replace(/ee/g, "i").replace(/oo/g, "u").replace(/aa/g, "a")
      .replace(/(.)\1+/g, "$1");
  }

  function fuzzyHit(text, phrase) {
    if (hasIndic(phrase)) return false;
    var words = text.split(" ");
    var target = phon(phrase);
    if (target.indexOf(" ") !== -1) return false;
    if (target.length < 4) return false;
    for (var i = 0; i < words.length; i++) {
      var w = phon(words[i]);
      if (w.length < 4) continue;
      if (lev(w, target) <= 1) return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------- gate */
  function listsFor(kind, lang, text) {
    var src = kind === "yes" ? YES : NO;
    // English is always understood, native script when the text is in it, and
    // every romanised Indic list because "illa", "sari", "nahi" cannot collide
    // with English words. Only numbers need strict gating (Hindi "do" = two).
    return src.en
      .concat(TAMIL.test(text) ? src.ta : [])
      .concat(DEVANAGARI.test(text) ? src.hi : [])
      .concat(src.ta_ro || [], src.hi_ro || [], src.ta || [], src.hi || []);
  }

  /* ---------------------------------------------------------------- api */
  function yesNo(text, lang) {
    var t = norm(text);
    if (!t) return null;
    for (var i = 0; i < UNSURE.length; i++) if (hit(t, UNSURE[i])) return null;

    var yesList = listsFor("yes", lang, t);
    var noList = listsFor("no", lang, t);

    var yesAt = -1, noAt = -1, k;
    for (k = 0; k < yesList.length; k++) if (hit(t, yesList[k])) { yesAt = k; break; }
    for (k = 0; k < noList.length; k++) if (hit(t, noList[k])) { noAt = k; break; }

    if (yesAt === -1 && noAt === -1) {           // second pass, typo tolerant
      for (k = 0; k < yesList.length; k++) if (fuzzyHit(t, yesList[k])) { yesAt = k; break; }
      for (k = 0; k < noList.length; k++) if (fuzzyHit(t, noList[k])) { noAt = k; break; }
    }

    if (yesAt !== -1 && noAt !== -1) {
      if (NEG_BEFORE.test(t)) return "no";        // "not correct" is a no, not a yes
      // otherwise the later wording wins ("no ... yes, it is correct")
      var ly = lastPos(t, yesList), ln = lastPos(t, noList);
      return ly > ln ? "yes" : "no";
    }
    if (yesAt !== -1) return "yes";
    if (noAt !== -1) return "no";
    return null;
  }

  function number(text, max, lang) {
    var t = norm(text);
    if (!t) return null;
    max = Math.min(max || 6, 6);

    var best = null, bestLen = 0, n, g, i, groups, hitLen;
    for (n = 1; n <= max; n++) {
      groups = [NUM[n].en];
      if (TAMIL.test(t)) groups.push(NUM[n].ta);
      else if (DEVANAGARI.test(t)) groups.push(NUM[n].hi);
      else if (lang === "ta") groups.push(NUM[n].ta_ro, NUM[n].ta);
      else if (lang === "hi") groups.push(NUM[n].hi_ro, NUM[n].hi);
      for (g = 0; g < groups.length; g++) {
        for (i = 0; i < groups[g].length; i++) {
          if (hit(t, groups[g][i])) {
            hitLen = groups[g][i].length;
            if (hitLen > bestLen) { best = n; bestLen = hitLen; }   // "second one" beats "one"
          }
        }
      }
    }
    if (best) return best;

    for (n = 1; n <= max; n++) {          // typo tolerant second pass
      var fg = [NUM[n].en];
      if (lang === "ta") fg.push(NUM[n].ta_ro);
      if (lang === "hi") fg.push(NUM[n].hi_ro);
      for (g = 0; g < fg.length; g++) {
        for (i = 0; i < fg[g].length; i++) {
          if (fuzzyHit(t, fg[g][i])) return n;
        }
      }
    }
    return null;
  }

  function language(text) {
    var t = norm(text);
    for (var code in LANG_WORDS) {
      for (var i = 0; i < LANG_WORDS[code].length; i++) {
        if (hit(t, LANG_WORDS[code][i])) return code;
      }
    }
    return null;
  }

  /* ------------------------------------------------------- language switch */
  /* "change the language to tamil", "english me baat karo", "talk in hindi".
     A language word plus a switch cue, short, in any of the three languages.
     Deliberately strict: a complaint can mention a language ("the signboard is
     in Tamil only") without wanting a different one. */
  var SWITCH_WORDS = ["change", "changed", "switch", "switched", "convert", "talk", "speak",
                      "speaking", "baat", "bolo", "boliye", "bol", "karo", "kardo", "badal",
                      "badlo", "bhasha", "bhasa", "language", "translate"];
  var SWITCH_STEMS = ["மாற்ற", "பேச", "பாஷை", "மொழி", "बदल", "बोल", "करो", "भाषा"];

  function langSwitch(text) {
    var t = norm(text);
    if (!t) return null;
    if (t.split(" ").length > 8) return null;
    var want = language(t);
    if (!want) return null;
    var padded = " " + t + " ", i;
    for (i = 0; i < SWITCH_WORDS.length; i++) {
      if (padded.indexOf(" " + SWITCH_WORDS[i] + " ") >= 0) return want;
    }
    for (i = 0; i < SWITCH_STEMS.length; i++) {
      if (t.indexOf(SWITCH_STEMS[i]) >= 0) return want;
    }
    return null;
  }

  /* ---------------------------------------------------------------- name */
  var NAME_FILLER = ["hi", "hello", "hey", "um", "umm", "uh", "uhh", "so", "okay", "ok",
                     "yes", "yeah", "well", "actually", "just", "my", "the"];
  var NAME_LEAD = [
    "my name is", "my name's", "name is", "name's", "the name is", "call me", "you can call me",
    "i am called", "i'm called", "iam called", "i am", "i'm", "im", "iam", "myself",
    "it's", "its", "it is", "that's", "that is", "this is", "here is",
    "என் பேரு", "என் பெயர்", "என்னை", "நான்", "பேரு", "இட்ஸ்", "திஸ் இஸ்",
    "மை நேம் இஸ்", "ஐ ஆம்",
    "मेरा नाम है", "मेरा नाम", "मैं", "नाम", "इट्स", "दिस इज", "माय नेम इज", "आई एम"
  ].sort(function (a, b) { return b.length - a.length; });
  var NAME_TAIL = ["here", "speaking", "only", "itself", "பேசுறேன்"];

  function stripLead(t) {
    var low = t.toLowerCase(), i, f, rest;
    for (i = 0; i < NAME_FILLER.length; i++) {
      f = NAME_FILLER[i];
      if (low === f) return "";
      if (low.indexOf(f + " ") === 0) return t.slice(f.length + 1).trim();
    }
    for (i = 0; i < NAME_LEAD.length; i++) {
      f = NAME_LEAD[i];
      if (low.indexOf(f) === 0) {
        rest = t.slice(f.length);
        if (rest === "") return "";
        if (rest.charAt(0) === " ") return rest.trim();
        if (hasIndic(f) && hasIndic(rest)) return rest.trim();   // Tamil/Hindi glue words
      }
    }
    return null;
  }

  /* "it's john" -> "John", "my name is john" -> "John", "என் பேரு ராமு" -> "ராமு" */
  function name(raw) {
    var t = String(raw == null ? "" : raw)
      .replace(/[\u2019`]/g, "'")
      .replace(/[.,!?;:"]/g, " ")        // keep apostrophes: "it's" must still match
      .replace(/\s+/g, " ")
      .trim();

    for (var i = 0; i < 8 && t; i++) {
      var next = stripLead(t);
      if (next === null) break;
      t = next;
    }
    t = t.replace(new RegExp("\\s+(" + NAME_TAIL.join("|") + ")$", "i"), "").trim();
    t = t.replace(/^'+|'+$/g, "").trim();
    if (!t) return { name: "", clean: true };

    if (!hasIndic(t)) {
      t = t.replace(/\b([a-z])([a-z']*)/gi, function (m, a, b) { return a.toUpperCase() + b.toLowerCase(); });
      t = t.replace(/'([a-z])/g, function (m, c) { return "'" + c.toUpperCase(); });   // O'Brien
    }
    var words = t.split(" ").filter(Boolean);
    return { name: t, clean: words.length <= 3 };
  }

  var api = { yesNo: yesNo, number: number, language: language, langSwitch: langSwitch,
              name: name,
              _norm: norm, _fold: fold, _lev: lev, _phon: phon };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.Intent = api;
})(typeof window !== "undefined" ? window : globalThis);
