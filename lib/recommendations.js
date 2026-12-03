// Personal taste-based recommendation engine for Tokki Play (Night Rabbit Lab).
// Pure CommonJS with injectable httpGet so it runs in both IINA (global.js) and Node tests.

"use strict";

var TMDB_BASE = "https://api.themoviedb.org/3";
var TMDB_IMG = "https://image.tmdb.org/t/p/w342";
var DEFAULT_CINEMETA = "https://v3-cinemeta.strem.io";
var CACHE_TTL_MS = 15 * 60 * 1000;
var THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

var TMDB_GENRE_NAMES = {
  28: "Action",
  12: "Adventure",
  16: "Animation",
  35: "Comedy",
  80: "Crime",
  99: "Documentary",
  18: "Drama",
  10751: "Family",
  14: "Fantasy",
  36: "History",
  27: "Horror",
  10402: "Music",
  9648: "Mystery",
  10749: "Romance",
  878: "Sci-Fi",
  10770: "TV Movie",
  53: "Thriller",
  10752: "War",
  37: "Western",
  10759: "Action & Adventure",
  10762: "Kids",
  10763: "News",
  10764: "Reality",
  10765: "Sci-Fi & Fantasy",
  10766: "Soap",
  10767: "Talk",
  10768: "War & Politics",
};

var GENRE_TO_TMDB = {
  "action": { movie: 28, tv: 10759 },
  "adventure": { movie: 12, tv: 10759 },
  "action & adventure": { movie: 28, tv: 10759 },
  "animation": { movie: 16, tv: 16 },
  "comedy": { movie: 35, tv: 35 },
  "crime": { movie: 80, tv: 80 },
  "documentary": { movie: 99, tv: 99 },
  "drama": { movie: 18, tv: 18 },
  "family": { movie: 10751, tv: 10751 },
  "fantasy": { movie: 14, tv: 10765 },
  "history": { movie: 36, tv: 36 },
  "horror": { movie: 27, tv: 27 },
  "music": { movie: 10402, tv: 10402 },
  "mystery": { movie: 9648, tv: 9648 },
  "romance": { movie: 10749, tv: 10749 },
  "sci-fi": { movie: 878, tv: 10765 },
  "science fiction": { movie: 878, tv: 10765 },
  "sci-fi & fantasy": { movie: 878, tv: 10765 },
  "thriller": { movie: 53, tv: 53 },
  "war": { movie: 10752, tv: 10768 },
  "war & politics": { movie: 10752, tv: 10768 },
  "western": { movie: 37, tv: 37 },
};

var GENRE_TO_CINEMETA = {
  "science fiction": "Sci-Fi",
  "sci-fi & fantasy": "Sci-Fi",
  "action & adventure": "Action",
  "war & politics": "War",
};

function normTitle(s) {
  var t = String(s || "").toLowerCase();
  try { t = t.normalize("NFD").replace(/[\u0300-\u036f]/g, ""); } catch (e) {}
  return t.replace(/&/g, " and ").replace(/[^a-z0-9а-яё]+/gi, " ").trim().replace(/^(the|a|an) (?=\S)/, "");
}

function year4(val) {
  var m = String(val || "").match(/\d{4}/);
  return m ? m[0] : "";
}

function titleKey(name, year) {
  var nt = normTitle(name);
  if (!nt) return "";
  return nt + ":" + year4(year);
}

function canonicalGenre(g) {
  var s = String(g || "").trim();
  if (!s) return "";
  var low = s.toLowerCase();
  return GENRE_TO_CINEMETA[low] || s;
}

function parseJsonData(res) {
  if (!res) return {};
  if (typeof res.data === "object" && res.data) return res.data;
  try { return JSON.parse(res.text || res.data || "{}"); } catch (e) { return {}; }
}

function normalizeType(t) {
  return t === "movie" ? "movie" : t === "anime" ? "anime" : "series";
}

function tmdbMediaOf(type) {
  return type === "movie" ? "movie" : "tv";
}

function isBearerToken(key) {
  return /\./.test(key) && key.length > 80;
}

