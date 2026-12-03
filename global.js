// Tokki Play (Night Rabbit Lab) — GLOBAL entry (always available, no player window needed).
//
// Strict TorBox-only routing (Zero Direct P2P):
//   * Indexers (Torrentio / JacRed / Prowlarr) return metadata only (infoHash / magnet / .torrent metadata).
//   * All playback & downloads go exclusively through TorBox API (https://api.torbox.app).
//   * Only verified TorBox HTTPS CDN URLs (or already-downloaded local files) ever enter .m3u playlists or curl downloads.

const { preferences, menu, utils, global, http, file } = iina;
const log = iina.console;
const win = iina.standaloneWindow;

const storage = require("./lib/storage.js");
const scorer = require("./lib/russian-scorer.js");
const torbox = require("./lib/torbox.js");
const indexers = require("./lib/indexers.js");
const recommendations = require("./lib/recommendations.js");

const pref = (key, fallback) => {
  const v = preferences.get(key);
  return v === undefined || v === null || v === "" ? fallback : v;
};

// --- TorBox API key & migration --------------------------------------------
const torboxKey = () => {
  const k = (preferences.get("torboxApiKey") || "").trim();
  if (k) return k;
  const prov = (preferences.get("debridProvider") || "").trim();
  if (prov === "torbox") return (preferences.get("debridApiKey") || "").trim();
  return "";
};

(function migrateLegacyTorBoxKey() {
  const current = (preferences.get("torboxApiKey") || "").trim();
  const prov = (preferences.get("debridProvider") || "").trim();
  const legacy = (preferences.get("debridApiKey") || "").trim();
  if (!current && prov === "torbox" && legacy) {
    preferences.set("torboxApiKey", legacy);
    preferences.sync();
    log.log("Tokki Play migrated legacy TorBox key to torboxApiKey.");
  }
})();

// --- Safe shell runner & timers --------------------------------------------
function sh(script, args) {
  const pre = 'H=~; [ -n "$H" ] || eval "H=~$(id -un)"; A="$H/Library/Application Support/TokkiPlay"; S="$A/dl"; mkdir -p "$S"; ' +
    'xp() { case $1 in "~") printf %s "$H";; "~/"*) printf %s "$H/${1#"~/"}";; *) printf %s "$1";; esac; }; ';
  return utils.exec("/bin/bash", ["-c", pre + script, "cp"].concat((args || []).map(String)));
}

const later = typeof setTimeout === "function"
  ? (fn, ms) => setTimeout(fn, ms)
  : (fn, ms) => { utils.exec("/bin/sleep", [String(ms / 1000)]).then(fn, fn); return 1; };

// --- Persistent JSON State Store (@data + atomic Support dir mirror) --------
const DATA_STATE_PATH = "@data/tokkiplay-state.json";
let cachedStateText = "";

const store = storage.createStore({
  readText: () => {
    try {
      if (file && file.exists(DATA_STATE_PATH)) {
        const txt = file.read(DATA_STATE_PATH);
        if (txt && String(txt).trim()) {
          cachedStateText = String(txt);
          return cachedStateText;
        }
      }
    } catch (e) {
      log.log("Tokki Play state read (@data) note: " + e.message);
    }
    return cachedStateText;
  },
  writeText: (text) => {
    cachedStateText = text;
    try {
      if (file) file.write(DATA_STATE_PATH, text);
    } catch (e) {
      log.log("Tokki Play state write (@data) note: " + e.message);
    }
    sh('printf "%s" "$1" > "$A/state.json.tmp" && mv -f "$A/state.json.tmp" "$A/state.json"', [text])
      .catch((e) => log.error("Tokki Play state backup write failed: " + e.message));
  },
});

// Recover from Support/TokkiPlay/state.json if @data was empty on first launch, and migrate legacy prefs
const stateReady = (async () => {
  try {
    const hasData = (() => {
      try { return file && file.exists(DATA_STATE_PATH) && !!(file.read(DATA_STATE_PATH) || "").trim(); } catch (e) { return false; }
    })();
    if (!hasData) {
      const r = await sh('cat "$A/state.json" 2>/dev/null; true');
      const txt = (r && r.stdout || "").trim();
      if (txt) {
        cachedStateText = txt;
        try { if (file) file.write(DATA_STATE_PATH, txt); } catch (e) {}
      }
    }
    store.load();
    store.migrateLegacyPreferences({
      recentJson: preferences.get("recent"),
      progressJson: preferences.get("progress"),
    });
  } catch (e) {
    log.error("Tokki Play store init error: " + e.message);
  }
})();

// --- HTTP & Multipart Transport for TorBox and Indexers --------------------
function parseHeadersMap(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  Object.keys(rawHeaders).forEach((k) => { out[k] = String(rawHeaders[k]); });
  return out;
}

async function curlGet(url, opts) {
  const args = ["-sS", "-L", "--max-time", "25", "-w", "\n%{http_code}"];
  const headers = parseHeadersMap(opts && opts.headers);
  Object.keys(headers).forEach((k) => {
    args.push("-H", `${k}: ${headers[k]}`);
  });
  args.push(String(url));
  const res = await utils.exec("/usr/bin/curl", args);
  if (res.status !== 0 && !res.stdout) {
    throw new Error(res.stderr || ("curl exit " + res.status));
  }
  const out = String(res.stdout || "");
  const lastNl = out.lastIndexOf("\n");
  const statusCode = lastNl >= 0 ? parseInt(out.slice(lastNl + 1).trim(), 10) || 200 : 200;
  const text = lastNl >= 0 ? out.slice(0, lastNl) : out;
  let data = text;
  try { data = JSON.parse(text); } catch (e) {}
  return { statusCode, data, text };
}

async function httpGet(url, opts) {
  // Plain http:// (e.g., local JacRed/Prowlarr) uses curl to avoid macOS ATS blocks.
  if (/^http:\/\//i.test(url)) {
    return curlGet(url, opts);
  }
  try {
    const res = await http.get(url, opts);
    return {
      statusCode: res.statusCode || 200,
      data: res.data !== undefined ? res.data : res.text,
      text: res.text || (typeof res.data === "string" ? res.data : JSON.stringify(res.data || {})),
    };
  } catch (e) {
    // Fallback to curl if iina.http rejects on non-2xx or TLS quirks
    return curlGet(url, opts);
  }
}

async function postMultipart(url, opts) {
  const args = ["-sS", "--max-time", "30", "-X", "POST", "-w", "\n%{http_code}"];
  const headers = parseHeadersMap(opts && opts.headers);
  Object.keys(headers).forEach((k) => { args.push("-H", `${k}: ${headers[k]}`); });
  const fields = (opts && opts.fields) || {};
  Object.keys(fields).forEach((k) => {
    if (fields[k] !== undefined && fields[k] !== null) {
      args.push("-F", `${k}=${String(fields[k])}`);
    }
  });
  args.push(String(url));
  const res = await utils.exec("/usr/bin/curl", args);
  if (res.status !== 0 && !res.stdout) {
    throw new Error(res.stderr || ("curl POST exit " + res.status));
  }
  const out = String(res.stdout || "");
  const lastNl = out.lastIndexOf("\n");
  const statusCode = lastNl >= 0 ? parseInt(out.slice(lastNl + 1).trim(), 10) || 200 : 200;
  const text = lastNl >= 0 ? out.slice(0, lastNl) : out;
  let data = text;
  try { data = JSON.parse(text); } catch (e) {}
  return { statusCode, data, text };
}

