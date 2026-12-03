// Persistent JSON state store for Tokki Play (Night Rabbit Lab).
// Pure CommonJS with injectable I/O so it runs in both IINA (global.js) and Node tests.

"use strict";

var SCHEMA_VERSION = 1;

function clone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function defaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    favorites: {},
    watchLater: {},
    progress: {},
    dismissed: {},
  };
}

function normalizeMediaItem(item) {
  if (!item || !item.mediaId && !item.id) return null;
  var mediaId = String(item.mediaId || item.id).trim();
  if (!mediaId) return null;
  var type = item.type === "movie" ? "movie" : item.type === "anime" ? "anime" : "series";
  var genres = Array.isArray(item.genres) ? item.genres.filter(Boolean).slice(0, 5) : [];
  return {
    mediaId: mediaId,
    tmdbId: item.tmdbId || null,
    type: type,
    title: String(item.title || item.name || mediaId),
    poster: String(item.poster || ""),
    year: String(item.year || item.releaseInfo || "").slice(0, 16),
    genres: genres,
    addedAt: Number(item.addedAt) || Date.now(),
  };
}

function normalizeSource(src) {
  if (!src || typeof src !== "object") return null;
  if (!src.infoHash && !src.torrentId && !src.streamTitle) return null;
  return {
    provider: "torbox",
    sourceIndexer: String(src.sourceIndexer || "torrentio"),
    streamTitle: String(src.streamTitle || ""),
    infoHash: src.infoHash ? String(src.infoHash).toLowerCase() : "",
    torrentId: src.torrentId != null && src.torrentId !== "" ? Number(src.torrentId) : null,
    fileId: src.fileId != null && src.fileId !== "" ? Number(src.fileId) : null,
    fileName: String(src.fileName || ""),
  };
}

function epKey(season, episode) {
  return "S" + Number(season) + "E" + Number(episode);
}

function isCompletedPosition(positionSec, durationSec) {
  var t = Number(positionSec) || 0;
  var d = Number(durationSec) || 0;
  if (!(d > 0)) return false;
  return t >= d * 0.94 || d - t <= 45;
}