function buildTasteProfile(input, nowMs) {
  input = input || {};
  var now = Number(nowMs) || Date.now();
  var favorites = Array.isArray(input.favorites) ? input.favorites : [];
  var watchLater = Array.isArray(input.watchLater) ? input.watchLater : [];
  var recent = Array.isArray(input.recent) ? input.recent : [];
  var dismissed = Array.isArray(input.dismissed) ? input.dismissed : [];

  var progressList = [];
  if (Array.isArray(input.progress)) {
    progressList = input.progress;
  } else if (input.progress && typeof input.progress === "object") {
    progressList = Object.keys(input.progress).map(function (k) { return input.progress[k]; }).filter(Boolean);
  }

  var excludeImdb = {};
  var excludeTmdb = {};
  var excludeTitleKeys = {};
  var seedMap = {};

  function recordExclusion(item) {
    if (!item || typeof item !== "object") return;
    var imdb = String(item.mediaId || item.id || "").trim();
    if (/^tt\d+$/i.test(imdb)) excludeImdb[imdb.toLowerCase()] = true;
    else if (imdb) excludeImdb[imdb.toLowerCase()] = true;

    var tm = item._tmdb || null;
    var tmdbId = item.tmdbId || (tm && tm.id);
    if (tmdbId != null && tmdbId !== "") {
      var media = tm ? (tm.media === "movie" ? "movie" : "tv") : tmdbMediaOf(item.type);
      excludeTmdb[media + ":" + tmdbId] = true;
    }

    var tk = titleKey(item.title || item.name, item.year || item.releaseInfo);
    if (tk) excludeTitleKeys[tk] = true;
    var bare = normTitle(item.title || item.name);
    if (bare) excludeTitleKeys[bare + ":"] = true;
  }

  function addSeed(raw, weight, ts, isStrongWatched) {
    if (!raw || typeof raw !== "object") return;
    var id = String(raw.mediaId || raw.id || "").trim();
    if (!id) return;

    var type = normalizeType(raw.type);
    var recency = ts && (now - ts) <= THIRTY_DAYS_MS ? 0.6 : 0;
    var existing = seedMap[id];
    var genres = Array.isArray(raw.genres) ? raw.genres.map(canonicalGenre).filter(Boolean) : [];
    var tmdbId = raw.tmdbId || null;

    if (!existing) {
      seedMap[id] = {
        mediaId: id,
        tmdbId: tmdbId,
        type: type,
        title: String(raw.title || raw.name || id),
        poster: String(raw.poster || ""),
        year: year4(raw.year || raw.releaseInfo),
        genres: genres.slice(0, 5),
        weight: weight + recency,
        updatedAt: Number(ts) || 0,
        isStrongWatched: !!isStrongWatched,
      };
    } else {
      existing.weight += weight;
      if (recency > 0 && !existing._recencyGiven) {
        existing.weight += recency;
        existing._recencyGiven = true;
      }
      if (isStrongWatched) existing.isStrongWatched = true;
      if (!existing.tmdbId && tmdbId) existing.tmdbId = tmdbId;
      if (!existing.poster && raw.poster) existing.poster = String(raw.poster);
      if (!existing.year && (raw.year || raw.releaseInfo)) existing.year = year4(raw.year || raw.releaseInfo);
      if (existing.title === existing.mediaId && (raw.title || raw.name)) existing.title = String(raw.title || raw.name);
      genres.forEach(function (g) {
        if (existing.genres.indexOf(g) < 0 && existing.genres.length < 6) existing.genres.push(g);
      });
      existing.updatedAt = Math.max(existing.updatedAt || 0, Number(ts) || 0);
    }
  }

  favorites.forEach(function (f) {
    recordExclusion(f);
    addSeed(f, 5.0, f.addedAt, true);
  });

  progressList.forEach(function (p) {
    recordExclusion(p);
    var epCount = p.episodes && typeof p.episodes === "object" ? Object.keys(p.episodes).length : 0;
    var w = p.completed ? 4.0 : (Number(p.positionSec) > 180 || epCount >= 2) ? 3.2 : 2.0;
    addSeed(p, w, p.updatedAt, w >= 3.2);
  });

  watchLater.forEach(function (w) {
    recordExclusion(w);
    addSeed(w, 2.2, w.addedAt, false);
  });

  recent.forEach(function (r) {
    recordExclusion(r);
    addSeed(r, 1.8, 0, false);
  });

  dismissed.forEach(recordExclusion);

  var seeds = Object.keys(seedMap)
    .map(function (k) { return seedMap[k]; })
    .sort(function (a, b) {
      return (b.weight - a.weight) || ((b.updatedAt || 0) - (a.updatedAt || 0));
    });

  var genreWeights = {};
  var movieWeight = 0;
  var seriesWeight = 0;
  var animeWeight = 0;

  seeds.forEach(function (s) {
    if (s.type === "movie") movieWeight += s.weight;
    else if (s.type === "anime") { animeWeight += s.weight; seriesWeight += s.weight * 0.6; }
    else seriesWeight += s.weight;

    (s.genres || []).forEach(function (g) {
      var cg = canonicalGenre(g);
      if (!cg) return;
      genreWeights[cg] = (genreWeights[cg] || 0) + s.weight;
    });
  });

  var topGenres = Object.keys(genreWeights)
    .sort(function (a, b) { return genreWeights[b] - genreWeights[a]; });

  return {
    seeds: seeds,
    genreWeights: genreWeights,
    topGenres: topGenres,
    movieWeight: movieWeight,
    seriesWeight: seriesWeight,
    animeWeight: animeWeight,
    excludeImdb: excludeImdb,
    excludeTmdb: excludeTmdb,
    excludeTitleKeys: excludeTitleKeys,
  };
}

