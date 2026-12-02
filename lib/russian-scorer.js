// Russian audio/studio parser, release scorer, TorBox episode file picker,
// and mpv track-list audio selector.
// Pure CommonJS — runs in IINA (global.js / index.js) and Node tests.

"use strict";

var RU_STUDIOS = [
  { name: "LostFilm", re: /\blostfilm\b/i, tier: "dub" },
  { name: "HDRezka", re: /\bhdrezka\b|rezka\s*studio/i, tier: "dub" },
  { name: "Кубик в кубе", re: /кубик\s*в\s*кубе|kubik\s*v\s*kub[e]?|\bkvk\b/i, tier: "dub" },
  { name: "Jaskier", re: /\bjaskier\b/i, tier: "dub" },
  { name: "AniLibria", re: /\banilibria\b/i, tier: "dub" },
  { name: "AniDUB", re: /\banidub\b/i, tier: "dub" },
  { name: "Студийная Банда", re: /студийн[а-яё]*\s*банд[а-яё]*|studioband|studio\s*band/i, tier: "dub" },
  { name: "Red Head Sound", re: /red\s*head\s*sound|\brhs\b/i, tier: "dub" },
  { name: "TVShows", re: /\btvshows\b/i, tier: "dub" },
  { name: "ColdFilm", re: /\bcoldfilm\b/i, tier: "dub" },
  { name: "NewStudio", re: /\bnewstudio\b/i, tier: "dub" },
  { name: "BaibaKo", re: /\bbaibako\b/i, tier: "dub" },
  { name: "AlexFilm", re: /\balexfilm\b/i, tier: "dub" },
  { name: "Flarrow Films", re: /flarrow\s*films/i, tier: "dub" },
  { name: "Пифагор", re: /пифагор|pifagor/i, tier: "dub" },
  { name: "Мосфильм", re: /мосфильм/i, tier: "dub" },
  { name: "Невафильм", re: /невафильм|nevafilm/i, tier: "dub" },
  { name: "Amediateka", re: /amediateka|амедиатека/i, tier: "dub" },
  { name: "Кинопоиск", re: /кинопоиск|kinopoisk/i, tier: "dub" },
  { name: "AniStar", re: /\banistar\b/i, tier: "dub" },
  { name: "AniMedia", re: /\banimedia\b/i, tier: "dub" },
  { name: "SHIZA Project", re: /shiza/i, tier: "dub" },
  { name: "SovetRomantica", re: /sovetromantica/i, tier: "dub" },
  { name: "RuDub", re: /\brudub\b/i, tier: "dub" },
  { name: "ViruseProject", re: /viruseproject/i, tier: "dub" },
  { name: "Octopus", re: /\boctopus\b/i, tier: "dub" },
  { name: "LineFilm", re: /\blinefilm\b/i, tier: "dub" },
  { name: "Kerob", re: /\bkerob\b/i, tier: "dub" },
  { name: "Дубляж", re: /дубляж|дублирован[а-яё]*|полный\s+дубляж|лицензия|itunes\s*rus|\bпд\b|\bдб\b/i, tier: "dub" },
];

// Russian voiceover type tags (MVO/DVO/AVO/DUB/ПМ/ПД).
var RU_DUB_TYPE_RE = /(?:^|[\s\[\(\/|.,_-])(dub|дубляж|mvo|dvo|avo|пм|пд|дб|многоголос[а-яё]*|двухголос[а-яё]*|озвучк[а-яё]*|рус\.?\s*озвучк[а-яё]*)(?=$|[\s\]\)\/|.,_-])/i;

// Subtitle-only markers: MUST NOT be counted as Russian audio.
var SUB_CLAUSE_RE = /(?:\b(?:rus|ru|russian|рус|русск(?:ий|ие|ая)?)\s*[-+.:/ ]*\s*(?:sub(?:title)?s?|softsub|hardsub|суб(?:титры)?)\b|\b(?:sub(?:title)?s?|softsub|hardsub|суб(?:титры)?)\s*[-+.:/ ]*\s*(?:rus|ru|russian|рус|русск(?:ий|ие|ая)?)\b|\b(?:rus\s*sub|ru\s*sub|sub\s*rus|sub\s*only|only\s*sub|субтитры)\b|русские\s+субтитры)/gi;
var ANY_SUB_ONLY_RE = /\b(sub|subs|subtitles|softsub|hardsub|субтитры)\b/i;