// Safely transfer a .torrent metadata URL into TorBox without any local P2P or media download.
async function uploadTorrentUrl(apiUrl, opts) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const tHeaders = parseHeadersMap(opts && opts.torrentHeaders);
  const hArgs = [];
  Object.keys(tHeaders).forEach((k) => hArgs.push("-H", `${k}: ${tHeaders[k]}`));

  // Download ONLY metadata (max 10MB, no following magnet: redirects) and inspect headers
  const dlScript =
    'u=$1; shift; t="$S/' + id + '.torrent"; h="$S/' + id + '.hdr"; ' +
    'curl -sS --max-time 25 --max-filesize 10485760 -D "$h" -o "$t" "$@" "$u" 2>"$S/' + id + '.err"; rc=$?; ' +
    'loc=$(tr -d "\\r" < "$h" 2>/dev/null | awk "tolower(\\$1)==\\"location:\\"{print \\$2; exit}"); ' +
    'printf "%s\\n%s\\n%s" "$rc" "$loc" "$t"';
  const r = await sh(dlScript, [opts.torrentUrl].concat(hArgs));
  const [rcStr, loc, tmpPath] = String(r.stdout || "").split("\n");

  try {
    if (loc && /^magnet:/i.test(loc.trim())) {
      const fields = Object.assign({}, opts.fields || {}, { magnet: loc.trim() });
      return await postMultipart(apiUrl, { headers: opts.headers, fields });
    }
    if (rcStr !== "0" || !tmpPath) {
      throw new Error("Не удалось получить .torrent-метафайл от индексатора для передачи в TorBox.");
    }
    const args = ["-sS", "--max-time", "30", "-X", "POST", "-w", "\n%{http_code}"];
    const headers = parseHeadersMap(opts && opts.headers);
    Object.keys(headers).forEach((k) => args.push("-H", `${k}: ${headers[k]}`));
    const fields = (opts && opts.fields) || {};
    Object.keys(fields).forEach((k) => {
      if (fields[k] !== undefined && fields[k] !== null) args.push("-F", `${k}=${String(fields[k])}`);
    });
    args.push("-F", `file=@${tmpPath}`);
    args.push(String(apiUrl));
    const up = await utils.exec("/usr/bin/curl", args);
    const out = String(up.stdout || "");
    const lastNl = out.lastIndexOf("\n");
    const statusCode = lastNl >= 0 ? parseInt(out.slice(lastNl + 1).trim(), 10) || 200 : 200;
    const text = lastNl >= 0 ? out.slice(0, lastNl) : out;
    let data = text;
    try { data = JSON.parse(text); } catch (e) {}
    return { statusCode, data, text };
  } finally {
    sh('rm -f "$S/' + id + '.torrent" "$S/' + id + '.hdr" "$S/' + id + '.err"').catch(() => {});
  }
}

const torboxClient = torbox.createTorBoxClient({
  httpGet,
  postMultipart,
  uploadTorrentUrl,
  sleep: (ms) => new Promise((resolve) => later(resolve, ms)),
});

const recEngine = recommendations.createRecommendationEngine({ httpGet });

async function handleGetRecommendations(opts) {
  await stateReady;
  const st = store.getState();
  return recEngine.generate({
    favorites: store.listFavorites(),
    watchLater: store.listWatchLater(),
    progress: st.progress || {},
    recent: loadRecent(),
    dismissed: store.listDismissed(),
  }, {
    tmdbApiKey: (preferences.get("tmdbApiKey") || "").trim(),
    cinemetaUrl: (pref("cinemetaUrl", "https://v3-cinemeta.strem.io") || "").trim(),
    forceRefresh: !!(opts && opts.forceRefresh),
  });
}

function readIndexerConfig() {
  return {
    torboxApiKey: torboxKey(),
    indexerMode: pref("indexerMode", "torrentio"),
    indexerUrl: (preferences.get("indexerUrl") || "").trim(),
    indexerApiKey: (preferences.get("indexerApiKey") || "").trim(),
    jacredUrl: (preferences.get("jacredUrl") || "").trim(),
    jacredApiKey: (preferences.get("jacredApiKey") || "").trim(),
    prowlarrUrl: (preferences.get("prowlarrUrl") || "").trim(),
    prowlarrApiKey: (preferences.get("prowlarrApiKey") || "").trim(),
    torrentioUrl: (pref("torrentioUrl", "https://torrentio.strem.fun") || "").trim(),
    torrentioOptions: (preferences.get("torrentioOptions") || "").trim(),
    preferredLang: pref("preferredLang", "ru"),
    langFallbackChain: pref("langFallbackChain", "ru,en,orig"),
    streamFilterMode: pref("streamFilterMode", "ru_only_fallback"),
    preferredQuality: pref("preferredQuality", "1080p"),
    avoid3D: pref("avoid3D", true) !== false,
    avoidHDR: pref("avoidHDR", true) !== false,
    avoidHardSubs: pref("avoidHardSubs", true) !== false,
  };
}

// --- UI Messaging & State --------------------------------------------------
const toUI = (name, data) => { try { win.postMessage(name, data); } catch (e) {} };
const status = (message) => toUI("status", { message });

const SAVEABLE = { discoverLang: true, tmdbApiKey: true, streamFilterMode: true, indexerMode: true };
function savePref(key, value) {
  if (!SAVEABLE[key]) return;
  preferences.set(key, typeof value === "string" ? value : "");
  preferences.sync();
}