function createStore(io) {
  if (!io || typeof io.readText !== "function" || typeof io.writeText !== "function") {
    throw new Error("createStore requires { readText, writeText }");
  }

  var state = null;

  function ensureLoaded() {
    if (state) return state;
    var raw = "";
    try {
      raw = io.readText() || "";
    } catch (e) {
      raw = "";
    }
    var parsed = null;
    if (raw && String(raw).trim()) {
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        parsed = null;
      }
    }
    if (!parsed || typeof parsed !== "object") {
      state = defaultState();
    } else {
      state = {
        schemaVersion: Number(parsed.schemaVersion) || SCHEMA_VERSION,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        favorites: parsed.favorites && typeof parsed.favorites === "object" ? parsed.favorites : {},
        watchLater: parsed.watchLater && typeof parsed.watchLater === "object" ? parsed.watchLater : {},
        progress: parsed.progress && typeof parsed.progress === "object" ? parsed.progress : {},
        dismissed: parsed.dismissed && typeof parsed.dismissed === "object" ? parsed.dismissed : {},
      };
    }
    return state;
  }

  function save() {
    ensureLoaded();
    state.schemaVersion = SCHEMA_VERSION;
    state.updatedAt = new Date().toISOString();
    io.writeText(JSON.stringify(state, null, 2));
    return state;
  }

  function toggleInMap(mapName, item) {
    ensureLoaded();
    var norm = normalizeMediaItem(item);
    if (!norm) return { active: false, list: listMap(mapName) };
    var map = state[mapName];
    var active;
    if (map[norm.mediaId]) {
      delete map[norm.mediaId];
      active = false;
    } else {
      map[norm.mediaId] = norm;
      active = true;
    }
    save();
    return { active: active, item: active ? clone(norm) : null, list: listMap(mapName) };
  }

  function listMap(mapName) {
    ensureLoaded();
    var map = state[mapName] || {};
    return Object.keys(map)
      .map(function (k) { return clone(map[k]); })
      .filter(Boolean)
      .sort(function (a, b) { return (b.addedAt || 0) - (a.addedAt || 0); });
  }

  function saveProgress(entry) {
    ensureLoaded();
    if (!entry || (!entry.mediaId && !entry.id)) return null;
    var mediaId = String(entry.mediaId || entry.id).trim();
    if (!mediaId) return null;

    var prev = state.progress[mediaId] || null;
    var listRef = state.favorites[mediaId] || state.watchLater[mediaId] || null;
    var type = entry.type || (prev && prev.type) || (entry.season != null ? "series" : "movie");
    var isEpisodic = type !== "movie" && entry.season != null && entry.episode != null;
    var season = isEpisodic ? Number(entry.season) : null;
    var episode = isEpisodic ? Number(entry.episode) : null;
    var pos = Math.max(0, Math.floor(Number(entry.positionSec) || 0));
    var dur = Math.max(0, Math.floor(Number(entry.durationSec) || 0));
    var completed = typeof entry.completed === "boolean" ? entry.completed : isCompletedPosition(pos, dur);
    var now = Number(entry.updatedAt) || Date.now();

    var nextSource = normalizeSource(entry.source) || (prev && prev.source ? clone(prev.source) : null);
    var prefLang = entry.preferredAudioLang !== undefined
      ? String(entry.preferredAudioLang || "")
      : (prev && prev.preferredAudioLang) || "rus";
    var prefTitle = entry.preferredAudioTitle !== undefined
      ? String(entry.preferredAudioTitle || "")
      : (prev && prev.preferredAudioTitle) || "";

    var episodes = prev && prev.episodes && typeof prev.episodes === "object" ? clone(prev.episodes) : {};
    if (isEpisodic) {
      var k = epKey(season, episode);
      var prevEp = episodes[k] || null;
      var epSource = normalizeSource(entry.source) || (prevEp && prevEp.source ? clone(prevEp.source) : nextSource);
      episodes[k] = {
        season: season,
        episode: episode,
        episodeTitle: entry.episodeTitle !== undefined ? String(entry.episodeTitle || "") : (prevEp && prevEp.episodeTitle) || "",
        positionSec: pos,
        durationSec: dur || (prevEp && prevEp.durationSec) || 0,
        completed: completed,
        source: epSource,
        updatedAt: now,
      };
    }

    var genres = Array.isArray(entry.genres) && entry.genres.length
      ? entry.genres.filter(Boolean).slice(0, 5)
      : (prev && Array.isArray(prev.genres) && prev.genres.length
        ? prev.genres.slice(0, 5)
        : (listRef && Array.isArray(listRef.genres) ? listRef.genres.slice(0, 5) : []));

    var record = {
      mediaId: mediaId,
      tmdbId: entry.tmdbId != null ? entry.tmdbId : ((prev && prev.tmdbId != null) ? prev.tmdbId : (listRef ? listRef.tmdbId : null)),
      type: type,
      title: String((entry.title && String(entry.title).trim()) || (prev && prev.title) || (listRef && listRef.title) || mediaId),
      poster: String((entry.poster && String(entry.poster).trim()) || (prev && prev.poster) || (listRef && listRef.poster) || ""),
      year: String((entry.year && String(entry.year).trim()) || (prev && prev.year) || (listRef && listRef.year) || ""),
      genres: genres,
      season: season,
      episode: episode,
      episodeTitle: isEpisodic
        ? String((entry.episodeTitle && String(entry.episodeTitle).trim()) || (prev && prev.episodeTitle) || "")
        : "",
      positionSec: pos,
      durationSec: dur || (prev && prev.durationSec) || 0,
      completed: completed,
      source: nextSource,
      preferredAudioLang: prefLang,
      preferredAudioTitle: prefTitle,
      updatedAt: now,
      episodes: episodes,
    };

    state.progress[mediaId] = record;
    save();
    return clone(record);
  }

  function updateAudioPreference(mediaId, audio) {
    ensureLoaded();
    var id = String(mediaId || "").trim();
    if (!id || !audio) return null;
    var prev = state.progress[id];
    var listRef = state.favorites[id] || state.watchLater[id] || null;
    var lang = String(audio.lang || "rus");
    var title = String(audio.title || "");
    if (!prev) {
      state.progress[id] = {
        mediaId: id,
        tmdbId: audio.tmdbId != null ? audio.tmdbId : (listRef ? listRef.tmdbId : null),
        type: audio.type || "movie",
        title: String((audio.mediaTitle && String(audio.mediaTitle).trim()) || (listRef && listRef.title) || id),
        poster: String((audio.poster && String(audio.poster).trim()) || (listRef && listRef.poster) || ""),
        year: String((audio.year && String(audio.year).trim()) || (listRef && listRef.year) || ""),
        genres: Array.isArray(audio.genres) && audio.genres.length
          ? audio.genres.filter(Boolean).slice(0, 5)
          : (listRef && Array.isArray(listRef.genres) ? listRef.genres.slice(0, 5) : []),
        season: audio.season != null ? Number(audio.season) : null,
        episode: audio.episode != null ? Number(audio.episode) : null,
        episodeTitle: String(audio.episodeTitle || ""),
        positionSec: 0,
        durationSec: 0,
        completed: false,
        source: normalizeSource(audio.source),
        preferredAudioLang: lang,
        preferredAudioTitle: title,
        updatedAt: Date.now(),
        episodes: {},
      };
    } else {
      prev.preferredAudioLang = lang;
      prev.preferredAudioTitle = title;
      if (!prev.poster) {
        var nextPoster = String((audio.poster && String(audio.poster).trim()) || (listRef && listRef.poster) || "");
        if (nextPoster) prev.poster = nextPoster;
      }
      if (!prev.year) {
        var nextYear = String((audio.year && String(audio.year).trim()) || (listRef && listRef.year) || "");
        if (nextYear) prev.year = nextYear;
      }
      prev.updatedAt = Date.now();
    }
    save();
    return clone(state.progress[id]);
  }

  /**
   * Backfills missing metadata (poster, year, tmdbId, genres, or title) on an existing
   * progress record without altering playback position, source, or updatedAt ordering.
   */
  function patchProgressMeta(mediaId, patch) {
    ensureLoaded();
    var id = String(mediaId || "").trim();
    var rec = state.progress[id];
    if (!rec || !patch) return null;
    var force = patch.force === true;
    var changed = false;

    if (patch.poster && String(patch.poster).trim() && (force || !rec.poster)) {
      var pUrl = String(patch.poster).trim();
      if (rec.poster !== pUrl) { rec.poster = pUrl; changed = true; }
    }
    if (patch.year && String(patch.year).trim() && (force || !rec.year)) {
      var pYear = String(patch.year).trim();
      if (rec.year !== pYear) { rec.year = pYear; changed = true; }
    }
    if (patch.tmdbId != null && (force || rec.tmdbId == null)) {
      if (rec.tmdbId !== patch.tmdbId) { rec.tmdbId = patch.tmdbId; changed = true; }
    }
    if (Array.isArray(patch.genres) && patch.genres.length && (force || !Array.isArray(rec.genres) || !rec.genres.length)) {
      var pGenres = patch.genres.filter(Boolean).slice(0, 5);
      if (JSON.stringify(rec.genres || []) !== JSON.stringify(pGenres)) { rec.genres = pGenres; changed = true; }
    }
    if (patch.title && String(patch.title).trim() && (force || !rec.title || rec.title === id)) {
      var pTitle = String(patch.title).trim();
      if (rec.title !== pTitle) { rec.title = pTitle; changed = true; }
    }

    if (!changed) return null;
    save();
    return clone(rec);
  }

  function getProgress(mediaId) {
    ensureLoaded();
    var r = state.progress[String(mediaId || "").trim()];
    return r ? clone(r) : null;
  }

  function getEpisodeProgress(mediaId, season, episode) {
    var rec = getProgress(mediaId);
    if (!rec || !rec.episodes) return null;
    var ep = rec.episodes[epKey(season, episode)];
    return ep ? clone(ep) : null;
  }

  function listContinueWatching() {
    ensureLoaded();
    return Object.keys(state.progress)
      .map(function (k) { return state.progress[k]; })
      .filter(function (p) { return p && !p.completed && (p.positionSec > 0 || (p.season != null && p.episode != null)); })
      .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
      .map(clone);
  }

  function removeProgress(mediaId) {
    ensureLoaded();
    var id = String(mediaId || "").trim();
    if (!id || !state.progress[id]) return false;
    delete state.progress[id];
    save();
    return true;
  }

  function listAllProgress() {
    ensureLoaded();
    return Object.keys(state.progress)
      .map(function (k) { return state.progress[k]; })
      .filter(Boolean)
      .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
      .map(clone);
  }

  function dismissKeyFor(item) {
    if (!item) return "";
    if (typeof item === "string") return item.trim();
    var mediaId = String(item.mediaId || item.id || "").trim();
    if (mediaId) return mediaId;
    var tm = item._tmdb || (item.tmdbId ? { media: item.type === "movie" ? "movie" : "tv", id: item.tmdbId } : null);
    if (tm && tm.id) return "tmdb:" + (tm.media === "movie" ? "movie" : "tv") + ":" + tm.id;
    return "";
  }

  function dismissRecommendation(item) {
    ensureLoaded();
    var key = dismissKeyFor(item);
    if (!key) return listDismissed();
    var obj = typeof item === "object" && item ? item : {};
    var tm = obj._tmdb || null;
    state.dismissed[key] = {
      mediaId: key,
      tmdbId: obj.tmdbId || (tm && tm.id) || null,
      type: obj.type === "movie" ? "movie" : "series",
      title: String(obj.title || obj.name || key),
      dismissedAt: Date.now(),
    };
    save();
    return listDismissed();
  }

  function undismissRecommendation(mediaId) {
    ensureLoaded();
    var key = String(mediaId || "").trim();
    if (!key || !state.dismissed[key]) return false;
    delete state.dismissed[key];
    save();
    return true;
  }

  function listDismissed() {
    ensureLoaded();
    var map = state.dismissed || {};
    return Object.keys(map)
      .map(function (k) { return clone(map[k]); })
      .filter(Boolean)
      .sort(function (a, b) { return (b.dismissedAt || 0) - (a.dismissedAt || 0); });
  }

  function migrateLegacyPreferences(opts) {
    ensureLoaded();
    opts = opts || {};
    var changed = false;
    var legacyProgress = null;
    var legacyRecent = null;
    try { legacyProgress = opts.progressJson ? JSON.parse(opts.progressJson) : null; } catch (e) {}
    try { legacyRecent = opts.recentJson ? JSON.parse(opts.recentJson) : null; } catch (e) {}

    var recentById = {};
    if (Array.isArray(legacyRecent)) {
      legacyRecent.forEach(function (r) { if (r && r.id) recentById[r.id] = r; });
    }

    if (legacyProgress && typeof legacyProgress === "object") {
      Object.keys(legacyProgress).forEach(function (sid) {
        var lp = legacyProgress[sid];
        if (!lp || !(lp.t > 0)) return;
        var parts = String(sid).split(":");
        var mediaId = parts[0];
        if (!mediaId || state.progress[mediaId]) return;
        var meta = recentById[mediaId] || {};
        var isSeries = parts.length >= 3;
        saveProgress({
          mediaId: mediaId,
          type: meta.type === "movie" ? "movie" : isSeries ? "series" : "movie",
          title: meta.name || mediaId,
          poster: meta.poster || "",
          year: meta.releaseInfo || "",
          season: isSeries ? Number(parts[1]) : null,
          episode: isSeries ? Number(parts[2]) : null,
          positionSec: Number(lp.t) || 0,
          durationSec: Number(lp.d) || 0,
          updatedAt: Number(lp.at) || Date.now(),
        });
        changed = true;
      });
    }
    return changed;
  }

  return {
    load: ensureLoaded,
    save: save,
    getState: function () { return clone(ensureLoaded()); },
    toggleFavorite: function (item) { return toggleInMap("favorites", item); },
    isFavorite: function (mediaId) { ensureLoaded(); return !!state.favorites[String(mediaId || "")]; },
    listFavorites: function () { return listMap("favorites"); },
    toggleWatchLater: function (item) { return toggleInMap("watchLater", item); },
    isWatchLater: function (mediaId) { ensureLoaded(); return !!state.watchLater[String(mediaId || "")]; },
    listWatchLater: function () { return listMap("watchLater"); },
    saveProgress: saveProgress,
    patchProgressMeta: patchProgressMeta,
    updateAudioPreference: updateAudioPreference,
    getProgress: getProgress,
    getEpisodeProgress: getEpisodeProgress,
    listContinueWatching: listContinueWatching,
    listAllProgress: listAllProgress,
    removeProgress: removeProgress,
    dismissRecommendation: dismissRecommendation,
    undismissRecommendation: undismissRecommendation,
    listDismissed: listDismissed,
    migrateLegacyPreferences: migrateLegacyPreferences,
  };
}

module.exports = {
  SCHEMA_VERSION: SCHEMA_VERSION,
  createStore: createStore,
  isCompletedPosition: isCompletedPosition,
  epKey: epKey,
};