// Explicit Russian audio markers outside subtitle clauses.
var RU_AUDIO_TOKEN_RE = /(?:^|[\s\[\(\/|.,_+x0-9-])(rus|ru|russian|рус|русск(?:ий|ая|ое)?)(?=$|[\s\]\)\/|.,_+x0-9-])/i;
var RU_FLAG = "🇷🇺";

var EN_AUDIO_RE = /(?:^|[\s\[\(\/|.,_-])(eng|en|english|оригинал|original)(?=$|[\s\]\)\/|.,_-])|🇬🇧|🇺🇸/i;
var MULTI_AUDIO_RE = /\b(multi|dual[\s-]?audio|multi[\s-]?audio)\b/i;
var OTHER_FOREIGN_RE = /(?:^|[\s\[\(\/|.,_-])(french|fran[cç]ais|vff|vfq|vf2|vostfr|truefrench|fra|spanish|espa[nñ]ol|castellano|latino|spa|italian|italiano|ita|german|deutsch|deu|ger|portuguese|portugu[eê]s|dublado|pt-br|por|polish|hindi|hin|telugu|tel|tamil|tam|turkish|arabic|chinese|mandarin|cantonese|zho|korean|kor|dutch|nederlands)(?=$|[\s\]\)\/|.,_-])|🇫🇷|🇪🇸|🇲🇽|🇦🇷|🇮🇹|🇩🇪|🇧🇷|🇵🇹|🇵🇱|🇮🇳|🇹🇷|🇸🇦|🇨🇳|🇹🇼|🇭🇰|🇰🇷|🇳🇱/i;

var UHD_RE = /\b(2160p|4k|uhd)\b/i;
var HDR_RE = /\b(hdr10\+?|hdr|dolby\s?vision|dolbyvision|dovi|\bdv\b)\b/i;
var THREED_RE = /\b(3d|hsbs|h-sbs|half-sbs|hou|h-ou|half-ou|anaglyph)\b/i;
var SBS_RE = /\bsbs\b/i;
var JUNK_RE = /\b(cam|hdcam|hdts|ts|telesync|telecine|tc|scr|screener)\b/i;
// NOTE: Cyrillic is intentionally NOT penalized here! Only CJK / burned-in sub markers.
var HARDSUB_RE = /\b(hard[\s-]?sub(?:bed|s)?|hardcoded|\bhc\b|ch[st]|chinese\s*subs?)\b|内嵌|硬字幕|中英|双语/i;
var REMUX_RE = /\bremux\b/i;

function is3D(text) {
  return THREED_RE.test(text) || (SBS_RE.test(text) && /\b3d\b/i.test(text));
}

function sizeBytesFromText(text) {
  var m = String(text || "").match(/(\d+(?:[.,]\d+)?)\s?(tb|gb|mb)\b/i);
  if (!m) return 0;
  var n = parseFloat(m[1].replace(",", "."));
  if (!isFinite(n)) return 0;
  var u = m[2].toLowerCase();
  if (u === "tb") return Math.round(n * 1024 * 1024 * 1024 * 1024);
  if (u === "gb") return Math.round(n * 1024 * 1024 * 1024);
  return Math.round(n * 1024 * 1024);
}

function formatSize(bytes) {
  var b = Number(bytes) || 0;
  if (!(b > 0)) return "";
  if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(1) + " GB";
  return Math.max(1, Math.round(b / (1024 * 1024))) + " MB";
}

function detectStudios(text) {
  var found = [];
  for (var i = 0; i < RU_STUDIOS.length; i++) {
    if (RU_STUDIOS[i].re.test(text)) found.push(RU_STUDIOS[i].name);
  }
  return found;
}

