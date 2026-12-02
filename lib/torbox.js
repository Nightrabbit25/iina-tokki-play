// Strict TorBox-only API client (`https://api.torbox.app/v1/api`).
// Zero Direct P2P: never opens magnet:, .torrent, file://, or tracker URLs in IINA.
// Pure CommonJS with injectable transport ({ httpGet, postMultipart, uploadTorrentUrl, sleep }).

"use strict";

var scorer = require("./russian-scorer.js");

var TORBOX_API_BASE = "https://api.torbox.app/v1/api";
var READY_STATES = {
  cached: true,
  completed: true,
  uploading: true,
  "uploading (no peers)": true,
  seeding: true,
};

function makeError(code, message, extra) {
  var err = new Error(message);
  err.code = code;
  if (extra && typeof extra === "object") {
    Object.keys(extra).forEach(function (k) { err[k] = extra[k]; });
  }
  return err;
}

function normalizeHash(hash) {
  var h = String(hash || "").trim().toLowerCase();
  return /^[a-f0-9]{40}$/.test(h) ? h : "";
}

function base32ToHex(b32) {
  var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  var clean = String(b32 || "").toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  if (!/^[A-Z2-7]{32}$/.test(clean)) return "";
  var bits = "";
  for (var i = 0; i < clean.length; i++) {
    var val = alphabet.indexOf(clean[i]);
    if (val < 0) return "";
    bits += val.toString(2).padStart(5, "0");
  }
  var hex = "";
  for (var j = 0; j + 4 <= bits.length; j += 4) {
    hex += parseInt(bits.slice(j, j + 4), 2).toString(16);
  }
  return hex.length === 40 ? hex.toLowerCase() : "";
}

function extractInfoHashFromMagnet(magnet) {
  var m = String(magnet || "").match(/urn:btih:([a-zA-Z0-9]{32,40})/i);
  if (!m) return "";
  var raw = m[1];
  if (/^[a-f0-9]{40}$/i.test(raw)) return raw.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(raw)) return base32ToHex(raw);
  return "";
}

function sanitizeUtf16(str) {
  var s = String(str == null ? "" : str);
  var out = "";
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      var next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      }
    } else if (c < 0xdc00 || c > 0xdfff) {
      out += s[i];
    }
  }
  return out;
}

function safeSlice(str, maxLen) {
  return Array.from(sanitizeUtf16(str)).slice(0, maxLen).join("");
}

function buildMagnetFromHash(infoHash, title) {
  var h = normalizeHash(infoHash);
  if (!h) return "";
  var cleanTitle = safeSlice(title, 120);
  var dn = cleanTitle ? "&dn=" + encodeURIComponent(cleanTitle) : "";
  return "magnet:?xt=urn:btih:" + h + dn;
}