const RECENT_MAX = 8;
function loadRecent() {
  try {
    const list = JSON.parse(preferences.get("recent") || "[]");
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}
function addRecent(item) {
  if (!item || !item.id) return;
  const list = [item].concat(loadRecent().filter((r) => r.id !== item.id));
  preferences.set("recent", JSON.stringify(list.slice(0, RECENT_MAX)));
  preferences.sync();
}

function withResume(list) {
  const st = store.getState();
  const P = st.progress || {};
  return list.map((r) => {
    const p = P[r.id];
    if (!p || !(p.positionSec > 0) || p.completed) return r;
    const clock = Math.floor(p.positionSec / 60) + ":" + String(Math.floor(p.positionSec % 60)).padStart(2, "0");
    const ep = p.season != null && p.episode != null ? `S${p.season}E${p.episode} · ` : "";
    return Object.assign({}, r, { resume: ep + "resume " + clock });
  });
}

function removeRecent(id) {
  if (!id) return;
  preferences.set("recent", JSON.stringify(loadRecent().filter((r) => r.id !== id)));
  preferences.sync();
  store.removeProgress(id);
}

function buildState() {
  const st = store.getState();
  const favs = store.listFavorites();
  const wl = store.listWatchLater();
  const cw = store.listContinueWatching();
  return {
    torboxConfigured: !!torboxKey(),
    debridConfigured: !!torboxKey(),
    debridProvider: "torbox",
    debridName: "TorBox",
    indexerMode: pref("indexerMode", "torrentio"),
    jacredConfigured: !!(preferences.get("jacredUrl") || (pref("indexerMode", "") === "jacred" && preferences.get("indexerUrl"))),
    prowlarrConfigured: !!(preferences.get("prowlarrUrl") || (pref("indexerMode", "") === "prowlarr" && preferences.get("indexerUrl"))),
    torrentioOptions: (preferences.get("torrentioOptions") || "").trim(),
    preferredQuality: pref("preferredQuality", "1080p"),
    downloadQuality: (preferences.get("downloadQuality") || "").trim(),
    preferredLang: pref("preferredLang", "ru"),
    langFallbackChain: pref("langFallbackChain", "ru,en,orig"),
    streamFilterMode: pref("streamFilterMode", "ru_only_fallback"),
    autoResume: pref("autoResume", true) !== false,
    understoodLangs: pref("understoodLangs", "ru,en"),
    audioPriority: pref("audioPriority", "ru,en,orig"),
    subtitleLangs: pref("subtitleLangs", "ru,en"),
    discoverLang: (preferences.get("discoverLang") || "").trim(),
    tmdbApiKey: (preferences.get("tmdbApiKey") || "").trim(),
    avoid3D: pref("avoid3D", true) !== false,
    avoidHDR: pref("avoidHDR", true) !== false,
    avoidHardSubs: pref("avoidHardSubs", true) !== false,
    maxAlternates: parseInt(pref("maxAlternates", "6"), 10) || 6,
    concurrency: parseInt(pref("concurrency", "6"), 10) || 6,
    cinemetaUrl: (pref("cinemetaUrl", "https://v3-cinemeta.strem.io") || "").trim(),
    torrentioUrl: (pref("torrentioUrl", "https://torrentio.strem.fun") || "").trim(),
    recent: withResume(loadRecent()),
    favorites: favs,
    watchLater: wl,
    continueWatching: cw,
    dismissedIds: store.listDismissed().map((x) => x.mediaId),
    progressByMedia: st.progress || {},
  };
}

let hasActivePlayer = false;

function broadcastState() {
  const st = buildState();
  toUI("state", st);
  if (hasActivePlayer) {
    try { global.postMessage(null, "cp-state", st); } catch (e) {}
  }
}

function sendState() {
  toUI("state", buildState());
}

// --- Playlist Persistence & Launch -----------------------------------------
async function writeFile(name, text) {
  const script =
    'd=~/Library/Caches/TokkiPlay; mkdir -p "$d"; f="$d/$1"; ' +
    'printf "%s" "$2" > "$f"; printf "%s" "$f"';
  const res = await utils.exec("/bin/bash", ["-c", script, "cp", name, text]);
  if (res.status !== 0) throw new Error(res.stderr || "exit " + res.status);
  return res.stdout.trim();
}

const LANG_MAX = 20;
function saveLang(file, lang) {
  if (!lang) return;
  let map = {};
  try { map = JSON.parse(preferences.get("langByPlaylist") || "{}") || {}; } catch (e) {}
  delete map[file];
  map[file] = lang;
  const keys = Object.keys(map);
  keys.slice(0, Math.max(0, keys.length - LANG_MAX)).forEach((k) => delete map[k]);
  preferences.set("langByPlaylist", JSON.stringify(map));
  preferences.set("lastLang", JSON.stringify(lang));
  preferences.sync();
}

const STREAMS_MAX = 8;
function saveStreams(file, streams) {
  if (!streams || !streams.length) return;
  let map = {};
  try { map = JSON.parse(preferences.get("streamsByPlaylist") || "{}") || {}; } catch (e) {}
  delete map[file];
  map[file] = streams;
  const keys = Object.keys(map);
  keys.slice(0, Math.max(0, keys.length - STREAMS_MAX)).forEach((k) => delete map[k]);
  preferences.set("streamsByPlaylist", JSON.stringify(map));
  preferences.sync();
}

const SOURCES_MAX = 12;
function saveSources(file, sources) {
  if (!sources || !sources.length) return;
  let map = {};
  try { map = JSON.parse(preferences.get("sourcesByPlaylist") || "{}") || {}; } catch (e) {}
  delete map[file];
  map[file] = sources;
  const keys = Object.keys(map);
  keys.slice(0, Math.max(0, keys.length - SOURCES_MAX)).forEach((k) => delete map[k]);
  preferences.set("sourcesByPlaylist", JSON.stringify(map));
  preferences.sync();
}

// Validate every playable URL before creating an .m3u! Local downloaded files (/)
// are allowed; any remote URL MUST pass torbox.assertTorBoxHttpsUrl.
function assertPlaylistUrlsSafe(streams) {
  for (const alts of streams || []) {
    for (const s of alts || []) {
      if (!s || !s.u) continue;
      if (String(s.u).startsWith("/")) continue; // local downloaded file
      torbox.assertTorBoxHttpsUrl(s.u);
    }
  }
}

async function openPlaylist(name, text, lang, streams, sources) {
  assertPlaylistUrlsSafe(streams);
  const safe = (name || "tokkiplay").replace(/[^\w.\-]+/g, "_");
  const file = safe.endsWith(".m3u") ? safe : safe + ".m3u";
  const path = await writeFile(file, text);
  saveLang(file, lang);
  saveStreams(file, streams);
  if (sources) saveSources(file, sources);
  hasActivePlayer = true;
  log.log("Tokki Play opening: " + path);
  global.createPlayerInstance({ url: path, enablePlugins: true });
  return file;
}

async function handleOpen(payload) {
  const { name, text, recent, lang, streams, sources } = payload || {};
  await openPlaylist(name, text, lang, streams, sources);
  addRecent(recent);
}

// --- TorBox Search & Resolution Engine -------------------------------------
function formatStreamLabel(c) {
  const parts = [];
  if (c.badges && c.badges.length) parts.push(c.badges.slice(0, 3).join(" · "));
  if (c.tracker) parts.push(c.tracker);
  return parts.join(" · ") || c.title || "TorBox Stream";
}

function buildLangPlan(media) {
  const chain = String(pref("langFallbackChain", "ru,en,orig")).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const alangList = [];
  chain.forEach((c) => {
    if (c === "ru") ["rus", "ru"].forEach((x) => { if (!alangList.includes(x)) alangList.push(x); });
    else if (c === "en") ["eng", "en"].forEach((x) => { if (!alangList.includes(x)) alangList.push(x); });
  });
  if (!alangList.length) alangList.push("rus", "ru", "eng", "en");
  const slangRaw = String(pref("subtitleLangs", "ru,en")).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const slangList = [];
  slangRaw.forEach((c) => {
    if (c === "ru") ["rus", "ru"].forEach((x) => { if (!slangList.includes(x)) slangList.push(x); });
    else if (c === "en") ["eng", "en"].forEach((x) => { if (!slangList.includes(x)) slangList.push(x); });
    else if (!slangList.includes(c)) slangList.push(c);
  });
  return {
    alang: alangList.join(","),
    slang: slangList.length ? slangList.join(",") : "rus,ru,eng,en",
    type: media.type === "movie" ? "movie" : "series",
    fallbackChain: chain,
  };
}

async function searchStreamsForMedia(media) {
  await stateReady;
  const cfg = readIndexerConfig();
  return indexers.searchAllIndexers({ httpGet, torboxClient }, cfg, media);
}

// Resolve a single entry using either a user-picked candidate or the highest-ranked Russian candidate.
async function resolveEntryThroughTorBox(entry, preferredCandidate, apiKey, packTorrent) {
  // Check local downloaded file first
  await dlLoaded;
  const sid = entry.type === "movie" ? entry.id : `${entry.id}:${entry.season}:${entry.episode}`;
  const local = dlBySidLookup(sid);
  if (local && local.status === "done" && local.path) {
    return {
      ok: true,
      url: local.path,
      label: "Downloaded",
      source: {
        provider: "torbox",
        sourceIndexer: "local",
        streamTitle: "Downloaded",
        infoHash: "",
        torrentId: null,
        fileId: null,
        fileName: local.path.split("/").pop() || "",
      },
      alternates: [{ u: local.path, l: "Downloaded" }],
      packTorrent: null,
    };
  }

  // If part of an already-resolved season pack in TorBox, grab the episode file directly!
  if (packTorrent && Array.isArray(packTorrent.files) && packTorrent.files.length) {
    const fileHit = scorer.selectVideoFile(packTorrent.files, {
      type: entry.type,
      season: entry.season,
      episode: entry.episode,
    });
    if (fileHit) {
      const freshUrl = await torboxClient.requestDownloadLink(apiKey, packTorrent.id, fileHit.id);
      const src = {
        provider: "torbox",
        sourceIndexer: packTorrent._sourceIndexer || "torrentio",
        streamTitle: packTorrent._streamTitle || packTorrent.name || "",
        infoHash: torbox.normalizeHash(packTorrent.hash),
        torrentId: Number(packTorrent.id),
        fileId: Number(fileHit.id),
        fileName: String(fileHit.short_name || fileHit.name || ""),
      };
      return {
        ok: true,
        url: freshUrl,
        label: packTorrent._label || src.streamTitle,
        source: src,
        alternates: [{ u: freshUrl, l: packTorrent._label || src.streamTitle, source: src }],
        packTorrent,
      };
    }
  }

  const mediaQuery = {
    mediaId: entry.id,
    type: entry.type || "movie",
    title: entry.show || entry.title || entry.label,
    originalTitle: entry.originalTitle || entry.show || "",
    ruTitle: entry.ruTitle || "",
    year: entry.year || "",
    season: entry.season,
    episode: entry.episode,
  };

  let candidates = [];
  if (preferredCandidate) {
    candidates = [preferredCandidate];
  } else {
    const searchRes = await searchStreamsForMedia(mediaQuery);
    candidates = searchRes.streams || [];
    if (!candidates.length) {
      return {
        ok: false,
        status: "NO_STREAMS",
        message: searchRes.errors && searchRes.errors.length
          ? searchRes.errors.join("; ")
          : "Подходящие раздачи не найдены.",
      };
    }
  }

  // Prefer cached candidates when auto-picking, while keeping ranked order
  const ordered = preferredCandidate
    ? candidates
    : candidates.filter((c) => c.cachedOnTorBox).concat(candidates.filter((c) => !c.cachedOnTorBox));

  let lastCloudPending = null;
  let lastError = null;
  const maxTry = preferredCandidate ? 1 : Math.min(4, ordered.length);

  for (let i = 0; i < maxTry; i++) {
    const cand = ordered[i];
    try {
      const res = await torboxClient.resolveReleaseToStream(apiKey, cand, {
        type: entry.type || "movie",
        season: entry.season,
        episode: entry.episode,
      });
      if (res.ok) {
        const label = formatStreamLabel(cand);
        const maxAlts = parseInt(pref("maxAlternates", "6"), 10) || 6;
        const others = candidates.filter((x) => x.infoHash !== cand.infoHash);
        const altPick = [];
        const altSeen = {};
        const addAlt = (x) => {
          const k = (x.infoHash || x.title || "") + ":" + (x.fileIdx != null ? x.fileIdx : "");
          if (!altSeen[k] && altPick.length < Math.max(0, maxAlts - 1)) {
            altSeen[k] = true;
            altPick.push({ u: null, l: formatStreamLabel(x), candidate: x });
          }
        };
        // Keep top ranked alternates, ensuring at least 1-2 cached EN/Orig options are included when available
        others.slice(0, Math.max(1, maxAlts - 3)).forEach(addAlt);
        others.filter((x) => x.cachedOnTorBox && x.isEnglishOrOriginal).slice(0, 2).forEach(addAlt);
        others.forEach(addAlt);
        const alts = [{ u: res.url, l: label, source: res.source }].concat(altPick);
        // Fetch full torrent info once so multi-episode season packs can share it
        let nextPack = null;
        if (entry.type !== "movie" && res.source.torrentId != null) {
          const fullT = await torboxClient.getMyList(apiKey, { id: res.source.torrentId, bypassCache: false }).catch(() => null);
          if (fullT && Array.isArray(fullT.files) && fullT.files.length > 1) {
            nextPack = Object.assign({}, fullT, {
              _sourceIndexer: res.source.sourceIndexer,
              _streamTitle: res.source.streamTitle,
              _label: label,
            });
          }
        }
        return {
          ok: true,
          url: res.url,
          label,
          source: res.source,
          alternates: alts,
          packTorrent: nextPack,
        };
      }
      if (res.status === "DOWNLOADING_IN_CLOUD") {
        lastCloudPending = res;
        if (preferredCandidate) return res;
      } else {
        lastError = res;
      }
    } catch (e) {
      if (e.code === "NO_API_KEY" || e.code === "INVALID_API_KEY") throw e;
      lastError = { ok: false, status: e.code || "TORBOX_ERROR", message: e.message };
    }
  }

  return lastCloudPending || lastError || {
    ok: false,
    status: "NO_CACHED_STREAMS",
    message: "Не удалось получить готовую ссылку через TorBox.",
  };
}

function dlBySidLookup(sid) {
  return dl.find((x) => x && x.sid === sid);
}

async function handlePlayAuto(payload) {
  await stateReady;
  const apiKey = torboxKey();
  if (!apiKey) {
    return {
      ok: false,
      status: "NO_API_KEY",
      message: "Не задан TorBox API-ключ. Откройте Settings ▸ Plugins ▸ Tokki Play и вставьте ключ TorBox.",
    };
  }

  const entries = (payload && payload.entries) || [];
  if (!entries.length) return { ok: false, status: "EMPTY", message: "Нет элементов для воспроизведения." };

  const first = entries[0];
  const savedProg = store.getProgress(first.id);
  const prefAudioTitle = payload.preferredAudioTitle !== undefined
    ? payload.preferredAudioTitle
    : (savedProg && savedProg.preferredAudioTitle) || "";
  const prefAudioLang = payload.preferredAudioLang !== undefined
    ? payload.preferredAudioLang
    : (savedProg && savedProg.preferredAudioLang) || "rus";

  const firstRes = await resolveEntryThroughTorBox(first, payload.preferredCandidate || null, apiKey, null);
  if (!firstRes.ok) {
    return firstRes;
  }

  const lines = ["#EXTM3U"];
  const subIds = [];
  const streams = [];
  const sources = [];
  let packTorrent = firstRes.packTorrent;

  const pushItem = (entry, res, resumeSec) => {
    const sid = entry.type === "movie" ? entry.id : `${entry.id}:${entry.season}:${entry.episode}`;
    lines.push("#EXTINF:-1," + (entry.label || entry.show || sid));
    lines.push(res.url);
    subIds.push(sid);
    streams.push(res.alternates.filter((a) => !!a.u || !!a.candidate));
    sources.push({
      mediaId: entry.id,
      tmdbId: entry.tmdbId || null,
      type: entry.type || "movie",
      title: entry.show || entry.title || entry.label || entry.id,
      poster: entry.poster || "",
      year: entry.year || "",
      season: entry.season != null ? Number(entry.season) : null,
      episode: entry.episode != null ? Number(entry.episode) : null,
      episodeTitle: entry.title || "",
      source: res.source,
      resumePositionSec: resumeSec || 0,
      preferredAudioTitle: prefAudioTitle,
      preferredAudioLang: prefAudioLang,
    });
  };

  pushItem(first, firstRes, Number(payload.resumePositionSec) || 0);

  // Resolve subsequent episodes in the season (from the same TorBox pack first, else cached search)
  for (let i = 1; i < entries.length; i++) {
    const e = entries[i];
    try {
      const r = await resolveEntryThroughTorBox(e, null, apiKey, packTorrent);
      if (r && r.ok) {
        if (!packTorrent && r.packTorrent) packTorrent = r.packTorrent;
        pushItem(e, r, 0);
      }
    } catch (err) {
      log.log("Tokki Play queued episode skip (" + (e.label || i) + "): " + err.message);
    }
  }

  const plan = buildLangPlan(first);
  plan.subIds = subIds;
  plan.mediaId = first.id;
  plan.preferredAudioTitle = prefAudioTitle;
  plan.preferredAudioLang = prefAudioLang;

  await handleOpen({
    name: payload.playlistName || first.label || first.id,
    text: lines.join("\n") + "\n",
    recent: payload.recentItem,
    lang: plan,
    streams,
    sources,
  });

  // Immediately persist initial source & audio profile so even a quick close remembers them
  const recentGenres = (payload && payload.recentItem && Array.isArray(payload.recentItem.genres))
    ? payload.recentItem.genres
    : (Array.isArray(first.genres) ? first.genres : []);
  store.saveProgress({
    mediaId: first.id,
    tmdbId: first.tmdbId || null,
    type: first.type || "movie",
    title: first.show || first.title || first.id,
    poster: first.poster || "",
    year: first.year || "",
    genres: recentGenres,
    season: first.season != null ? Number(first.season) : null,
    episode: first.episode != null ? Number(first.episode) : null,
    episodeTitle: first.title || "",
    positionSec: Number(payload.resumePositionSec) || 0,
    durationSec: (savedProg && savedProg.durationSec) || 0,
    source: firstRes.source,
    preferredAudioLang: prefAudioLang,
    preferredAudioTitle: prefAudioTitle,
  });
  broadcastState();

  return { ok: true, count: sources.length };
}

async function fetchCinemetaEpisodesAfter(prog) {
  if (!prog || prog.type === "movie" || prog.season == null || prog.episode == null) return [];
  try {
    const cm = (pref("cinemetaUrl", "https://v3-cinemeta.strem.io") || "").replace(/\/+$/, "");
    const res = await httpGet(`${cm}/meta/series/${encodeURIComponent(prog.mediaId)}.json`);
    const body = typeof res.data === "object" && res.data ? res.data : JSON.parse(res.text || "{}");
    const videos = (body && body.meta && Array.isArray(body.meta.videos)) ? body.meta.videos : [];
    return videos
      .filter((v) => Number(v.season) === Number(prog.season) && Number(v.episode) > Number(prog.episode))
      .sort((a, b) => Number(a.episode) - Number(b.episode))
      .map((v) => ({
        type: "series",
        id: prog.mediaId,
        season: Number(v.season),
        episode: Number(v.episode),
        label: `S${v.season}E${pad2(v.episode)}` + (v.name || v.title ? ` · ${v.name || v.title}` : ""),
        show: prog.title,
        title: v.name || v.title || "",
        poster: prog.poster || "",
        year: prog.year || "",
      }));
  } catch (e) {
    return [];
  }
}

async function handleResumeTitle(payload) {
  await stateReady;
  const mediaId = payload && payload.mediaId;
  const prog = store.getProgress(mediaId);
  if (!prog) {
    return { ok: false, status: "NO_PROGRESS", message: "Сохранённый прогресс не найден." };
  }

  const apiKey = torboxKey();
  if (!apiKey) {
    return {
      ok: false,
      status: "NO_API_KEY",
      message: "Не задан TorBox API-ключ. Укажите его в настройках плагина.",
      mediaId,
      season: prog.season,
      episode: prog.episode,
      positionSec: prog.positionSec,
    };
  }

  const mediaInfo = {
    type: prog.type,
    season: prog.season,
    episode: prog.episode,
  };
  const refreshed = await torboxClient.refreshSavedSource(apiKey, prog.source, mediaInfo);
  if (!refreshed.ok) {
    return {
      ok: false,
      status: refreshed.status || "SOURCE_UNAVAILABLE",
      message: refreshed.message,
      mediaId: prog.mediaId,
      type: prog.type,
      title: prog.title,
      poster: prog.poster,
      year: prog.year,
      season: prog.season,
      episode: prog.episode,
      episodeTitle: prog.episodeTitle,
      positionSec: prog.positionSec,
      preferredAudioTitle: prog.preferredAudioTitle,
      preferredAudioLang: prog.preferredAudioLang,
    };
  }

  const isMovie = prog.type === "movie" || prog.season == null;
  const firstEntry = {
    type: prog.type,
    id: prog.mediaId,
    tmdbId: prog.tmdbId,
    season: prog.season,
    episode: prog.episode,
    label: isMovie
      ? prog.title + (prog.year ? ` (${prog.year})` : "")
      : `S${prog.season}E${pad2(prog.episode)}` + (prog.episodeTitle ? ` · ${prog.episodeTitle}` : ""),
    show: prog.title,
    title: prog.episodeTitle || "",
    poster: prog.poster || "",
    year: prog.year || "",
  };

  const lines = ["#EXTM3U", "#EXTINF:-1," + firstEntry.label, refreshed.url];
  const sid = isMovie ? prog.mediaId : `${prog.mediaId}:${prog.season}:${prog.episode}`;
  const subIds = [sid];
  const label = (refreshed.source && refreshed.source.streamTitle) || "TorBox";
  const streams = [[{ u: refreshed.url, l: label, source: refreshed.source }]];
  const sources = [{
    mediaId: prog.mediaId,
    tmdbId: prog.tmdbId || null,
    type: prog.type,
    title: prog.title,
    poster: prog.poster || "",
    year: prog.year || "",
    season: prog.season,
    episode: prog.episode,
    episodeTitle: prog.episodeTitle || "",
    source: refreshed.source,
    resumePositionSec: Number(prog.positionSec) || 0,
    preferredAudioTitle: prog.preferredAudioTitle || "",
    preferredAudioLang: prog.preferredAudioLang || "rus",
  }];

  // Queue following episodes of the same season from the same TorBox torrent if available
  if (!isMovie && refreshed.source && refreshed.source.torrentId != null) {
    const nextEps = Array.isArray(payload.followingEntries) && payload.followingEntries.length
      ? payload.followingEntries
      : await fetchCinemetaEpisodesAfter(prog);
    if (nextEps.length) {
      const packTorrent = await torboxClient.getMyList(apiKey, { id: refreshed.source.torrentId, bypassCache: false }).catch(() => null);
      if (packTorrent && Array.isArray(packTorrent.files) && packTorrent.files.length > 1) {
        packTorrent._sourceIndexer = refreshed.source.sourceIndexer;
        packTorrent._streamTitle = refreshed.source.streamTitle;
        packTorrent._label = label;
        for (const ep of nextEps) {
          try {
            const epRes = await resolveEntryThroughTorBox(ep, null, apiKey, packTorrent);
            if (epRes && epRes.ok) {
              const epSid = `${ep.id}:${ep.season}:${ep.episode}`;
              lines.push("#EXTINF:-1," + ep.label);
              lines.push(epRes.url);
              subIds.push(epSid);
              streams.push(epRes.alternates);
              sources.push({
                mediaId: ep.id,
                tmdbId: prog.tmdbId || null,
                type: prog.type,
                title: prog.title,
                poster: prog.poster || "",
                year: prog.year || "",
                season: ep.season,
                episode: ep.episode,
                episodeTitle: ep.title || "",
                source: epRes.source,
                resumePositionSec: 0,
                preferredAudioTitle: prog.preferredAudioTitle || "",
                preferredAudioLang: prog.preferredAudioLang || "rus",
              });
            }
          } catch (e) {}
        }
      }
    }
  }

  const plan = buildLangPlan(firstEntry);
  plan.subIds = subIds;
  plan.mediaId = prog.mediaId;
  plan.preferredAudioTitle = prog.preferredAudioTitle || "";
  plan.preferredAudioLang = prog.preferredAudioLang || "rus";

  const playlistName = isMovie
    ? firstEntry.label
    : `${prog.title} S${prog.season} from E${pad2(prog.episode)}`;

  await handleOpen({
    name: playlistName,
    text: lines.join("\n") + "\n",
    recent: { id: prog.mediaId, type: prog.type === "movie" ? "movie" : "series", name: prog.title, poster: prog.poster || "", releaseInfo: prog.year || "" },
    lang: plan,
    streams,
    sources,
  });

  broadcastState();
  return { ok: true };
}

// --- IMDb title suggestions ------------------------------------------------
async function imdbSuggest(q) {
  const s = String(q || "").trim().toLowerCase().slice(0, 100);
  if (!s) return [];
  const res = await http.get(`https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(s)}.json`);
  if (res.statusCode && res.statusCode >= 400) throw new Error("HTTP " + res.statusCode);
  const d = typeof res.data === "object" && res.data ? res.data : JSON.parse(res.text || res.data || "{}");
  return (d.d || []).filter((x) => /^tt\d+$/.test(x.id || "")).map((x) => ({
    id: x.id, l: x.l, qid: x.qid, y: x.y, yr: x.yr, rank: x.rank, img: x.i && x.i.imageUrl,
  }));
}

// --- Standalone Panel Window -----------------------------------------------
let showDownloadsOnReady = false;
function openPanel() {
  win.loadFile("ui/panel.html");

  win.onMessage("ready", async () => {
    await stateReady;
    sendState();
    if (showDownloadsOnReady) { showDownloadsOnReady = false; toUI("showDownloads", {}); }
  });

  win.onMessage("open", async (payload) => {
    try {
      status("Opening in IINA…");
      await handleOpen(payload);
      sendState();
      status("Now playing in IINA");
    } catch (e) {
      log.error("Tokki Play open failed: " + e.message);
      status("Couldn’t open in IINA: " + e.message);
    }
  });

  win.onMessage("searchStreams", async (d) => {
    const reqId = d && d.reqId;
    try {
      const result = await searchStreamsForMedia((d && d.media) || {});
      toUI("searchStreamsResult", Object.assign({ reqId, ok: true }, result));
    } catch (e) {
      toUI("searchStreamsResult", { reqId, ok: false, message: e.message, streams: [], errors: [e.message] });
    }
  });

  win.onMessage("playAuto", async (d) => {
    const reqId = d && d.reqId;
    try {
      status("Резолвинг через TorBox…");
      const res = await handlePlayAuto(d || {});
      toUI("playResult", Object.assign({ reqId }, res));
      if (res.ok) status("Now playing in IINA");
      else status(res.message || "Не удалось открыть через TorBox");
    } catch (e) {
      log.error("Tokki Play playAuto failed: " + e.message);
      toUI("playResult", { reqId, ok: false, status: e.code || "ERROR", message: e.message });
      status(e.message);
    }
  });

  win.onMessage("resumeTitle", async (d) => {
    const reqId = d && d.reqId;
    try {
      status("Восстанавливаем поток через TorBox…");
      const res = await handleResumeTitle(d || {});
      toUI("resumeResult", Object.assign({ reqId }, res));
      if (res.ok) status("Продолжение открыто в IINA");
      else status(res.message || "Источник недоступен");
    } catch (e) {
      log.error("Tokki Play resumeTitle failed: " + e.message);
      toUI("resumeResult", { reqId, ok: false, status: e.code || "ERROR", message: e.message });
      status(e.message);
    }
  });

  win.onMessage("toggleFavorite", async (d) => {
    await stateReady;
    const res = store.toggleFavorite(d && d.item);
    broadcastState();
    toUI("listToggled", { kind: "favorites", active: res.active, item: res.item });
  });

  win.onMessage("toggleWatchLater", async (d) => {
    await stateReady;
    const res = store.toggleWatchLater(d && d.item);
    broadcastState();
    toUI("listToggled", { kind: "watchLater", active: res.active, item: res.item });
  });

  win.onMessage("removeProgress", async (d) => {
    await stateReady;
    if (d && d.mediaId) store.removeProgress(d.mediaId);
    recEngine.invalidate();
    broadcastState();
  });

  win.onMessage("getRecommendations", async (d) => {
    const reqId = d && d.reqId;
    try {
      const res = await handleGetRecommendations(d || {});
      toUI("recommendationsResult", Object.assign({ reqId }, res));
    } catch (e) {
      toUI("recommendationsResult", { reqId, ok: false, message: e.message, forYou: [], seedShelves: [], genreShelves: [] });
    }
  });

  win.onMessage("dismissRec", async (d) => {
    await stateReady;
    store.dismissRecommendation(d && d.item);
    recEngine.invalidate();
    broadcastState();
  });

  win.onMessage("savePref", (d) => savePref(d && d.key, d && d.value));
  win.onMessage("removeRecent", (d) => { removeRecent(d && d.id); broadcastState(); });
  win.onMessage("download", async (d) => { await dlLoaded; toUI("dlAdded", await dlAdd(d && d.items)); });
  win.onMessage("dlAction", (a) => dlAction(a));
  win.onMessage("coffee", () => openCoffee());
  win.onMessage("dlGet", async () => { await dlLoaded; await dlCheckFiles(); toUI("downloads", dlView()); });
  win.onMessage("imdbSuggest", async (d) => {
    if (!d || !d.key) return;
    try { toUI("imdbSuggest", { key: d.key, items: await imdbSuggest(d.q) }); }
    catch (e) { log.log("Tokki Play IMDb search failed: " + e.message); toUI("imdbSuggest", { key: d.key, failed: true }); }
  });

  win.setProperty({ title: "Tokki Play", resizable: true });
  win.setFrame(940, 740);
  win.open();
}

function closePanel() {
  win.close();
}

// ---------------------------------------------------------------------------
// Downloads (TorBox HTTPS only)
// ---------------------------------------------------------------------------
const DL_WORKER = String.raw`# Tokki Play download worker: fetches one URL to "$dest", resuming any
# "$dest.part". Leaves <state>/<id>.hdr (response headers, for the total size),
# <id>.err (curl's message) and, when it ends on its own, <id>.rc (exit code).
id=$1; url=$2; dest=$3; s=$4
part="$dest.part"; c=
trap '[ -n "$c" ] && kill "$c" 2>/dev/null; exit 143' TERM INT HUP
rm -f "$s/$id.rc"
mkdir -p "$(dirname "$dest")" || { echo 73 > "$s/$id.rc"; exit 73; }
get() {
  curl -L -f -sS --retry 5 --retry-delay 5 --connect-timeout 20 --speed-limit 1024 --speed-time 120 \
       -A "Mozilla/5.0 (Macintosh) TokkiPlay" "$@" -D "$s/$id.hdr" -o "$part" "$url" 2> "$s/$id.err" &
  c=$!; wait "$c"; rc=$?; c=
}
get -C -
if [ $rc -eq 33 ]; then rm -f "$part"; get; fi
if [ $rc -eq 22 ] && grep -q "^HTTP/[0-9.]* 416" "$s/$id.hdr" 2>/dev/null; then rc=0; fi
if [ $rc -eq 0 ]; then mv -f "$part" "$dest" || rc=74; fi
echo $rc > "$s/$id.rc"
`;

const DL_STATUS = String.raw`s=$1; shift
while [ $# -ge 3 ]; do
  id=$1; pid=$2; f=$3; shift 3
  b=$(stat -f%z "$f.part" 2>/dev/null || stat -f%z "$f" 2>/dev/null || echo 0)
  a=0; [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && a=1
  rc=$(cat "$s/$id.rc" 2>/dev/null)
  t=$(tr -d '\r' < "$s/$id.hdr" 2>/dev/null | awk '/^HTTP\//{r="";l=""} tolower($1)=="content-range:"{n=split($3,x,"/"); r=x[n]} tolower($1)=="content-length:"{l=$2} END{print (r!=""&&r!="*")?r:l+0}')
  e=; [ -n "$rc" ] && [ "$rc" != 0 ] && e=$(tail -n 1 "$s/$id.err" 2>/dev/null | tr '|\n' '  ')
  echo "$id|$b|$a|$rc|$t|$e"
done
`;

let dl = [];
let dlPollTimer = null, dlSaveTimer = null, dlPolling = false;
const dlMax = () => Math.max(1, Math.min(6, parseInt(pref("maxDownloads", "2"), 10) || 2));
const dlDir = () => (pref("downloadDir", "~/Movies/TokkiPlay") || "").trim() || "~/Movies/TokkiPlay";
const dlFind = (id) => dl.find((d) => d.id === id);
const pad2 = (n) => String(n).padStart(2, "0");

async function dlLoad() {
  try {
    const r = await sh('cat "$A/downloads.json" 2>/dev/null; true');
    const list = JSON.parse((r.stdout || "").trim() || "[]");
    if (Array.isArray(list)) dl = list.filter((d) => d && d.id && d.sid);
  } catch (e) { log.log("Tokki Play downloads list unreadable: " + e.message); }
  try { await sh('printf "%s" "$1" > "$A/cp-dl.sh"; printf "%s" "$2" > "$A/cp-dlstat.sh"', [DL_WORKER, DL_STATUS]); }
  catch (e) { log.error("Tokki Play couldn't install the download worker: " + e.message); }
  await dlCheckFiles();
  dlPump();
  dlPoll();
}
const dlLoaded = dlLoad();

function dlSave() {
  if (dlSaveTimer) return;
  dlSaveTimer = later(() => {
    dlSaveTimer = null;
    sh('printf "%s" "$1" > "$A/downloads.json.tmp" && mv -f "$A/downloads.json.tmp" "$A/downloads.json"', [JSON.stringify(dl)])
      .catch((e) => log.error("Tokki Play couldn't save downloads: " + e.message));
  }, 300);
}

function dlView() {
  return dl.map((d) => ({
    id: d.id, sid: d.sid, imdb: d.imdb, kind: d.kind, show: d.show, title: d.title, season: d.season, episode: d.episode,
    year: d.year, poster: d.poster, label: (d.alts[d.alt] || {}).l || "", status: d.status, got: d.got || 0, total: d.total || 0,
    speed: Math.round(d.speed || 0), error: d.error || "", path: d.path || "", alt: d.alt, alts: d.alts.length,
  }));
}
function dlBroadcast() {
  const v = dlView();
  try { toUI("downloads", v); } catch (e) {}
  if (hasActivePlayer) {
    try { global.postMessage(null, "cp-downloads", v); } catch (e) {}
  }
}
function dlNotify(text) {
  utils.exec("/usr/bin/osascript", ["-e", "on run a", "-e", 'display notification (item 1 of a) with title "Tokki Play"', "-e", "end run", text]).catch(() => {});
}

function dlName(d) {
  if (d.kind === "movie") return d.show + (d.year ? ` (${d.year})` : "");
  return `${d.show} S${pad2(d.season)}E${pad2(d.episode)}` + (d.title ? ` · ${d.title}` : "");
}
const clean = (s) => String(s || "").replace(/[\/\\:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 120);
function dlRel(d, url) {
  let ext = "mkv";
  try {
    const last = decodeURIComponent(String(url).split("?")[0].split("/").pop() || "");
    const m = last.match(/\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv|mpg|mpeg)$/i);
    if (m) ext = m[1].toLowerCase();
  } catch (e) {}
  const show = clean(d.show) || d.imdb;
  if (d.kind === "movie") {
    const t = show + (d.year ? ` (${d.year})` : "");
    return `Movies/${t}.${ext}`;
  }
  const ep = `S${pad2(d.season)}E${pad2(d.episode)}`;
  return `TV/${show}/Season ${pad2(d.season)}/${show} - ${ep}${d.title ? " - " + clean(d.title) : ""}.${ext}`;
}

function dlPump() {
  let running = dl.filter((d) => d.status === "downloading").length;
  for (const d of dl) {
    if (running >= dlMax()) break;
    if (d.status === "queued") { running++; dlStart(d); }
  }
}

async function dlStart(d) {
  const alt = d.alts[d.alt];
  if (!alt) { dlFailed(d, "No working TorBox stream left to try"); return; }
  d.status = "downloading"; d.error = ""; d.speed = 0;
  try {
    let url = alt.u;
    if (!url && alt.candidate) {
      const apiKey = torboxKey();
      const resolved = await torboxClient.resolveReleaseToStream(apiKey, alt.candidate, {
        type: d.kind === "movie" ? "movie" : "series",
        season: d.season,
        episode: d.episode,
      });
      if (!resolved.ok) throw new Error(resolved.message || "TorBox download not ready");
      url = resolved.url;
      alt.u = url;
    }
    torbox.assertTorBoxHttpsUrl(url);

    const r = d.path
      ? await sh('dest=$3; nohup /bin/bash "$A/cp-dl.sh" "$1" "$2" "$dest" "$S" >/dev/null 2>&1 & printf "%s\\n%s" "$!" "$dest"', [d.id, url, d.path])
      : await sh('dest="$(xp "$3")/$4"; nohup /bin/bash "$A/cp-dl.sh" "$1" "$2" "$dest" "$S" >/dev/null 2>&1 & printf "%s\\n%s" "$!" "$dest"', [d.id, url, dlDir(), dlRel(d, url)]);
    const [pid, dest] = String(r.stdout || "").split("\n");
    if (r.status !== 0 || !pid || !dest) throw new Error((r.stderr || "").trim() || "couldn't start");
    if (d.status !== "downloading") { sh('kill -TERM "$1" 2>/dev/null', [pid]); return; }
    d.pid = pid; d.path = dest; d.lastGot = d.got || 0; d.lastAt = Date.now();
  } catch (e) {
    dlFailed(d, "Couldn't start: " + e.message);
  }
  dlSave(); dlBroadcast(); dlPoll();
}

function dlFailed(d, msg) {
  d.status = "failed"; d.error = msg; d.speed = 0; d.pid = null;
  if (d.path) sh('rm -f "$1.part"', [d.path]);
  d.path = null; d.got = 0; d.total = 0;
  dlNotify("Download failed: " + dlName(d));
}

function dlPoll() {
  if (dlPollTimer || dlPolling) return;
  dlPollTimer = later(dlTick, 1000);
}
async function dlTick() {
  dlPollTimer = null;
  const act = dl.filter((d) => d.status === "downloading" && d.pid && d.path);
  if (!act.length) return;
  dlPolling = true;
  let out = "";
  try {
    const args = [];
    act.forEach((d) => args.push(d.id, d.pid, d.path));
    out = (await sh('/bin/bash "$A/cp-dlstat.sh" "$S" "$@"', args)).stdout || "";
  } catch (e) { log.log("Tokki Play download status failed: " + e.message); }
  dlPolling = false;
  const now = Date.now();
  let changed = false;
  for (const line of out.trim().split("\n")) {
    const [id, bytes, alive, rc, total, err] = line.split("|");
    const d = dlFind(id);
    if (!d || d.status !== "downloading") continue;
    const b = +bytes || 0;
    if (+total) d.total = +total;
    if (alive === "1") {
      const dt = (now - (d.lastAt || now)) / 1000;
      if (dt >= 0.5 && b >= (d.lastGot || 0)) {
        const sp = (b - (d.lastGot || 0)) / dt;
        d.speed = d.speed ? d.speed * 0.6 + sp * 0.4 : sp;
      }
      d.got = b; d.lastGot = b; d.lastAt = now;
      continue;
    }
    changed = true;
    d.pid = null; d.speed = 0;
    if (rc === "0") {
      d.status = "done"; d.got = d.total = d.total || b; d.finished = now; d.restarts = 0;
      sh('rm -f "$S/$1".*', [d.id]);
      log.log("Tokki Play downloaded " + d.path);
      dlNotify("Downloaded " + dlName(d));
    } else if (rc) {
      log.log(`Tokki Play download ${dlName(d)} failed on stream ${d.alt + 1}: rc ${rc} ${err || ""}`);
      if (d.alt + 1 < d.alts.length) {
        sh('rm -f "$1.part" "$S/$2".*', [d.path, d.id]);
        d.alt++; d.path = null; d.got = 0; d.total = 0; d.status = "queued";
      } else {
        dlFailed(d, (err || "").replace(/^curl: \(\d+\)\s*/, "").trim() || "Download failed (code " + rc + ")");
      }
    } else if ((d.restarts = (d.restarts || 0) + 1) <= 3) {
      d.status = "queued";
    } else {
      dlFailed(d, "Download kept stopping unexpectedly");
    }
  }
  if (changed) { dlSave(); dlPump(); }
  dlBroadcast();
  dlPoll();
}

async function dlCheckFiles() {
  const done = dl.filter((d) => (d.status === "done" || d.status === "missing") && d.path);
  if (!done.length) return;
  try {
    const r = await sh('for f; do [ -e "$f" ] && echo 1 || echo 0; done', done.map((d) => d.path));
    const ok = String(r.stdout || "").trim().split("\n");
    let changed = false;
    done.forEach((d, i) => {
      const s = ok[i] === "1" ? "done" : "missing";
      if (d.status !== s) { d.status = s; changed = true; }
    });
    if (changed) dlSave();
  } catch (e) {}
}

// Resolve items without pre-resolved TorBox HTTPS links if caller passes raw entry metadata
async function dlAdd(items) {
  let added = 0, dup = 0;
  const apiKey = torboxKey();
  const q = pref("downloadQuality", "") || pref("preferredQuality", "1080p");
  for (const it of items || []) {
    if (!it || !it.sid) continue;
    const ex = dl.find((x) => x.sid === it.sid);
    if (ex && ex.status !== "failed" && ex.status !== "missing") { dup++; continue; }

    let alts = Array.isArray(it.alts) ? it.alts.filter((a) => a && (a.u || a.candidate)) : [];
    if (!alts.length && apiKey) {
      try {
        const sr = await indexers.searchAllIndexers({ httpGet, torboxClient }, Object.assign(readIndexerConfig(), { preferredQuality: q }), {
          mediaId: it.imdb,
          type: it.kind === "movie" ? "movie" : "series",
          title: it.show,
          year: it.year,
          season: it.season,
          episode: it.episode,
        });
        const list = (sr.streams || []).filter((c) => c.cachedOnTorBox).concat((sr.streams || []).filter((c) => !c.cachedOnTorBox));
        alts = list.slice(0, 6).map((c) => ({ u: null, l: formatStreamLabel(c), candidate: c }));
      } catch (e) {}
    }
    if (!alts.length) continue;

    if (ex) dl.splice(dl.indexOf(ex), 1);
    dl.push({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), sid: it.sid, imdb: it.imdb,
      kind: it.kind === "movie" ? "movie" : "episode", show: it.show || it.imdb, title: it.title || "",
      season: it.season || 0, episode: it.episode || 0, year: it.year || "", poster: it.poster || "",
      alts: alts.slice(0, 8), alt: 0, lang: it.lang || null, recent: it.recent || null,
      status: "queued", got: 0, total: 0, speed: 0, error: "", path: null, pid: null, restarts: 0, added: Date.now(),
    });
    added++;
  }
  if (added) { dlSave(); dlPump(); }
  dlBroadcast();
  return { added, dup };
}