function analyzeStreamAudio(rawText, extraVoices) {
  var text = String(rawText || "");
  if (Array.isArray(extraVoices) && extraVoices.length) {
    text += " " + extraVoices.join(" ");
  }

  var hasSubClause = SUB_CLAUSE_RE.test(text);
  SUB_CLAUSE_RE.lastIndex = 0;

  // Strip subtitle-only phrases before checking generic RU / RUS / Russian audio tokens.
  var stripped = text.replace(SUB_CLAUSE_RE, " ");
  // Also strip trailing "+ sub" / "sub:" segments when someone writes "JAP + Sub (RUS)"
  var strippedParenSub = stripped.replace(/\b(?:sub(?:title)?s?|суб(?:титры)?)\s*[:(\[]\s*[^)\]]*[)\]]?/gi, " ");

  var studios = detectStudios(strippedParenSub);
  var dubMatch = strippedParenSub.match(RU_DUB_TYPE_RE);
  var dubType = dubMatch ? dubMatch[1].toUpperCase() : "";
  var hasRuFlag = strippedParenSub.indexOf(RU_FLAG) >= 0;
  var hasRuToken = RU_AUDIO_TOKEN_RE.test(strippedParenSub);

  // Guard against bare "DUB" on non-Russian releases unless Russian marker or Russian studio is also present.
  var isGenericDubWithoutRu = dubType === "DUB" && !hasRuFlag && !hasRuToken && !studios.length && !/[а-яё]/i.test(strippedParenSub);
  if (isGenericDubWithoutRu) dubType = "";

  var hasRussianAudio = studios.length > 0 || !!dubType || hasRuFlag || hasRuToken;

  // If the only "RU" match came from a subtitle annotation, ensure it is marked sub-only.
  var hasRussianSub = hasSubClause || (ANY_SUB_ONLY_RE.test(text) && (RU_AUDIO_TOKEN_RE.test(text) || hasRuFlag || /рус/i.test(text)));

  var hasEnglishAudio = EN_AUDIO_RE.test(strippedParenSub);
  var hasOtherForeign = OTHER_FOREIGN_RE.test(strippedParenSub);
  var isMulti = MULTI_AUDIO_RE.test(strippedParenSub);
  var isUnmarkedWestern = !hasRussianAudio && !hasRussianSub && !hasOtherForeign && !isMulti && !/[а-яё]/i.test(strippedParenSub);

  var category = "original_other";
  var studioName = studios[0] || "";
  var badges = [];

  if (hasRussianAudio) {
    if (studios.length || /^(DUB|ДУБЛЯЖ|MVO|ПМ|ПД|ДБ)$/i.test(dubType)) {
      category = "ru_studio_dub";
      badges.push("RU · " + (studioName || dubType || "Дубляж"));
    } else {
      category = "ru_voiceover";
      badges.push("RU · " + (dubType || "RU"));
    }
    if (hasRussianSub) badges.push("RU Sub");
  } else if (hasRussianSub) {
    category = "ru_sub_only";
    badges.push("RU Sub · Только субтитры");
  } else if (hasEnglishAudio || isUnmarkedWestern) {
    category = "en_audio";
    badges.push(hasEnglishAudio ? "EN" : "EN / Orig");
  } else if (isMulti && !hasOtherForeign) {
    category = "multi_maybe_ru";
    badges.push("Multi");
  } else {
    category = "foreign_other";
    badges.push(isMulti ? "Foreign Multi" : "Foreign");
  }

  return {
    hasRussianAudio: hasRussianAudio,
    hasRussianSub: hasRussianSub,
    isRussianSubOnly: !hasRussianAudio && hasRussianSub,
    hasEnglishAudio: hasEnglishAudio || isUnmarkedWestern,
    hasOtherForeign: hasOtherForeign,
    isMulti: isMulti,
    category: category,
    studioName: studioName,
    dubType: dubType,
    studios: studios,
    badges: badges,
  };
}

function parseQualityTag(text) {
  var m = String(text || "").match(/\b(2160p|1080p|720p|480p)\b/i);
  if (m) return m[1].toLowerCase();
  return UHD_RE.test(text) ? "2160p" : "";
}

