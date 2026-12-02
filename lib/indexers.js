// Search adapters for Torrentio, JacRed, and Prowlarr.
// Strictly metadata-only: adapters return infoHash / magnet / torrentUrl metadata
// and NEVER expose direct P2P or tracker media URLs for playback.

"use strict";

var scorer = require("./russian-scorer.js");
var torbox = require("./torbox.js");

function pad2(n) {
  return String(n).padStart(2, "0");
}

function trimSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

function parseJson(res) {
  if (!res) return null;
  if (res.data && typeof res.data === "object") return res.data;
  try {
    return JSON.parse(String(res.text || res.data || ""));
  } catch (e) {
    return null;
  }
}

function parseTorrentioSeeders(text) {
  var m = String(text || "").match(/👤\s*(\d+)/);
  return m ? Number(m[1]) : 0;
}

function parseTorrentioTracker(text) {
  var m = String(text || "").match(/⚙️\s*([^\n]+)/);
  return m ? m[1].trim() : "Torrentio";
}

function extractTorrentioInfoHash(stream) {
  if (stream.infoHash) {
    var direct = torbox.normalizeHash(stream.infoHash);
    if (direct) return direct;
  }
  var m = String(stream.url || "").match(/\/([a-f0-9]{40})(?:\/|$|\?)/i);
  if (m) return m[1].toLowerCase();
  if (stream.url && /^magnet:/i.test(stream.url)) {
    return torbox.extractInfoHashFromMagnet(stream.url);
  }
  return "";
}

// --- Torrentio (metadata-only, no direct debrid playback URLs) ---
async function searchTorrentio(httpGet, config, media) {
  var base = trimSlash(config.torrentioUrl || "https://torrentio.strem.fun");
  if (!base) return [];

  // Strip any legacy `<provider>=<key>` segment so Torrentio returns clean P2P metadata
  // (infoHash + fileIdx + title) without bypassing our TorBox API pipeline.
  var rawOpts = String(config.torrentioOptions || "sort=qualitysize|qualityfilter=cam,scr,unknown").trim();
  var cleanOpts = rawOpts
    .split("|")
    .map(function (x) { return x.trim(); })
    .filter(function (x) {
      return x && !/^(realdebrid|torbox|alldebrid|premiumize|debridlink|offcloud|easydebrid|putio|debridoptions)=/i.test(x);
    })
    .join("%7C")
    .replace(/\|/g, "%7C");

  var stremioType = media.type === "movie" ? "movie" : "series";
  var stremioId = media.type === "movie"
    ? media.mediaId
    : media.mediaId + ":" + media.season + ":" + media.episode;
  var encodedStremioId = String(stremioId).split(":").map(encodeURIComponent).join(":");
  var url = base + (cleanOpts ? "/" + cleanOpts : "") + "/stream/" + stremioType + "/" + encodedStremioId + ".json";

  var res = await httpGet(url, { headers: { Accept: "application/json" } });
  if (res && res.statusCode >= 400) throw new Error("Torrentio HTTP " + res.statusCode);
  var body = parseJson(res);
  var streams = (body && Array.isArray(body.streams)) ? body.streams : [];

  var out = [];
  for (var i = 0; i < streams.length; i++) {
    var s = streams[i];
    if (!s) continue;
    var hash = extractTorrentioInfoHash(s);
    if (!hash) continue;
    var title = [s.name || "", s.title || ""].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    out.push({
      id: "torrentio:" + hash + ":" + (s.fileIdx != null ? s.fileIdx : ""),
      sourceIndexer: "torrentio",
      tracker: parseTorrentioTracker(s.title || ""),
      title: title,
      infoHash: hash,
      magnet: torbox.buildMagnetFromHash(hash, title),
      torrentUrl: "",
      torrentHeaders: null,
      fileIdx: s.fileIdx != null ? Number(s.fileIdx) : null,
      sizeBytes: scorer.sizeBytesFromText(title),
      seeders: parseTorrentioSeeders(title),
      cachedOnTorBox: false,
      extraVoices: [],
    });
  }
  return out;
}