function isExcludedCandidate(cand, profile) {
  if (!cand || !profile) return false;
  if (cand.id && profile.excludeImdb[String(cand.id).toLowerCase()]) return true;
  if (cand._tmdb && cand._tmdb.id != null) {
    var media = cand._tmdb.media === "movie" ? "movie" : "tv";
    if (profile.excludeTmdb[media + ":" + cand._tmdb.id]) return true;
  }
  var tk = titleKey(cand.name || cand.title, cand.releaseInfo || cand.year);
  if (tk && profile.excludeTitleKeys[tk]) return true;
  if (!year4(cand.releaseInfo || cand.year)) {
    var bare = normTitle(cand.name || cand.title);
    if (bare && profile.excludeTitleKeys[bare + ":"]) return true;
  }
  return false;
}

function mapTmdbItem(x, media) {
  var isTv = media === "tv";
  var date = isTv ? x.first_air_date : x.release_date;
  var gids = Array.isArray(x.genre_ids) ? x.genre_ids : [];
  return {
    id: null,
    type: isTv ? "series" : "movie",
    name: isTv ? (x.name || x.original_name || "") : (x.title || x.original_title || ""),
    poster: x.poster_path ? TMDB_IMG + x.poster_path : "",
    releaseInfo: date ? String(date).slice(0, 4) : "",
    released: date ? String(date).slice(0, 10) : "",
    voteAverage: Number(x.vote_average) || 0,
    popularity: Number(x.popularity) || 0,
    originalLang: x.original_language || "",
    isAnime: gids.indexOf(16) >= 0 && x.original_language === "ja",
    genres: gids.map(function (g) { return TMDB_GENRE_NAMES[g]; }).filter(Boolean).slice(0, 4),
    _tmdb: { media: media, id: x.id },
  };
}

function mapCineItem(m) {
  var genres = Array.isArray(m.genres) && m.genres.length
    ? m.genres.slice(0, 4)
    : (m.links || []).filter(function (l) { return l && l.category === "Genres" && l.name; }).map(function (l) { return l.name; }).slice(0, 4);
  return {
    id: m.id,
    type: m.type === "movie" ? "movie" : "series",
    name: m.name || m.id,
    poster: m.poster || "",
    releaseInfo: m.releaseInfo || m.year || "",
    released: m.released ? String(m.released).slice(0, 10) : "",
    imdbRating: m.imdbRating ? String(m.imdbRating) : "",
    genres: genres.map(canonicalGenre),
    isAnime: m.type === "anime",
  };
}