function scoreCandidate(candidate, opts) {
  opts = opts || {};
  var preferredLang = String(opts.preferredLang || "ru").toLowerCase();
  var chain = Array.isArray(opts.langFallbackChain) && opts.langFallbackChain.length
    ? opts.langFallbackChain.map(function (x) { return String(x).toLowerCase(); })
    : ["ru", "en", "orig"];
  var quality = String(opts.quality || "1080p").toLowerCase();
  var avoid3D = opts.avoid3D !== false;
  var avoidHDR = opts.avoidHDR !== false;
  var avoidHardSubs = opts.avoidHardSubs !== false;

  var text = [candidate.title || "", candidate.tracker || ""].join(" ");
  var analysis = analyzeStreamAudio(text, candidate.extraVoices);

  var score = 0;

  // Language priority scoring
  if (preferredLang === "ru") {
    if (analysis.category === "ru_studio_dub") {
      score += 240;
      if (analysis.studioName && analysis.studioName !== "Дубляж") score += 20;
      if (/дубляж|пд|дб|dub/i.test(text)) score += 10;
    } else if (analysis.category === "ru_voiceover") {
      score += 190;
    } else if (analysis.category === "en_audio") {
      var enIdx = chain.indexOf("en");
      score += enIdx >= 0 ? Math.max(45, 75 - enIdx * 10) : 55;
    } else if (analysis.category === "multi_maybe_ru") {
      score += 60;
    } else if (analysis.category === "ru_sub_only") {
      // Explicitly BELOW Russian audio!
      score += 28;
    } else {
      score += 15;
    }
  } else if (preferredLang === "en") {
    if (analysis.category === "en_audio") {
      score += 230;
    } else if (analysis.category === "multi_maybe_ru") {
      score += 160;
    } else if (analysis.hasRussianAudio) {
      var ruIdx = chain.indexOf("ru");
      score += ruIdx >= 0 ? Math.max(40, 120 - ruIdx * 30) : 25;
    } else if (analysis.category === "ru_sub_only") {
      score += 28;
    } else {
      score += 15;
    }
  } else {
    // Generic fallback chain support
    if (analysis.hasRussianAudio) score += chain.indexOf("ru") >= 0 ? Math.max(30, 140 - chain.indexOf("ru") * 40) : 20;
    if (analysis.category === "en_audio") score += chain.indexOf("en") >= 0 ? Math.max(30, 140 - chain.indexOf("en") * 40) : 35;
    if (analysis.category === "multi_maybe_ru") score += 45;
    if (analysis.category === "foreign_other") score += 15;
  }

  // TorBox cached bonus
  if (candidate.cachedOnTorBox) score += 45;

  // Quality & technical scoring
  var q = parseQualityTag(text);
  if (q === quality) score += 22;
  else if (q === "1080p" && quality === "720p") score += 10;
  else if (q === "720p" && quality === "1080p") score += 8;

  if (avoid3D && is3D(text)) score -= 120;
  if (avoidHDR && quality !== "2160p" && (UHD_RE.test(text) || HDR_RE.test(text))) score -= 50;
  if (JUNK_RE.test(text)) score -= 150;
  if (avoidHardSubs && HARDSUB_RE.test(text)) score -= 40;

  var bytes = Number(candidate.sizeBytes) || sizeBytesFromText(text);
  var gb = bytes / (1024 * 1024 * 1024);
  if (quality !== "2160p") {
    if (REMUX_RE.test(text)) score -= 10;
    if (gb > 16) score -= 12;
  }

  var seeders = Number(candidate.seeders) || 0;
  if (seeders > 0) score += Math.min(15, Math.log10(seeders + 1) * 5);

  var badges = analysis.badges.slice();
  if (q) badges.push(q === "2160p" ? "4K" : q);
  if (HDR_RE.test(text)) badges.push(/dolby|dovi|\bdv\b/i.test(text) ? "DV" : "HDR");
  if (is3D(text)) badges.push("3D");
  var sz = formatSize(bytes);
  if (sz) badges.push(sz);

  return {
    score: Math.round(score * 100) / 100,
    badges: badges,
    analysis: analysis,
    isRussianAudio: analysis.hasRussianAudio,
    isRussianSubOnly: analysis.isRussianSubOnly,
    isEnglishOrOriginal: analysis.category === "en_audio" || analysis.category === "multi_maybe_ru",
    studioName: analysis.studioName,
    quality: q,
    sizeBytes: bytes,
  };
}