// --- JacRed (/api/v1.0/torrents) ---
function buildJacRedQueries(media) {
  var queries = [];
  var seen = {};
  function addQuery(q) {
    var s = String(q || "").trim();
    if (s && !seen[s.toLowerCase()]) { seen[s.toLowerCase()] = true; queries.push(s); }
  }
  addQuery(media.title);
  if (media.originalTitle && media.originalTitle !== media.title) addQuery(media.originalTitle);
  if (media.ruTitle && media.ruTitle !== media.title) addQuery(media.ruTitle);
  return queries.slice(0, 2);
}

async function searchJacRed(httpGet, config, media) {
  var base = trimSlash(config.jacredUrl || (config.indexerMode === "jacred" ? config.indexerUrl : ""));
  if (!base) return [];
  var apiKey = String(config.jacredApiKey || (config.indexerMode === "jacred" ? config.indexerApiKey : "") || "").trim();
  var queries = buildJacRedQueries(media);
  if (!queries.length) return [];

  var out = [];
  for (var qi = 0; qi < queries.length; qi++) {
    var params = ["search=" + encodeURIComponent(queries[qi])];
    if (media.originalTitle) params.push("original_title=" + encodeURIComponent(media.originalTitle));
    if (media.year) {
      var y = String(media.year).match(/\d{4}/);
      if (y) params.push("year=" + encodeURIComponent(y[0]));
    }
    if (media.type !== "movie" && media.season != null) {
      params.push("season=" + encodeURIComponent(String(media.season)));
    }
    if (apiKey) params.push("apikey=" + encodeURIComponent(apiKey));

    var url = base + "/api/v1.0/torrents?" + params.join("&");
    var res = await httpGet(url, { headers: { Accept: "application/json" } });
    if (res && res.statusCode >= 400) throw new Error("JacRed HTTP " + res.statusCode);
    var items = parseJson(res);
    if (!Array.isArray(items)) continue;

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it) continue;
      var magnet = String(it.magnet || "").trim();
      var hash = torbox.normalizeHash(it.infoHash || it.hash) || torbox.extractInfoHashFromMagnet(magnet);
      if (!hash && !magnet) continue;

      var voices = [];
      if (Array.isArray(it.voices)) voices = voices.concat(it.voices);
      if (Array.isArray(it.languages)) voices = voices.concat(it.languages);
      if (it.ffprobe && Array.isArray(it.ffprobe)) {
        it.ffprobe.forEach(function (st) {
          if (st && st.codec_type === "audio" && st.tags) {
            if (st.tags.language) voices.push(st.tags.language);
            if (st.tags.title) voices.push(st.tags.title);
          }
        });
      }

      var title = String(it.title || it.name || "").trim();
      out.push({
        id: "jacred:" + (hash || i),
        sourceIndexer: "jacred",
        tracker: String(it.tracker || it.tracker_id || "JacRed"),
        title: title,
        infoHash: hash,
        magnet: magnet || torbox.buildMagnetFromHash(hash, title),
        torrentUrl: "", // JacRed magnet is always preferred; never download direct tracker URL
        torrentHeaders: null,
        fileIdx: null,
        sizeBytes: Number(it.size) || scorer.sizeBytesFromText(title),
        seeders: Number(it.sid) || 0,
        cachedOnTorBox: false,
        extraVoices: voices,
      });
    }
  }
  return out;
}

// --- Prowlarr (/api/v1/search) ---
function buildProwlarrQueries(media) {
  var list = [];
  var baseTitle = String(media.originalTitle || media.title || "").trim();
  var ruTitle = String(media.ruTitle || "").trim();
  var y = (String(media.year || "").match(/\d{4}/) || [""])[0];

  if (media.type === "movie") {
    if (baseTitle) list.push(y ? baseTitle + " " + y : baseTitle);
    if (ruTitle && ruTitle !== baseTitle) list.push(y ? ruTitle + " " + y : ruTitle);
  } else if (media.season != null && media.episode != null) {
    var se = "S" + pad2(media.season) + "E" + pad2(media.episode);
    var sOnly = "S" + pad2(media.season);
    if (baseTitle) {
      list.push(baseTitle + " " + se);
      list.push(baseTitle + " " + sOnly);
    }
    if (ruTitle && ruTitle !== baseTitle) {
      list.push(ruTitle + " " + sOnly);
    }
  } else if (baseTitle) {
    list.push(baseTitle);
  }
  return list.slice(0, 3);
}