function computeGenreOverlapScore(candGenres, profile) {
  var maxW = 0;
  var keys = profile.topGenres || [];
  if (keys.length) maxW = profile.genreWeights[keys[0]] || 1;
  if (!(maxW > 0)) return { score: 0, matched: [] };

  var sum = 0;
  var matched = [];
  (candGenres || []).forEach(function (g) {
    var cg = canonicalGenre(g);
    var w = profile.genreWeights[cg] || 0;
    if (w > 0) {
      sum += (w / maxW) * 1.4;
      if (matched.indexOf(cg) < 0) matched.push(cg);
    }
  });
  return { score: Math.min(4.2, sum), matched: matched };
}

function computeRatingBonus(cand) {
  var r = cand.imdbRating ? parseFloat(cand.imdbRating) : Number(cand.voteAverage) || 0;
  if (!(r > 0)) return 0;
  if (r < 5.6) return -1.5;
  if (r >= 8.0) return 1.8;
  if (r >= 7.2) return 1.1;
  if (r >= 6.5) return 0.5;
  return 0;
}

function createRecommendationEngine(deps) {
  var httpGet = deps && deps.httpGet;
  if (typeof httpGet !== "function") {
    throw new Error("createRecommendationEngine requires { httpGet }");
  }

  var metaCache = {};    // "movie:tt..." -> meta object
  var tmdbIdCache = {};  // "movie:tt..." -> numeric tmdb id | null
  var resultCache = null;

  function invalidate() {
    resultCache = null;
  }

  async function fetchCineMeta(type, imdbId, cinemetaBase) {
    if (!/^tt\d+$/i.test(imdbId || "")) return null;
    var cType = type === "movie" ? "movie" : "series";
    var k = cType + ":" + imdbId;
    if (k in metaCache) return metaCache[k];
    try {
      var res = await httpGet(cinemetaBase + "/meta/" + cType + "/" + encodeURIComponent(imdbId) + ".json");
      var body = parseJsonData(res);
      var meta = body && body.meta ? body.meta : null;
      metaCache[k] = meta;
      return meta;
    } catch (e) {
      return null;
    }
  }

  async function tmdbGet(path, apiKey) {
    var key = String(apiKey || "").trim();
    if (!key) throw new Error("NO_TMDB_KEY");
    var url;
    var opts = {};
    if (isBearerToken(key)) {
      url = TMDB_BASE + path;
      opts.headers = { Authorization: "Bearer " + key };
    } else {
      url = TMDB_BASE + path + (path.indexOf("?") >= 0 ? "&" : "?") + "api_key=" + encodeURIComponent(key);
    }
    var res = await httpGet(url, opts);
    if (res && res.statusCode >= 400) {
      throw new Error("TMDB HTTP " + res.statusCode);
    }
    return parseJsonData(res);
  }

  async function resolveTmdbId(seed, apiKey) {
    if (seed.tmdbId) return Number(seed.tmdbId) || null;
    if (!/^tt\d+$/i.test(seed.mediaId || "")) return null;
    var media = tmdbMediaOf(seed.type);
    var k = media + ":" + seed.mediaId;
    if (k in tmdbIdCache) return tmdbIdCache[k];
    try {
      var d = await tmdbGet("/find/" + encodeURIComponent(seed.mediaId) + "?external_source=imdb_id", apiKey);
      var list = media === "movie" ? (d && d.movie_results) : (d && d.tv_results);
      var found = list && list[0] && list[0].id ? Number(list[0].id) : null;
      tmdbIdCache[k] = found;
      return found;
    } catch (e) {
      return null;
    }
  }

  function recomputeAggregates(profile) {
    var genreWeights = {};
    var movieWeight = 0;
    var seriesWeight = 0;
    var animeWeight = 0;
    profile.seeds.forEach(function (s) {
      if (s.type === "movie") movieWeight += s.weight;
      else if (s.type === "anime") { animeWeight += s.weight; seriesWeight += s.weight * 0.6; }
      else seriesWeight += s.weight;
      if (s.tmdbId) {
        profile.excludeTmdb[tmdbMediaOf(s.type) + ":" + s.tmdbId] = true;
      }
      (s.genres || []).forEach(function (g) {
        var cg = canonicalGenre(g);
        if (cg) genreWeights[cg] = (genreWeights[cg] || 0) + s.weight;
      });
    });
    profile.genreWeights = genreWeights;
    profile.topGenres = Object.keys(genreWeights).sort(function (a, b) { return genreWeights[b] - genreWeights[a]; });
    profile.movieWeight = movieWeight;
    profile.seriesWeight = seriesWeight;
    profile.animeWeight = animeWeight;
  }

  function makeCandidateKey(cand) {
    if (cand.id) return "imdb:" + String(cand.id).toLowerCase();
    if (cand._tmdb && cand._tmdb.id != null) {
      return "tmdb:" + (cand._tmdb.media === "movie" ? "movie" : "tv") + ":" + cand._tmdb.id;
    }
    return "title:" + (titleKey(cand.name, cand.releaseInfo) || normTitle(cand.name));
  }

  function buildReasonText(entry) {
    if (entry.matchedSeeds && entry.matchedSeeds.length) {
      if (entry.matchedSeeds.length > 1) {
        return "Похоже на «" + entry.matchedSeeds[0] + "» и «" + entry.matchedSeeds[1] + "»";
      }
      return "Похоже на «" + entry.matchedSeeds[0] + "»";
    }
    if (entry.matchedGenres && entry.matchedGenres.length) {
      return "По жанрам: " + entry.matchedGenres.slice(0, 2).join(", ");
    }
    return "";
  }

  function stripInternalCandidate(entry) {
    var m = Object.assign({}, entry.meta);
    m.reason = buildReasonText(entry);
    m.recScore = Math.round(entry.totalScore * 100) / 100;
    return m;
  }

  async function generateViaTmdb(profile, apiKey) {
    var topSeeds = profile.seeds.slice(0, 5);
    await Promise.all(topSeeds.map(async function (s) {
      if (!s.tmdbId) s.tmdbId = await resolveTmdbId(s, apiKey);
      if (s.tmdbId) profile.excludeTmdb[tmdbMediaOf(s.type) + ":" + s.tmdbId] = true;
    }));

    var resolvedSeeds = topSeeds.filter(function (s) { return !!s.tmdbId; });
    if (!resolvedSeeds.length) return null;

    var candMap = {};
    var seedBuckets = {}; // seed.mediaId -> [entry]

    function addHit(meta, seed, baseWeight, rank) {
      if (!meta || !meta.name || !meta.poster) return;
      if (isExcludedCandidate(meta, profile)) return;
      var k = makeCandidateKey(meta);
      var decay = 1 / (1 + rank * 0.06);
      var gain = baseWeight * decay;
      var entry = candMap[k];
      if (!entry) {
        entry = candMap[k] = {
          key: k,
          meta: meta,
          simScore: 0,
          seedIds: {},
          matchedSeeds: [],
          topSeedId: seed ? seed.mediaId : "",
          topSeedContrib: 0,
        };
      }
      entry.simScore += gain;
      if (seed) {
        if (!entry.seedIds[seed.mediaId]) {
          entry.seedIds[seed.mediaId] = true;
          entry.matchedSeeds.push(seed.title);
        }
        if (gain > entry.topSeedContrib) {
          entry.topSeedContrib = gain;
          entry.topSeedId = seed.mediaId;
        }
      }
    }

    // 1. Priority: similar / recommended from watched & favorite seeds
    await Promise.all(resolvedSeeds.map(async function (seed) {
      var media = tmdbMediaOf(seed.type);
      var recP = tmdbGet("/" + media + "/" + seed.tmdbId + "/recommendations?page=1", apiKey).catch(function () { return null; });
      var simP = tmdbGet("/" + media + "/" + seed.tmdbId + "/similar?page=1", apiKey).catch(function () { return null; });
      var pair = await Promise.all([recP, simP]);
      var recItems = ((pair[0] && pair[0].results) || []).slice(0, 18);
      var simItems = ((pair[1] && pair[1].results) || []).slice(0, 12);

      var bucketKeys = {};
      recItems.forEach(function (raw, idx) {
        var m = mapTmdbItem(raw, media);
        if (!m.poster || isExcludedCandidate(m, profile)) return;
        addHit(m, seed, seed.weight * 1.0, idx);
        var ck = makeCandidateKey(m);
        if (!bucketKeys[ck]) {
          bucketKeys[ck] = true;
          (seedBuckets[seed.mediaId] = seedBuckets[seed.mediaId] || []).push(ck);
        }
      });
      simItems.forEach(function (raw, idx) {
        var m = mapTmdbItem(raw, media);
        if (!m.poster || isExcludedCandidate(m, profile)) return;
        addHit(m, seed, seed.weight * 0.72, idx);
        var ck = makeCandidateKey(m);
        if (!bucketKeys[ck]) {
          bucketKeys[ck] = true;
          (seedBuckets[seed.mediaId] = seedBuckets[seed.mediaId] || []).push(ck);
        }
      });
    }));

    // 2. Secondary: genre discovery based on user's top genres
    var wantMovies = profile.movieWeight >= profile.seriesWeight * 0.35;
    var wantSeries = profile.seriesWeight >= profile.movieWeight * 0.35 || profile.seriesWeight === 0 && profile.movieWeight === 0;
    var medias = [];
    if (wantMovies) medias.push("movie");
    if (wantSeries) medias.push("tv");
    if (!medias.length) medias.push("movie", "tv");

    var topG = profile.topGenres.slice(0, 3);
    var genreBuckets = {};
    await Promise.all(topG.map(async function (gName) {
      var mapping = GENRE_TO_TMDB[String(gName || "").toLowerCase()];
      if (!mapping) return;
      await Promise.all(medias.map(async function (media) {
        var gid = mapping[media];
        if (!gid) return;
        try {
          var d = await tmdbGet(
            "/discover/" + media + "?with_genres=" + gid + "&sort_by=vote_average.desc&vote_count.gte=200&include_adult=false&page=1",
            apiKey
          );
          ((d && d.results) || []).slice(0, 16).forEach(function (raw) {
            var m = mapTmdbItem(raw, media);
            if (!m.poster || isExcludedCandidate(m, profile)) return;
            addHit(m, null, 0, 0);
            var ck = makeCandidateKey(m);
            (genreBuckets[gName] = genreBuckets[gName] || []).push(ck);
          });
        } catch (e) {}
      }));
    }));

    // Score every candidate
    var entries = Object.keys(candMap).map(function (k) {
      var entry = candMap[k];
      var gInfo = computeGenreOverlapScore(entry.meta.genres, profile);
      var extraSeeds = Math.max(0, entry.matchedSeeds.length - 1);
      var convBonus = extraSeeds * 2.5;
      var ratingBonus = computeRatingBonus(entry.meta);
      var typeBonus = (entry.meta.type === "movie" && profile.movieWeight > profile.seriesWeight) ||
        (entry.meta.type !== "movie" && profile.seriesWeight > profile.movieWeight) ? 0.5 : 0;

      entry.matchedGenres = gInfo.matched;
      entry.totalScore = entry.simScore + convBonus + gInfo.score + ratingBonus + typeBonus;
      return entry;
    }).sort(function (a, b) {
      return (b.totalScore - a.totalScore) || (b.meta.popularity - a.meta.popularity);
    });

    // Build For You feed with soft per-seed diversity cap (max 6 per single seed in top 18)
    var forYou = [];
    var seedUse = {};
    var deferred = [];
    entries.forEach(function (entry) {
      if (forYou.length >= 24) return;
      var sid = entry.topSeedId;
      if (forYou.length < 18 && sid && (seedUse[sid] || 0) >= 6 && entry.matchedSeeds.length === 1) {
        deferred.push(entry);
        return;
      }
      if (sid) seedUse[sid] = (seedUse[sid] || 0) + 1;
      forYou.push(stripInternalCandidate(entry));
    });
    deferred.forEach(function (entry) {
      if (forYou.length < 24) forYou.push(stripInternalCandidate(entry));
    });

    // Seed shelves
    var seedShelves = [];
    resolvedSeeds.forEach(function (seed) {
      if (seedShelves.length >= 3) return;
      var keys = seedBuckets[seed.mediaId] || [];
      var items = keys
        .map(function (k) { return candMap[k]; })
        .filter(Boolean)
        .sort(function (a, b) { return b.totalScore - a.totalScore; })
        .slice(0, 12)
        .map(stripInternalCandidate);
      if (items.length >= 3) {
        seedShelves.push({
          seedId: seed.mediaId,
          seedTitle: seed.title,
          items: items,
        });
      }
    });

    // Genre shelves
    var genreShelves = [];
    topG.forEach(function (gName) {
      if (genreShelves.length >= 2) return;
      var keys = genreBuckets[gName] || [];
      var seen = {};
      var items = [];
      keys.forEach(function (k) {
        if (seen[k] || !candMap[k]) return;
        seen[k] = true;
        items.push(candMap[k]);
      });
      items.sort(function (a, b) { return b.totalScore - a.totalScore; });
      var out = items.slice(0, 12).map(stripInternalCandidate);
      if (out.length >= 3) {
        genreShelves.push({
          title: "Жанр: " + gName,
          genre: gName,
          items: out,
        });
      }
    });

    return {
      ok: true,
      hasTasteData: true,
      source: "tmdb",
      topGenres: profile.topGenres.slice(0, 5),
      seedCount: profile.seeds.length,
      forYou: forYou,
      seedShelves: seedShelves,
      genreShelves: genreShelves,
    };
  }

  async function generateViaCinemeta(profile, cinemetaBase) {
    var topSeeds = profile.seeds.slice(0, 5);
    var topG = profile.topGenres.slice(0, 3);
    if (!topG.length) topG = ["Drama", "Thriller", "Action"];

    var wantMovies = profile.movieWeight >= profile.seriesWeight * 0.35;
    var wantSeries = profile.seriesWeight >= profile.movieWeight * 0.35 || (profile.seriesWeight === 0 && profile.movieWeight === 0);
    var types = [];
    if (wantMovies) types.push("movie");
    if (wantSeries) types.push("series");
    if (!types.length) types.push("movie", "series");

    var candMap = {};
    var genreBuckets = {};

    await Promise.all(topG.map(async function (gName) {
      var cg = canonicalGenre(gName);
      await Promise.all(types.map(async function (t) {
        var topP = httpGet(cinemetaBase + "/catalog/" + t + "/top/genre=" + encodeURIComponent(cg) + ".json").catch(function () { return null; });
        var ratP = httpGet(cinemetaBase + "/catalog/" + t + "/imdbRating/genre=" + encodeURIComponent(cg) + ".json").catch(function () { return null; });
        var pair = await Promise.all([topP, ratP]);
        pair.forEach(function (res) {
          var body = parseJsonData(res);
          ((body && body.metas) || []).slice(0, 20).forEach(function (raw) {
            var m = mapCineItem(raw);
            if (!m.poster || isExcludedCandidate(m, profile)) return;
            var k = makeCandidateKey(m);
            if (!candMap[k]) {
              candMap[k] = {
                key: k,
                meta: m,
                matchedSeeds: [],
                matchedGenres: [],
                totalScore: 0,
              };
            }
            (genreBuckets[cg] = genreBuckets[cg] || []).push(k);
          });
        });
      }));
    }));

    var entries = Object.keys(candMap).map(function (k) {
      var entry = candMap[k];
      var m = entry.meta;
      var gInfo = computeGenreOverlapScore(m.genres, profile);
      var ratingBonus = computeRatingBonus(m);
      var typeBonus = (m.type === "movie" && profile.movieWeight > profile.seriesWeight) ||
        (m.type !== "movie" && profile.seriesWeight > profile.movieWeight) ? 0.6 : 0;

      // Attribute closest seed by genre intersection so user sees "Похоже на ..." when genres align closely
      var bestSeed = null;
      var bestOverlap = 0;
      topSeeds.forEach(function (s) {
        if (!s.genres || !s.genres.length) return;
        var overlap = (m.genres || []).filter(function (g) { return s.genres.indexOf(g) >= 0; }).length;
        var weighted = overlap * s.weight;
        if (overlap >= 2 && weighted > bestOverlap) {
          bestOverlap = weighted;
          bestSeed = s;
        }
      });

      entry.matchedGenres = gInfo.matched;
      if (bestSeed) entry.matchedSeeds = [bestSeed.title];
      entry.totalScore = gInfo.score + ratingBonus + typeBonus + (bestSeed ? 1.2 : 0);
      return entry;
    }).sort(function (a, b) {
      return b.totalScore - a.totalScore;
    });

    var forYou = entries.slice(0, 24).map(stripInternalCandidate);
    var genreShelves = [];
    topG.forEach(function (gName) {
      if (genreShelves.length >= 2) return;
      var cg = canonicalGenre(gName);
      var seen = {};
      var items = [];
      (genreBuckets[cg] || []).forEach(function (k) {
        if (seen[k] || !candMap[k]) return;
        seen[k] = true;
        items.push(candMap[k]);
      });
      items.sort(function (a, b) { return b.totalScore - a.totalScore; });
      if (items.length >= 3) {
        genreShelves.push({
          title: "Жанр: " + cg,
          genre: cg,
          items: items.slice(0, 12).map(stripInternalCandidate),
        });
      }
    });

    return {
      ok: true,
      hasTasteData: true,
      source: "cinemeta",
      topGenres: profile.topGenres.slice(0, 5),
      seedCount: profile.seeds.length,
      forYou: forYou,
      seedShelves: [],
      genreShelves: genreShelves,
    };
  }

  async function generate(input, cfg) {
    cfg = cfg || {};
    var cinemetaBase = String(cfg.cinemetaUrl || DEFAULT_CINEMETA).replace(/\/+$/, "");
    var tmdbApiKey = String(cfg.tmdbApiKey || "").trim();
    var profile = buildTasteProfile(input, cfg.nowMs);

    if (!profile.seeds.length) {
      return {
        ok: true,
        hasTasteData: false,
        source: tmdbApiKey ? "tmdb" : "cinemeta",
        topGenres: [],
        seedCount: 0,
        forYou: [],
        seedShelves: [],
        genreShelves: [],
      };
    }

    var fingerprint = [
      tmdbApiKey ? "tmdb" : "cine",
      profile.seeds.slice(0, 10).map(function (s) { return s.mediaId + ":" + Math.round(s.weight * 10); }).join(","),
      Object.keys(profile.excludeImdb).sort().join(","),
    ].join("|");

    if (!cfg.forceRefresh && resultCache && resultCache.fingerprint === fingerprint && (Date.now() - resultCache.at) < CACHE_TTL_MS) {
      return resultCache.data;
    }

    // Enrich top 6 seeds missing genres or tmdbId via Cinemeta
    await Promise.all(profile.seeds.slice(0, 6).map(async function (s) {
      if ((s.genres && s.genres.length) && s.tmdbId) return;
      var meta = await fetchCineMeta(s.type, s.mediaId, cinemetaBase);
      if (!meta) return;
      if (Array.isArray(meta.genres) && meta.genres.length && (!s.genres || !s.genres.length)) {
        s.genres = meta.genres.map(canonicalGenre).filter(Boolean).slice(0, 5);
      }
      if (!s.tmdbId && meta.moviedb_id) s.tmdbId = meta.moviedb_id;
      if (!s.year && (meta.releaseInfo || meta.year)) s.year = year4(meta.releaseInfo || meta.year);
      if (s.title === s.mediaId && meta.name) s.title = meta.name;
    }));
    recomputeAggregates(profile);

    var out = null;
    if (tmdbApiKey) {
      try {
        out = await generateViaTmdb(profile, tmdbApiKey);
      } catch (e) {
        out = null;
      }
    }
    if (!out || !out.forYou || !out.forYou.length) {
      out = await generateViaCinemeta(profile, cinemetaBase);
    }

    resultCache = { fingerprint: fingerprint, at: Date.now(), data: out };
    return out;
  }

  return {
    generate: generate,
    invalidate: invalidate,
  };
}

module.exports = {
  buildTasteProfile: buildTasteProfile,
  createRecommendationEngine: createRecommendationEngine,
  isExcludedCandidate: isExcludedCandidate,
  canonicalGenre: canonicalGenre,
};