function formatReleaseDisplay(candidate, analysis) {
  candidate = candidate || {};
  var text = [candidate.title || "", candidate.tracker || ""].join(" ");
  if (!analysis) analysis = analyzeStreamAudio(text, candidate.extraVoices);

  var qRaw = parseQualityTag(text);
  var qualityLabel = qRaw === "2160p" ? "4K" : (qRaw || "HD");

  var hdrLabel = "";
  if (HDR_RE.test(text)) {
    hdrLabel = /dolby|dovi|\bdv\b/i.test(text) ? "DV" : /hdr10\+/i.test(text) ? "HDR10+" : "HDR";
  }

  var sourceType = "";
  var srcM = text.match(/\b(remux|blu-?ray|web-?dl|web-?rip|bdrip|brrip|hdrip|hdtv|dvdrip)\b/i);
  if (srcM) {
    var sLow = srcM[1].toLowerCase().replace(/-/g, "");
    if (sLow === "remux") sourceType = "Remux";
    else if (sLow === "bluray") sourceType = "BluRay";
    else if (sLow === "webdl") sourceType = "WEB-DL";
    else if (sLow === "webrip") sourceType = "WEBRip";
    else if (sLow === "bdrip") sourceType = "BDRip";
    else if (sLow === "brrip") sourceType = "BRRip";
    else if (sLow === "hdrip") sourceType = "HDRip";
    else if (sLow === "hdtv") sourceType = "HDTV";
    else if (sLow === "dvdrip") sourceType = "DVDRip";
  }

  var codecLabel = "";
  if (/\bav1\b/i.test(text)) codecLabel = "AV1";
  else if (/\b(hevc|x265|h\.?265)\b/i.test(text)) codecLabel = "HEVC";
  else if (/\b(x264|h\.?264|avc)\b/i.test(text)) codecLabel = "H.264";

  var audioChannels = "";
  if (/\batmos\b/i.test(text)) audioChannels = "Atmos";
  else if (/\b7\.1\b/i.test(text)) audioChannels = "7.1";
  else if (/\b5\.1\b/i.test(text)) audioChannels = "5.1";

  var voiceTitle = "Оригинальная дорожка";
  var voiceKind = "orig";
  if (analysis.hasRussianAudio) {
    voiceKind = analysis.category === "ru_studio_dub" ? "ru_dub" : "ru_vo";
    if (analysis.studioName) {
      if (analysis.studioName !== "Дубляж" && /(?:^|[\s\[\(\/|.,_-])(дубляж|дублирован[а-яё]*|dub|пд|дб)(?=$|[\s\]\)\/|.,_-])/i.test(text)) {
        voiceTitle = "Дубляж · " + analysis.studioName;
      } else {
        voiceTitle = analysis.studioName;
      }
    } else if (analysis.dubType) {
      voiceTitle = "Русская озвучка (" + analysis.dubType + ")";
    } else {
      voiceTitle = "Русская озвучка";
    }
  } else if (analysis.isRussianSubOnly) {
    voiceKind = "ru_sub";
    voiceTitle = "Только русские субтитры";
  } else if (analysis.isMulti) {
    voiceKind = "multi";
    voiceTitle = "Мультиязычная (Multi)";
  } else if (analysis.hasEnglishAudio) {
    voiceKind = "en";
    voiceTitle = "Английский (EN)";
  }

  var rawTracker = String(candidate.tracker || "").replace(/⚙️/g, "").replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, "").replace(/\s+/g, " ").trim();
  var idxFallback = candidate.sourceIndexer === "jacred" ? "JacRed" : candidate.sourceIndexer === "prowlarr" ? "Prowlarr" : "Torrentio";
  var trackerClean = rawTracker || idxFallback;

  var bytes = Number(candidate.sizeBytes) || sizeBytesFromText(text);
  var sizeLabel = formatSize(bytes);

  var clean = String(candidate.title || "")
    .replace(/^Torrentio\s*(?:4K|2160p|1080p|720p|480p|HDR|DV|HEVC)?\s*/i, "")
    .replace(/👤\s*\d+/g, " ")
    .replace(/💾\s*[\d.,]+\s*[TGMK]B/gi, " ")
    .replace(/⚙️\s*[^\n]+/g, " ")
    .replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  var cleanFileName = Array.from(clean || candidate.title || "").slice(0, 90).join("");

  return {
    qualityLabel: qualityLabel,
    hdrLabel: hdrLabel,
    sourceType: sourceType,
    codecLabel: codecLabel,
    audioChannels: audioChannels,
    voiceTitle: voiceTitle,
    voiceKind: voiceKind,
    trackerClean: trackerClean,
    sizeLabel: sizeLabel,
    cleanFileName: cleanFileName,
  };
}