async function searchProwlarr(httpGet, config, media) {
  var base = trimSlash(config.prowlarrUrl || (config.indexerMode === "prowlarr" ? config.indexerUrl : ""));
  var apiKey = String(config.prowlarrApiKey || (config.indexerMode === "prowlarr" ? config.indexerApiKey : "") || "").trim();
  if (!base) return [];
  if (!apiKey) throw new Error("Укажите API-ключ Prowlarr в настройках плагина.");

  var queries = buildProwlarrQueries(media);
  if (!queries.length) return [];

  var searchType = media.type === "movie" ? "movie" : "tvsearch";
  var cat = media.type === "movie" ? "2000" : media.type === "anime" ? "5070" : "5000";

  var out = [];
  for (var qi = 0; qi < queries.length; qi++) {
    var qs = "query=" + encodeURIComponent(queries[qi]) +
      "&type=" + encodeURIComponent(searchType) +
      "&categories=" + encodeURIComponent(cat) +
      "&limit=60";
    var url = base + "/api/v1/search?" + qs;
    var res = await httpGet(url, {
      headers: {
        "X-Api-Key": apiKey,
        Accept: "application/json",
      },
    });
    if (res && res.statusCode >= 400) throw new Error("Prowlarr HTTP " + res.statusCode);
    var items = parseJson(res);
    if (!Array.isArray(items)) continue;

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || (it.protocol && it.protocol !== "torrent")) continue;
      var magnet = String(it.magnetUrl || "").trim();
      var hash = torbox.normalizeHash(it.infoHash) || torbox.extractInfoHashFromMagnet(magnet);
      var torrentMetaUrl = !magnet && !hash && it.downloadUrl ? String(it.downloadUrl).trim() : "";
      if (!hash && !magnet && !torrentMetaUrl) continue;

      var title = String(it.title || "").trim();
      out.push({
        id: "prowlarr:" + (hash || it.guid || i),
        sourceIndexer: "prowlarr",
        tracker: String(it.indexer || "Prowlarr"),
        title: title,
        infoHash: hash,
        magnet: magnet || torbox.buildMagnetFromHash(hash, title),
        torrentUrl: torrentMetaUrl,
        torrentHeaders: torrentMetaUrl ? { "X-Api-Key": apiKey } : null,
        fileIdx: null,
        sizeBytes: Number(it.size) || scorer.sizeBytesFromText(title),
        seeders: Number(it.seeders) || 0,
        cachedOnTorBox: false,
        extraVoices: [],
      });
    }
  }
  return out;
}

function dedupeCandidates(list) {
  var byKey = {};
  var order = [];
  (list || []).forEach(function (c) {
    if (!c) return;
    var key = c.infoHash
      ? "hash:" + c.infoHash.toLowerCase() + (c.fileIdx != null ? ":" + c.fileIdx : "")
      : "id:" + c.sourceIndexer + ":" + (c.title || c.id);
    var prev = byKey[key];
    if (!prev) {
      byKey[key] = Object.assign({}, c);
      order.push(key);
    } else {
      // Merge extra metadata from duplicate indexer results
      if ((c.seeders || 0) > (prev.seeders || 0)) prev.seeders = c.seeders;
      if ((c.sizeBytes || 0) > (prev.sizeBytes || 0)) prev.sizeBytes = c.sizeBytes;
      if (!prev.magnet && c.magnet) prev.magnet = c.magnet;
      if (!prev.torrentUrl && c.torrentUrl) {
        prev.torrentUrl = c.torrentUrl;
        prev.torrentHeaders = c.torrentHeaders;
      }
      if (Array.isArray(c.extraVoices) && c.extraVoices.length) {
        prev.extraVoices = (prev.extraVoices || []).concat(c.extraVoices);
      }
      if (prev.sourceIndexer !== c.sourceIndexer && prev.tracker.indexOf(c.tracker) < 0) {
        prev.tracker = prev.tracker + " / " + c.tracker;
      }
    }
  });
  return order.map(function (k) { return byKey[k]; });
}