async function dlPlay(d) {
  if (!d || d.status !== "done") return;
  let group = [d];
  if (d.kind === "episode") {
    const usable = (x) => x.status === "done" || ((x.status === "downloading" || x.status === "queued" || x.status === "paused") && x.alts.length);
    group = dl.filter((x) => x.kind === "episode" && x.imdb === d.imdb && usable(x) &&
                             (x.season > d.season || (x.season === d.season && x.episode >= d.episode)))
              .sort((a, b) => a.season - b.season || a.episode - b.episode);
  }
  const usableGroup = [];
  for (const g of group) {
    if (g.status === "done" && g.path) usableGroup.push({ g, alts: [{ u: g.path, l: "Downloaded" }] });
    else {
      const safeAlts = g.alts.slice(g.alt).concat(g.alts.slice(0, g.alt)).filter((a) => a && a.u && /^https:\/\//i.test(a.u));
      if (safeAlts.length) usableGroup.push({ g, alts: safeAlts });
    }
  }
  if (!usableGroup.length) return;
  const streams = usableGroup.map((x) => x.alts);
  const lines = ["#EXTM3U"];
  usableGroup.forEach((x, i) => {
    const g = x.g;
    lines.push("#EXTINF:-1," + (g.kind === "movie" ? dlName(g) : `S${g.season}E${pad2(g.episode)}` + (g.title ? " · " + g.title : "")));
    lines.push(streams[i][0].u);
  });
  const lang = Object.assign({ alang: "rus,ru,eng,en", slang: "rus,ru,eng,en" }, d.lang || {}, {
    type: d.kind === "movie" ? "movie" : "series", subIds: usableGroup.map((x) => x.g.sid), fromDownloads: true,
  });
  const name = (d.kind === "movie" ? dlName(d) : `${d.show} S${d.season} from E${pad2(d.episode)}`) + " (downloaded)";
  await openPlaylist(name, lines.join("\n") + "\n", lang, streams, null);
  addRecent(d.recent);
}

function openCoffee() { utils.exec("/usr/bin/open", ["https://github.com/Arnav12S/iina-contentplay"]).catch(() => {}); }

async function dlAction(a) {
  await dlLoaded;
  const act = a && a.action, d = dlFind(a && a.id);
  const stop = (x) => { const pid = x.pid; x.pid = null; x.speed = 0; if (pid) return sh('kill -TERM "$1" 2>/dev/null; true', [pid]); };
  try {
    if (act === "pause" && d && (d.status === "downloading" || d.status === "queued")) {
      d.status = "paused"; await stop(d);
    } else if (act === "resume" && d && d.status === "paused") {
      d.status = "queued"; d.restarts = 0;
    } else if (act === "retry" && d && (d.status === "failed" || d.status === "missing")) {
      Object.assign(d, { status: "queued", alt: 0, path: null, got: 0, total: 0, error: "", restarts: 0 });
    } else if (act === "cancel" && d) {
      await stop(d);
      if (d.path && d.status !== "done") sh('rm -f "$1.part"', [d.path]);
      sh('rm -f "$S/$1".*', [d.id]);
      dl.splice(dl.indexOf(d), 1);
    } else if (act === "remove" && d && d.status !== "downloading") {
      sh('rm -f "$S/$1".*', [d.id]);
      dl.splice(dl.indexOf(d), 1);
    } else if (act === "trash" && d && d.status === "done") {
      await sh('f=$1; t="$H/.Trash/$(basename "$f")"; [ -e "$t" ] && t="$H/.Trash/$(date +%H%M%S) $(basename "$f")"; mv "$f" "$t" && ' +
               'p=$(dirname "$f"); rmdir "$p" 2>/dev/null && rmdir "$(dirname "$p")" 2>/dev/null; true', [d.path]);
      dl.splice(dl.indexOf(d), 1);
    } else if (act === "reveal" && d && d.path) {
      await sh('[ -e "$1" ] && open -R "$1" || open -R "$1.part"', [d.path]);
    } else if (act === "play" && d) {
      await dlPlay(d);
    } else if (act === "folder") {
      await sh('d=$(xp "$1"); mkdir -p "$d" && open "$d"', [dlDir()]);
    } else if (act === "pauseAll") {
      for (const x of dl) if (x.status === "downloading" || x.status === "queued") { x.status = "paused"; await stop(x); }
    } else if (act === "resumeAll") {
      dl.forEach((x) => { if (x.status === "paused") { x.status = "queued"; x.restarts = 0; } });
    } else if (act === "clearDone") {
      dl = dl.filter((x) => x.status !== "done");
    } else if (act === "check") {
      await dlCheckFiles();
    }
  } catch (e) {
    log.error("Tokki Play download action " + act + " failed: " + e.message);
  }
  dlSave(); dlPump(); dlBroadcast();
}

// ---------------------------------------------------------------------------
// Sidebar & Player Relay (global <-> index.js)
// ---------------------------------------------------------------------------
const reply = (player, name, data) => {
  try {
    if (player != null) global.postMessage(player, name, data);
    else if (hasActivePlayer) global.postMessage(null, name, data);
  } catch (e) {}
};

global.onMessage("cp-getState", async (d, player) => {
  hasActivePlayer = true;
  await stateReady;
  if (player != null) reply(player, "cp-state", buildState());
});

global.onMessage("cp-open", async (payload, player) => {
  try {
    await handleOpen(payload);
    reply(player, "cp-status", { message: "Now playing in IINA" });
    broadcastState();
  } catch (e) {
    log.error("Tokki Play sidebar open failed: " + e.message);
    reply(player, "cp-status", { message: "Couldn’t open in IINA: " + e.message });
  }
});

global.onMessage("cp-searchStreams", async (d, player) => {
  const reqId = d && d.reqId;
  try {
    const result = await searchStreamsForMedia((d && d.media) || {});
    reply(player, "cp-searchStreamsResult", Object.assign({ reqId, ok: true }, result));
  } catch (e) {
    reply(player, "cp-searchStreamsResult", { reqId, ok: false, message: e.message, streams: [], errors: [e.message] });
  }
});

global.onMessage("cp-playAuto", async (d, player) => {
  const reqId = d && d.reqId;
  try {
    reply(player, "cp-status", { message: "Резолвинг через TorBox…" });
    const res = await handlePlayAuto(d || {});
    reply(player, "cp-playResult", Object.assign({ reqId }, res));
    reply(player, "cp-status", { message: res.ok ? "Now playing in IINA" : (res.message || "Ошибка TorBox") });
  } catch (e) {
    log.error("Tokki Play cp-playAuto failed: " + e.message);
    reply(player, "cp-playResult", { reqId, ok: false, status: e.code || "ERROR", message: e.message });
    reply(player, "cp-status", { message: e.message });
  }
});

global.onMessage("cp-resumeTitle", async (d, player) => {
  const reqId = d && d.reqId;
  try {
    reply(player, "cp-status", { message: "Восстанавливаем поток через TorBox…" });
    const res = await handleResumeTitle(d || {});
    reply(player, "cp-resumeResult", Object.assign({ reqId }, res));
    reply(player, "cp-status", { message: res.ok ? "Продолжение открыто в IINA" : (res.message || "Источник недоступен") });
  } catch (e) {
    log.error("Tokki Play cp-resumeTitle failed: " + e.message);
    reply(player, "cp-resumeResult", { reqId, ok: false, status: e.code || "ERROR", message: e.message });
    reply(player, "cp-status", { message: e.message });
  }
});

global.onMessage("cp-toggleFavorite", async (d) => {
  await stateReady;
  store.toggleFavorite(d && d.item);
  recEngine.invalidate();
  broadcastState();
});

global.onMessage("cp-toggleWatchLater", async (d) => {
  await stateReady;
  store.toggleWatchLater(d && d.item);
  recEngine.invalidate();
  broadcastState();
});

global.onMessage("cp-removeProgress", async (d) => {
  await stateReady;
  if (d && d.mediaId) store.removeProgress(d.mediaId);
  recEngine.invalidate();
  broadcastState();
});

global.onMessage("cp-getRecommendations", async (d, player) => {
  const reqId = d && d.reqId;
  try {
    const res = await handleGetRecommendations(d || {});
    reply(player, "cp-recommendationsResult", Object.assign({ reqId }, res));
  } catch (e) {
    reply(player, "cp-recommendationsResult", { reqId, ok: false, message: e.message, forYou: [], seedShelves: [], genreShelves: [] });
  }
});

global.onMessage("cp-dismissRec", async (d) => {
  await stateReady;
  store.dismissRecommendation(d && d.item);
  recEngine.invalidate();
  broadcastState();
});

global.onMessage("cp-progressUpdate", async (d) => {
  await stateReady;
  if (!d || !d.mediaId) return;
  store.saveProgress(d);
  broadcastState();
});

global.onMessage("cp-patchProgressMeta", async (d) => {
  await stateReady;
  if (!d || !d.mediaId) return;
  const updated = store.patchProgressMeta(d.mediaId, d);
  if (updated) broadcastState();
});

global.onMessage("cp-audioPrefUpdate", async (d) => {
  await stateReady;
  if (!d || !d.mediaId) return;
  store.updateAudioPreference(d.mediaId, d);
  broadcastState();
});

global.onMessage("cp-resolveCandidate", async (d, player) => {
  const reqId = d && d.reqId;
  try {
    const apiKey = torboxKey();
    const res = await torboxClient.resolveReleaseToStream(apiKey, d.candidate, d.media || {});
    reply(player, "cp-resolveCandidateResult", Object.assign({ reqId, pos: d.pos, altIndex: d.altIndex }, res));
  } catch (e) {
    reply(player, "cp-resolveCandidateResult", { reqId, pos: d.pos, altIndex: d.altIndex, ok: false, message: e.message });
  }
});

global.onMessage("cp-refreshSource", async (d, player) => {
  const reqId = d && d.reqId;
  try {
    const apiKey = torboxKey();
    const res = await torboxClient.refreshSavedSource(apiKey, d && d.source, d && d.media);
    reply(player, "cp-refreshSourceResult", Object.assign({ reqId, pos: d && d.pos }, res));
  } catch (e) {
    reply(player, "cp-refreshSourceResult", { reqId, pos: d && d.pos, ok: false, message: e.message });
  }
});

global.onMessage("cp-download", async (d, player) => {
  await dlLoaded;
  reply(player, "cp-dlAdded", Object.assign(await dlAdd(d && d.items), { src: d && d.src }));
});
global.onMessage("cp-dlAction", (a) => dlAction(a));
global.onMessage("cp-coffee", () => openCoffee());
global.onMessage("cp-dlGet", async (d, player) => { await dlLoaded; await dlCheckFiles(); reply(player, "cp-downloads", dlView()); });

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------
const kb = (key) => {
  const v = (preferences.get(key) || "").trim();
  return v ? { keyBinding: v } : {};
};
menu.addItem(menu.item("Discover & Search…", openPanel, kb("kbOpenPanel")));
menu.addItem(menu.item("Close Window", closePanel, kb("kbClosePanel")));
menu.addItem(menu.item("Downloads…", () => { showDownloadsOnReady = true; openPanel(); }));

log.log("Tokki Play global entry loaded (TorBox Zero-P2P mode).");