function filterAndRankStreams(candidates, opts) {
  opts = opts || {};
  var mode = opts.streamFilterMode || "ru_only_fallback"; // "all" | "ru_only_fallback" | "ru_only_strict"
  var ranked = (candidates || []).map(function (c, idx) {
    var scored = scoreCandidate(c, opts);
    return Object.assign({}, c, {
      score: scored.score,
      badges: scored.badges,
      analysis: scored.analysis,
      display: formatReleaseDisplay(c, scored.analysis),
      isRussianAudio: scored.isRussianAudio,
      isRussianSubOnly: scored.isRussianSubOnly,
      isEnglishOrOriginal: scored.isEnglishOrOriginal,
      studioName: scored.studioName,
      quality: scored.quality,
      sizeBytes: scored.sizeBytes || c.sizeBytes || 0,
      _idx: idx,
    });
  }).sort(function (a, b) {
    return (b.score - a.score) || ((b.cachedOnTorBox ? 1 : 0) - (a.cachedOnTorBox ? 1 : 0)) || ((b.seeders || 0) - (a.seeders || 0)) || (a._idx - b._idx);
  });

  var ruOnly = ranked.filter(function (c) { return c.isRussianAudio; });
  var enOnly = ranked.filter(function (c) { return c.isEnglishOrOriginal; });
  var ruCached = ruOnly.filter(function (c) { return c.cachedOnTorBox; });
  var anyCached = ranked.filter(function (c) { return c.cachedOnTorBox; });

  var filtered = ranked;
  var fallbackUsed = false;

  if (mode === "ru_only_strict") {
    filtered = ruOnly;
  } else if (mode === "ru_only_fallback") {
    if (ruCached.length > 0) {
      filtered = ruOnly;
    } else if (ruOnly.length > 0 && anyCached.length === 0) {
      filtered = ruOnly;
    } else if (ranked.length > 0) {
      filtered = ranked;
      fallbackUsed = true;
    }
  }

  return {
    streams: filtered,
    allStreams: ranked,
    ruCount: ruOnly.length,
    ruCachedCount: ruCached.length,
    enCount: enOnly.length,
    cachedCount: anyCached.length,
    totalCount: ranked.length,
    fallbackUsed: fallbackUsed,
  };
}

// --- TorBox multi-file video selector (movie / series / anime) ---

var VIDEO_EXT_RE = /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv)$/i;
var SKIP_FILE_RE = /\b(sample|trailer|teaser|featurette|deleted\s*scenes?|behind\s*the\s*scenes?|ncop|nced|creditless|opening|ending|bonus|extras?)\b/i;

function isVideoFile(file) {
  var name = String((file && (file.short_name || file.name || file.absolute_path)) || "");
  return VIDEO_EXT_RE.test(name);
}

function normFileName(name) {
  return String(name || "").toLowerCase().replace(/[\s._-]+/g, " ").trim();
}

function matchSeasonEpisodeScore(filePath, season, episode) {
  var s = Number(season);
  var e = Number(episode);
  var p = String(filePath || "");
  var base = p.split("/").pop() || p;
  var lower = p.toLowerCase();

  var s2 = String(s).padStart(2, "0");
  var e2 = String(e).padStart(2, "0");

  // 1) Explicit SxxExx / SxEx
  var seRe = new RegExp("(?:^|[^a-z0-9])s0?" + s + "[ ._-]?e0?" + e + "(?:$|[^0-9])", "i");
  if (seRe.test(base) || seRe.test(lower)) return 100;

  // 2) SxE range (e.g. S01E01-E02)
  var seRangeRe = new RegExp("s0?" + s + "e0?(\\d+)[-~e]+0?(\\d+)", "i");
  var rm = lower.match(seRangeRe);
  if (rm && e >= Number(rm[1]) && e <= Number(rm[2])) return 95;

  // 3) 1x02 format
  var xRe = new RegExp("(?:^|[^0-9])0?" + s + "x0?" + e + "(?:$|[^0-9])", "i");
  if (xRe.test(base) || xRe.test(lower)) return 92;

  // 4) "Season X ... Episode Y" / "Сезон X ... Серия Y"
  var explicitWordRe = new RegExp("(?:season|сезон)\\s*0?" + s + ".*(?:episode|ep|серия|выпуск)\\s*0?" + e + "(?:$|[^0-9])", "i");
  if (explicitWordRe.test(lower)) return 90;

  // Check if path belongs to a DIFFERENT season folder when season folders exist
  var folderSeasonMatch = lower.match(/(?:season|сезон|s)\s*0?(\d+)(?:\/|$|\s)/i);
  if (folderSeasonMatch && Number(folderSeasonMatch[1]) !== s) {
    return -1;
  }

  // Check if filename explicitly mentions a DIFFERENT season
  var anySeMatch = base.match(/s0?(\d+)[ ._-]?e0?(\d+)/i);
  if (anySeMatch) {
    if (Number(anySeMatch[1]) !== s || Number(anySeMatch[2]) !== e) return -1;
  }

  // 5) Episode-only markers (common in anime or inside Season N folder): E02, EP02, - 02 , [02], 02 серия
  var epPatterns = [
    new RegExp("(?:^|[^a-z0-9])ep?0?" + e + "(?:$|[^0-9])", "i"),
    new RegExp("(?:^|[\\s.\\-_\\[])0?" + e2 + "(?:[\\s.\\-_\\]v]|$)", "i"),
    new RegExp("(?:серия|episode)\\s*0?" + e + "(?:$|[^0-9])", "i"),
    new RegExp("(?:^|[^0-9])0?" + e + "\\s*(?:серия|из\\s*\\d+)", "i"),
  ];
  for (var i = 0; i < epPatterns.length; i++) {
    if (epPatterns[i].test(base)) {
      // Avoid matching resolution like 1080p or 720p or 264/265/10bit
      if (e !== 720 && e !== 1080 && e !== 480 && e !== 264 && e !== 265) {
        return folderSeasonMatch && Number(folderSeasonMatch[1]) === s ? 88 : 72;
      }
    }
  }

  return 0;
}