async function searchAllIndexers(deps, config, media) {
  var httpGet = deps.httpGet;
  var torboxClient = deps.torboxClient;
  var mode = String(config.indexerMode || "torrentio").toLowerCase();

  var useTorrentio = mode === "torrentio" || mode === "combined";
  var useJacRed = mode === "jacred" || mode === "combined";
  var useProwlarr = mode === "prowlarr" || mode === "combined";

  var tasks = [];
  var errors = [];

  if (useTorrentio) {
    tasks.push(searchTorrentio(httpGet, config, media).catch(function (e) { errors.push("Torrentio: " + e.message); return []; }));
  }
  if (useJacRed) {
    var hasJacRedUrl = !!(trimSlash(config.jacredUrl || (mode === "jacred" ? config.indexerUrl : "")));
    if (hasJacRedUrl) {
      tasks.push(searchJacRed(httpGet, config, media).catch(function (e) { errors.push("JacRed: " + e.message); return []; }));
    } else if (mode === "jacred") {
      errors.push("JacRed URL не настроен в Settings ▸ Plugins ▸ Tokki Play.");
    }
  }
  if (useProwlarr) {
    var hasProwlarrUrl = !!(trimSlash(config.prowlarrUrl || (mode === "prowlarr" ? config.indexerUrl : "")));
    if (hasProwlarrUrl) {
      tasks.push(searchProwlarr(httpGet, config, media).catch(function (e) { errors.push("Prowlarr: " + e.message); return []; }));
    } else if (mode === "prowlarr") {
      errors.push("Prowlarr URL не настроен в Settings ▸ Plugins ▸ Tokki Play.");
    }
  }

  var chunks = await Promise.all(tasks);
  var raw = [];
  chunks.forEach(function (arr) { if (Array.isArray(arr)) raw = raw.concat(arr); });
  var deduped = dedupeCandidates(raw);

  var scoreOpts = {
    preferredLang: config.preferredLang || "ru",
    langFallbackChain: String(config.langFallbackChain || "ru,en,orig").split(",").map(function (x) { return x.trim(); }).filter(Boolean),
    streamFilterMode: config.streamFilterMode || "ru_only_fallback",
    quality: config.preferredQuality || "1080p",
    avoid3D: config.avoid3D !== false,
    avoidHDR: config.avoidHDR !== false,
    avoidHardSubs: config.avoidHardSubs !== false,
  };

  // Batch-check TorBox cache status when API key is configured.
  // Pick a balanced set of up to 160 hashes (top 70 RU + top 70 EN/Orig + top 20 others)
  // so 400+ Torrentio results don't starve English/1080p cache checks.
  var apiKey = String(config.torboxApiKey || "").trim();
  if (apiKey && torboxClient && deduped.length) {
    var preRanked = scorer.filterAndRankStreams(deduped, Object.assign({}, scoreOpts, { streamFilterMode: "all" })).allStreams;
    var hashPick = [];
    var seenHash = {};
    function pushSlice(arr, limit) {
      var taken = 0;
      for (var i = 0; i < arr.length && taken < limit; i++) {
        var h = arr[i].infoHash ? arr[i].infoHash.toLowerCase() : "";
        if (h && !seenHash[h]) {
          seenHash[h] = true;
          hashPick.push(h);
          taken++;
        }
      }
    }
    pushSlice(preRanked.filter(function (c) { return c.isRussianAudio; }), 70);
    pushSlice(preRanked.filter(function (c) { return c.isEnglishOrOriginal; }), 70);
    pushSlice(preRanked, 20);

    if (hashPick.length) {
      try {
        var cachedMap = await torboxClient.checkCached(apiKey, hashPick);
        deduped.forEach(function (c) {
          if (c.infoHash && cachedMap[c.infoHash.toLowerCase()]) {
            c.cachedOnTorBox = true;
          }
        });
      } catch (e) {
        errors.push("TorBox cache check: " + e.message);
      }
    }
  }

  var ranked = scorer.filterAndRankStreams(deduped, scoreOpts);

  return Object.assign({}, ranked, { errors: errors });
}

module.exports = {
  searchTorrentio: searchTorrentio,
  searchJacRed: searchJacRed,
  searchProwlarr: searchProwlarr,
  searchAllIndexers: searchAllIndexers,
  dedupeCandidates: dedupeCandidates,
};