// Strict security guard: only HTTPS URLs returned by TorBox CDN / requestdl are allowed.
function assertTorBoxHttpsUrl(url) {
  var u = String(url || "").trim();
  if (!u) throw makeError("INVALID_STREAM_URL", "TorBox не вернул ссылку для воспроизведения.");
  if (/^magnet:/i.test(u)) throw makeError("BLOCKED_P2P_URL", "Заблокирована прямая magnet-ссылка (разрешён только TorBox HTTPS).");
  if (/^file:|^udp:|^ws:/i.test(u)) throw makeError("BLOCKED_P2P_URL", "Заблокирована не-HTTPS ссылка: " + u);
  if (!/^https:\/\//i.test(u)) throw makeError("BLOCKED_P2P_URL", "Разрешены только HTTPS-ссылки TorBox.");
  var pathOnly = u.split("?")[0].toLowerCase();
  if (/\.torrent$/i.test(pathOnly)) throw makeError("BLOCKED_P2P_URL", "Заблокирована прямая ссылка на .torrent файл.");
  return u;
}

function defaultSleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function isTorrentReady(torrent) {
  if (!torrent || typeof torrent !== "object") return false;
  var files = Array.isArray(torrent.files) ? torrent.files : [];
  if (!files.length) return false;
  if (torrent.download_present === true || torrent.download_finished === true) return true;
  var st = String(torrent.download_state || "").toLowerCase();
  return !!READY_STATES[st];
}

function createTorBoxClient(transport) {
  if (!transport || typeof transport.httpGet !== "function" || typeof transport.postMultipart !== "function") {
    throw new Error("createTorBoxClient requires { httpGet, postMultipart }");
  }
  var sleep = typeof transport.sleep === "function" ? transport.sleep : defaultSleep;

  function requireKey(apiKey) {
    var k = String(apiKey || "").trim();
    if (!k) {
      throw makeError("NO_API_KEY", "Не указан TorBox API-ключ. Добавьте его в Settings ▸ Plugins ▸ Tokki Play.");
    }
    return k;
  }

  function parseEnvelope(res, context) {
    var status = Number(res && res.statusCode) || 200;
    var body = res && res.data;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch (e) { body = null; }
    }
    if (status === 401 || status === 403) {
      throw makeError("INVALID_API_KEY", "Неверный или просроченный TorBox API-ключ (HTTP " + status + ").");
    }
    if (status >= 400) {
      var detail = (body && (body.detail || body.error)) || (res && res.text) || ("HTTP " + status);
      var code = "TORBOX_HTTP_ERROR";
      if (/not_cached|DOWNLOAD_NOT_CACHED/i.test(String(detail))) code = "NOT_CACHED";
      throw makeError(code, "Ошибка TorBox (" + context + "): " + detail, { statusCode: status, body: body });
    }
    if (!body || typeof body !== "object") {
      throw makeError("TORBOX_BAD_RESPONSE", "Некорректный ответ TorBox (" + context + ").");
    }
    if (body.success === false) {
      var errText = String(body.detail || body.error || "Unknown TorBox error");
      var errCode = /auth|token|key|unauthorized/i.test(errText) ? "INVALID_API_KEY"
        : /not_cached|not cached/i.test(errText) ? "NOT_CACHED"
        : "TORBOX_API_ERROR";
      throw makeError(errCode, "TorBox (" + context + "): " + errText, { body: body });
    }
    return body;
  }

  async function apiGet(apiKey, path) {
    var key = requireKey(apiKey);
    var res = await transport.httpGet(TORBOX_API_BASE + path, {
      headers: {
        Authorization: "Bearer " + key,
        Accept: "application/json",
      },
    });
    return parseEnvelope(res, path);
  }

  async function checkCached(apiKey, hashes) {
    var key = requireKey(apiKey);
    var clean = [];
    var seen = {};
    (hashes || []).forEach(function (h) {
      var n = normalizeHash(h);
      if (n && !seen[n]) { seen[n] = true; clean.push(n); }
    });
    var result = {};
    if (!clean.length) return result;

    // Split into 40-hash chunks and query up to 3 chunks in parallel; isolate per-chunk errors
    var chunks = [];
    for (var i = 0; i < clean.length; i += 40) {
      chunks.push(clean.slice(i, i + 40));
    }

    var idx = 0;
    async function runWorker() {
      while (idx < chunks.length) {
        var chunk = chunks[idx++];
        var qs = "hash=" + encodeURIComponent(chunk.join(",")) + "&format=object&list_files=true";
        try {
          var env = await apiGet(key, "/torrents/checkcached?" + qs);
          var data = env.data;
          if (data && typeof data === "object" && !Array.isArray(data)) {
            Object.keys(data).forEach(function (k) {
              var v = data[k];
              if (v) result[k.toLowerCase()] = v;
            });
          } else if (Array.isArray(data)) {
            data.forEach(function (v) {
              if (v && v.hash) result[String(v.hash).toLowerCase()] = v;
            });
          }
        } catch (e) {
          if (e && (e.code === "INVALID_API_KEY" || e.code === "NO_API_KEY")) throw e;
        }
      }
    }

    var workers = [];
    var count = Math.min(3, chunks.length);
    for (var w = 0; w < count; w++) workers.push(runWorker());
    await Promise.all(workers);
    return result;
  }

  async function getMyList(apiKey, opts) {
    opts = opts || {};
    var params = [];
    if (opts.id != null && opts.id !== "") params.push("id=" + encodeURIComponent(String(opts.id)));
    if (opts.bypassCache) params.push("bypass_cache=true");
    if (opts.limit) params.push("limit=" + encodeURIComponent(String(opts.limit)));
    var qs = params.length ? "?" + params.join("&") : "";
    var env = await apiGet(apiKey, "/torrents/mylist" + qs);
    return env.data;
  }

  async function findInMyListByHash(apiKey, infoHash) {
    var h = normalizeHash(infoHash);
    if (!h) return null;
    var list = await getMyList(apiKey, { bypassCache: true });
    if (!Array.isArray(list)) return list && normalizeHash(list.hash) === h ? list : null;
    return list.find(function (t) { return t && normalizeHash(t.hash) === h; }) || null;
  }

  async function createTorrent(apiKey, opts) {
    var key = requireKey(apiKey);
    opts = opts || {};
    var magnet = String(opts.magnet || "").trim();
    var infoHash = normalizeHash(opts.infoHash) || extractInfoHashFromMagnet(magnet);
    if (!magnet && infoHash) {
      magnet = buildMagnetFromHash(infoHash, opts.name);
    }

    var fields = {
      seed: String(opts.seed || "1"),
      allow_zip: "false",
    };
    if (opts.name) fields.name = safeSlice(opts.name, 120);
    if (opts.addOnlyIfCached) fields.add_only_if_cached = "true";

    if (magnet) {
      fields.magnet = magnet;
      var res = await transport.postMultipart(TORBOX_API_BASE + "/torrents/createtorrent", {
        headers: { Authorization: "Bearer " + key },
        fields: fields,
      });
      return parseEnvelope(res, "/torrents/createtorrent").data;
    }

    if (opts.torrentUrl) {
      if (typeof transport.uploadTorrentUrl !== "function") {
        throw makeError("UNSUPPORTED_TORRENT_UPLOAD", "Передача .torrent-метафайла в TorBox не настроена.");
      }
      var resFile = await transport.uploadTorrentUrl(TORBOX_API_BASE + "/torrents/createtorrent", {
        headers: { Authorization: "Bearer " + key },
        fields: fields,
        torrentUrl: opts.torrentUrl,
        torrentHeaders: opts.torrentHeaders || {},
      });
      return parseEnvelope(resFile, "/torrents/createtorrent(file)").data;
    }

    throw makeError("MISSING_TORRENT_SOURCE", "У раздачи отсутствует magnet/infoHash или ссылка на метафайл.");
  }

  async function requestDownloadLink(apiKey, torrentId, fileId) {
    var key = requireKey(apiKey);
    if (torrentId == null || fileId == null) {
      throw makeError("MISSING_IDS", "Отсутствует torrentId или fileId для запроса ссылки TorBox.");
    }
    var qs = "token=" + encodeURIComponent(key) +
      "&torrent_id=" + encodeURIComponent(String(torrentId)) +
      "&file_id=" + encodeURIComponent(String(fileId)) +
      "&zip_link=false&redirect=false";
    var env = await apiGet(key, "/torrents/requestdl?" + qs);
    var url = env && env.data;
    return assertTorBoxHttpsUrl(url);
  }

  async function fetchTorrentByIdWithRetry(apiKey, torrentId, infoHash) {
    for (var attempt = 0; attempt < 3; attempt++) {
      var item = torrentId != null
        ? await getMyList(apiKey, { id: torrentId, bypassCache: true }).catch(function () { return null; })
        : null;
      if (!item && infoHash) {
        item = await findInMyListByHash(apiKey, infoHash).catch(function () { return null; });
      }
      if (item && Array.isArray(item.files) && item.files.length) return item;
      if (item && !isTorrentReady(item)) return item;
      if (attempt < 2) await sleep(700);
    }
    return null;
  }

  async function resolveReleaseToStream(apiKey, candidate, media) {
    var key = requireKey(apiKey);
    candidate = candidate || {};
    media = media || {};

    var infoHash = normalizeHash(candidate.infoHash) || extractInfoHashFromMagnet(candidate.magnet);
    var existing = infoHash ? await findInMyListByHash(key, infoHash).catch(function () { return null; }) : null;
    var torrentId = existing ? existing.id : null;
    var torrent = existing;

    if (!torrent) {
      var created = await createTorrent(key, {
        magnet: candidate.magnet,
        infoHash: infoHash,
        torrentUrl: candidate.torrentUrl,
        torrentHeaders: candidate.torrentHeaders,
        name: candidate.title,
      });
      torrentId = created && (created.torrent_id != null ? created.torrent_id : created.id);
      if (!infoHash && created && created.hash) infoHash = normalizeHash(created.hash);
      torrent = await fetchTorrentByIdWithRetry(key, torrentId, infoHash);
    }

    if (!torrent) {
      return {
        ok: false,
        status: "DOWNLOADING_IN_CLOUD",
        torrentId: torrentId || null,
        infoHash: infoHash,
        progress: 0,
        message: "Раздача добавлена в TorBox и подготавливается в облаке. Попробуйте через несколько секунд.",
      };
    }

    if (!isTorrentReady(torrent)) {
      var pct = Math.round((Number(torrent.progress) || 0) * 100);
      return {
        ok: false,
        status: "DOWNLOADING_IN_CLOUD",
        torrentId: torrent.id,
        infoHash: normalizeHash(torrent.hash) || infoHash,
        progress: Number(torrent.progress) || 0,
        downloadState: String(torrent.download_state || "downloading"),
        message: "Раздача добавлена в TorBox и загружается в облако (" + (torrent.download_state || "downloading") +
          (pct > 0 ? ", " + pct + "%" : "") + "). Прямой P2P отключён — повторите запуск после завершения облачной загрузки.",
      };
    }

    var pickedFile = scorer.selectVideoFile(torrent.files, {
      type: media.type,
      season: media.season,
      episode: media.episode,
      preferredFileIdx: candidate.fileIdx,
      preferredFileName: media.preferredFileName,
    });

    if (!pickedFile) {
      return {
        ok: false,
        status: "FILE_NOT_FOUND",
        torrentId: torrent.id,
        infoHash: normalizeHash(torrent.hash) || infoHash,
        message: media.season != null && media.episode != null
          ? "В раздаче TorBox не найден файл для S" + media.season + "E" + String(media.episode).padStart(2, "0") + "."
          : "В раздаче TorBox не найдено подходящих видеофайлов.",
      };
    }

    var httpsUrl = await requestDownloadLink(key, torrent.id, pickedFile.id);
    return {
      ok: true,
      url: httpsUrl,
      source: {
        provider: "torbox",
        sourceIndexer: String(candidate.sourceIndexer || "torrentio"),
        streamTitle: String(candidate.title || torrent.name || ""),
        infoHash: normalizeHash(torrent.hash) || infoHash,
        torrentId: Number(torrent.id),
        fileId: Number(pickedFile.id),
        fileName: String(pickedFile.short_name || pickedFile.name || ""),
      },
    };
  }

  async function refreshSavedSource(apiKey, savedSource, media) {
    var key = requireKey(apiKey);
    if (!savedSource || (!savedSource.torrentId && !savedSource.infoHash)) {
      return {
        ok: false,
        status: "SOURCE_UNAVAILABLE",
        message: "Нет данных о сохранённом источнике TorBox. Выберите поток вручную.",
      };
    }

    media = media || {};
    var infoHash = normalizeHash(savedSource.infoHash);
    var torrent = null;

    if (savedSource.torrentId != null) {
      torrent = await getMyList(key, { id: savedSource.torrentId, bypassCache: true }).catch(function () { return null; });
    }
    if (!torrent && infoHash) {
      torrent = await findInMyListByHash(key, infoHash).catch(function () { return null; });
    }

    // If removed from user's mylist, check whether it's still cached in TorBox cloud and re-add silently
    if (!torrent && infoHash) {
      var cachedMap = await checkCached(key, [infoHash]).catch(function () { return {}; });
      if (cachedMap && cachedMap[infoHash]) {
        try {
          var created = await createTorrent(key, {
            infoHash: infoHash,
            name: savedSource.streamTitle,
            addOnlyIfCached: true,
          });
          var newId = created && (created.torrent_id != null ? created.torrent_id : created.id);
          torrent = await fetchTorrentByIdWithRetry(key, newId, infoHash);
        } catch (e) {
          torrent = null;
        }
      }
    }

    if (!torrent) {
      return {
        ok: false,
        status: "SOURCE_UNAVAILABLE",
        message: "Сохранённая раздача больше не доступна в TorBox. Выберите другой поток (позиция просмотра сохранена).",
      };
    }

    if (!isTorrentReady(torrent)) {
      var pct = Math.round((Number(torrent.progress) || 0) * 100);
      return {
        ok: false,
        status: "DOWNLOADING_IN_CLOUD",
        torrentId: torrent.id,
        infoHash: normalizeHash(torrent.hash) || infoHash,
        message: "Сохранённая раздача ещё загружается в облако TorBox (" + pct + "%).",
      };
    }

    var file = null;
    if (savedSource.torrentId != null && Number(torrent.id) === Number(savedSource.torrentId) && savedSource.fileId != null) {
      file = (torrent.files || []).find(function (f) { return Number(f.id) === Number(savedSource.fileId); }) || null;
    }
    if (!file) {
      file = scorer.selectVideoFile(torrent.files, {
        type: media.type,
        season: media.season,
        episode: media.episode,
        fileId: savedSource.fileId,
        preferredFileName: savedSource.fileName,
      });
    }

    if (!file) {
      return {
        ok: false,
        status: "SOURCE_UNAVAILABLE",
        message: "Не найден нужный файл серии в сохранённой раздаче TorBox.",
      };
    }

    var freshUrl = await requestDownloadLink(key, torrent.id, file.id);
    return {
      ok: true,
      url: freshUrl,
      source: {
        provider: "torbox",
        sourceIndexer: String(savedSource.sourceIndexer || "torrentio"),
        streamTitle: String(savedSource.streamTitle || torrent.name || ""),
        infoHash: normalizeHash(torrent.hash) || infoHash,
        torrentId: Number(torrent.id),
        fileId: Number(file.id),
        fileName: String(file.short_name || file.name || ""),
      },
    };
  }

  return {
    checkCached: checkCached,
    getMyList: getMyList,
    findInMyListByHash: findInMyListByHash,
    createTorrent: createTorrent,
    requestDownloadLink: requestDownloadLink,
    resolveReleaseToStream: resolveReleaseToStream,
    refreshSavedSource: refreshSavedSource,
    isTorrentReady: isTorrentReady,
  };
}

module.exports = {
  TORBOX_API_BASE: TORBOX_API_BASE,
  createTorBoxClient: createTorBoxClient,
  assertTorBoxHttpsUrl: assertTorBoxHttpsUrl,
  normalizeHash: normalizeHash,
  base32ToHex: base32ToHex,
  extractInfoHashFromMagnet: extractInfoHashFromMagnet,
  buildMagnetFromHash: buildMagnetFromHash,
  sanitizeUtf16: sanitizeUtf16,
  safeSlice: safeSlice,
  isTorrentReady: isTorrentReady,
};