function selectVideoFile(files, media) {
  media = media || {};
  var list = (files || []).filter(isVideoFile);
  if (!list.length) return null;

  var nonSample = list.filter(function (f) {
    return !SKIP_FILE_RE.test(String(f.short_name || f.name || ""));
  });
  var pool = nonSample.length ? nonSample : list;

  // Exact saved fileName match (resume)
  if (media.preferredFileName) {
    var wantNorm = normFileName(media.preferredFileName);
    var exactByName = pool.find(function (f) {
      return normFileName(f.short_name || f.name) === wantNorm || normFileName(f.name) === wantNorm;
    });
    if (exactByName) return exactByName;
  }

  // Explicit fileId match (resume)
  if (media.fileId != null && media.fileId !== "") {
    var byId = pool.find(function (f) { return Number(f.id) === Number(media.fileId); });
    if (byId) return byId;
  }

  var isMovie = media.type === "movie" || media.season == null || media.episode == null;
  if (isMovie) {
    if (media.preferredFileIdx != null && pool[media.preferredFileIdx]) {
      return pool[media.preferredFileIdx];
    }
    return pool.slice().sort(function (a, b) { return (b.size || 0) - (a.size || 0); })[0];
  }

  // Series / Anime: match strictly by season + episode
  var scored = pool.map(function (f) {
    var pathStr = f.absolute_path || f.name || f.short_name || "";
    var sc = matchSeasonEpisodeScore(pathStr, media.season, media.episode);
    return { file: f, score: sc };
  }).filter(function (x) { return x.score > 0; })
    .sort(function (a, b) { return (b.score - a.score) || ((b.file.size || 0) - (a.file.size || 0)); });

  if (scored.length) return scored[0].file;

  // If torrent only contains a single video file (single-episode torrent), return it
  if (pool.length === 1) return pool[0];

  // Fallback to Torrentio's fileIdx only if it is within bounds and matches nothing contradictory
  if (media.preferredFileIdx != null && list[media.preferredFileIdx]) {
    return list[media.preferredFileIdx];
  }

  return null;
}

// --- Level B: mpv track-list Russian audio selector ---

var COMMENTARY_RE = /\b(commentary|director'?s?\s*commentary|audio\s*description|visually\s*impaired|descriptive)\b|комментар|тифло/i;
var MPV_RU_LANG_RE = /^(ru|rus|russian)$/i;
var MPV_RU_TITLE_RE = /(?:^|[\s\[\(\/|.,_-])(rus|ru|russian|рус|русск[а-яё]*|дубляж|озвучк[а-яё]*|mvo|dvo|avo|пм|пд|дб|lostfilm|hdrezka|кубик|jaskier|anilibria|anidub|студийн[а-яё]*\s*банд[а-яё]*|red\s*head\s*sound|rhs|tvshows|coldfilm|newstudio|baibako|alexfilm|пифагор|мосфильм|невафильм|amediateka|кинопоиск)(?=$|[\s\]\)\/|.,_-])/i;

function normTrackTitle(s) {
  return String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function isRussianTrack(track) {
  var lang = String(track.lang || "").trim();
  var title = String(track.title || "").trim();
  if (MPV_RU_LANG_RE.test(lang)) return true;
  if (/[а-яё]/i.test(title)) return true;
  if (MPV_RU_TITLE_RE.test(title)) return true;
  return false;
}

function isRussianStudioOrDubTrack(track) {
  var title = String(track.title || "").trim();
  if (!title) return false;
  if (detectStudios(title).length > 0) return true;
  return RU_DUB_TYPE_RE.test(title);
}

function trackMatchesLang(track, code) {
  var c = String(code || "").toLowerCase();
  var lang = String(track.lang || "").toLowerCase();
  var title = String(track.title || "").toLowerCase();
  if (c === "ru" || c === "rus") return isRussianTrack(track);
  if (c === "en" || c === "eng") return /^(en|eng|english)$/.test(lang) || /\b(english|eng)\b/.test(title);
  if (c === "ja" || c === "jpn") return /^(ja|jpn|japanese)$/.test(lang) || /\b(japanese|jpn)\b/.test(title);
  return lang === c || lang.indexOf(c) === 0;
}

function pickBestAudioTrack(tracks, opts) {
  opts = opts || {};
  var audio = (tracks || []).filter(function (t) { return t && t.type === "audio" && t.id != null; });
  if (!audio.length) return null;

  var prefTitle = normTrackTitle(opts.preferredAudioTitle);
  var prefLang = normTrackTitle(opts.preferredAudioLang);
  var chain = Array.isArray(opts.fallbackChain) && opts.fallbackChain.length
    ? opts.fallbackChain
    : ["ru", "en", "orig"];

  var ruTracks = audio.filter(isRussianTrack);
  var nonCommentaryRu = ruTracks.filter(function (t) { return !COMMENTARY_RE.test(t.title || ""); });
  var ruPool = nonCommentaryRu.length ? nonCommentaryRu : ruTracks;

  // 1) If user saved a specific preferredAudioTitle, match it first (preferring Russian tracks if applicable)
  if (prefTitle) {
    var exactRu = ruPool.find(function (t) { return normTrackTitle(t.title) === prefTitle; });
    if (exactRu) return { track: exactRu, reason: "saved-studio-exact" };

    var partialRu = ruPool.find(function (t) {
      var nt = normTrackTitle(t.title);
      return nt && (nt.indexOf(prefTitle) >= 0 || prefTitle.indexOf(nt) >= 0);
    });
    if (partialRu) return { track: partialRu, reason: "saved-studio-partial" };

    // If the user intentionally picked a non-Russian track for this title, honor it
    if (!prefLang || !MPV_RU_LANG_RE.test(prefLang)) {
      var exactAny = audio.find(function (t) { return normTrackTitle(t.title) === prefTitle; });
      if (exactAny) return { track: exactAny, reason: "saved-track-exact" };
    }
  }

  // 2) Best Russian audio track (ignoring container default flag!)
  if (ruPool.length) {
    var rankedRu = ruPool.slice().sort(function (a, b) {
      var aDub = isRussianStudioOrDubTrack(a) ? 1 : 0;
      var bDub = isRussianStudioOrDubTrack(b) ? 1 : 0;
      if (aDub !== bDub) return bDub - aDub;
      var aLang = MPV_RU_LANG_RE.test(a.lang || "") ? 1 : 0;
      var bLang = MPV_RU_LANG_RE.test(b.lang || "") ? 1 : 0;
      if (aLang !== bLang) return bLang - aLang;
      return Number(a.id) - Number(b.id);
    });
    return { track: rankedRu[0], reason: "russian-priority" };
  }

  // 3) Fallback chain (en -> orig)
  for (var i = 0; i < chain.length; i++) {
    var code = String(chain[i] || "").toLowerCase();
    if (!code || code === "ru" || code === "orig") continue;
    var hit = audio.find(function (t) { return !COMMENTARY_RE.test(t.title || "") && trackMatchesLang(t, code); });
    if (hit) return { track: hit, reason: "fallback-" + code };
  }

  return null;
}

module.exports = {
  RU_STUDIOS: RU_STUDIOS,
  analyzeStreamAudio: analyzeStreamAudio,
  scoreCandidate: scoreCandidate,
  formatReleaseDisplay: formatReleaseDisplay,
  filterAndRankStreams: filterAndRankStreams,
  selectVideoFile: selectVideoFile,
  pickBestAudioTrack: pickBestAudioTrack,
  isRussianTrack: isRussianTrack,
  sizeBytesFromText: sizeBytesFromText,
  formatSize: formatSize,
  parseQualityTag: parseQualityTag,
};
