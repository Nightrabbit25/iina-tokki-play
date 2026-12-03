"use strict";

const assert = require("assert");
const storage = require("../lib/storage.js");
const scorer = require("../lib/russian-scorer.js");
const torbox = require("../lib/torbox.js");
const indexers = require("../lib/indexers.js");
const recommendations = require("../lib/recommendations.js");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("PASS:", name);
  } catch (err) {
    console.error("FAIL:", name);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

async function run() {
  // 1. Storage tests
  await test("storage: favorites, watchLater, progress, audio studio persistence", () => {
    let disk = "";
    const io = {
      readText: () => disk,
      writeText: (t) => { disk = t; },
    };
    const store1 = storage.createStore(io);
    store1.load();

    const favRes = store1.toggleFavorite({
      mediaId: "tt0944947",
      type: "series",
      title: "Game of Thrones",
      poster: "https://example.com/got.jpg",
      year: "2011",
      genres: ["Drama"],
    });
    assert.strictEqual(favRes.active, true);
    assert.strictEqual(store1.isFavorite("tt0944947"), true);

    const wlRes = store1.toggleWatchLater({
      mediaId: "tt1375666",
      type: "movie",
      title: "Inception",
      year: "2010",
    });
    assert.strictEqual(wlRes.active, true);

    store1.saveProgress({
      mediaId: "tt0944947",
      type: "series",
      title: "Game of Thrones",
      season: 2,
      episode: 4,
      episodeTitle: "Garden of Bones",
      positionSec: 1455,
      durationSec: 3060,
      source: {
        provider: "torbox",
        sourceIndexer: "jacred",
        streamTitle: "Game of Thrones S02 1080p LostFilm",
        infoHash: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        torrentId: 987654,
        fileId: 4,
        fileName: "GoT.S02E04.LostFilm.mkv",
      },
      preferredAudioLang: "rus",
      preferredAudioTitle: "LostFilm",
    });

    // Reload from persisted JSON string
    const store2 = storage.createStore(io);
    assert.strictEqual(store2.isFavorite("tt0944947"), true);
    assert.strictEqual(store2.isWatchLater("tt1375666"), true);
    const prog = store2.getProgress("tt0944947");
    assert.strictEqual(prog.season, 2);
    assert.strictEqual(prog.episode, 4);
    assert.strictEqual(prog.positionSec, 1455);
    assert.strictEqual(prog.source.provider, "torbox");
    assert.strictEqual(prog.source.sourceIndexer, "jacred");
    assert.strictEqual(prog.source.torrentId, 987654);
    assert.strictEqual(prog.source.fileId, 4);
    assert.strictEqual(prog.source.infoHash, "abcdef0123456789abcdef0123456789abcdef01");
    assert.strictEqual(prog.preferredAudioTitle, "LostFilm");

    store2.updateAudioPreference("tt0944947", { lang: "rus", title: "HDRezka" });
    assert.strictEqual(store2.getProgress("tt0944947").preferredAudioTitle, "HDRezka");
  });

  // 2. Russian scorer Level A: dub vs sub-only separation & Cyrillic non-penalty
  await test("russian-scorer: dubs beat English and strictly beat Rus Sub only", () => {
    const candidates = [
      { title: "Show.S01E01.1080p.WEB-DL.ENG.mkv", infoHash: "a".repeat(40), seeders: 200, cachedOnTorBox: true },
      { title: "Show.S01E01.1080p.JPN.Rus.Sub.mkv", infoHash: "b".repeat(40), seeders: 150, cachedOnTorBox: true },
      { title: "Шоу.S01E01.1080p.WEB-DL.LostFilm.RUS.mkv", infoHash: "c".repeat(40), seeders: 50, cachedOnTorBox: true },
      { title: "Show.S01E01.1080p.AniLibria.TV.mkv", infoHash: "d".repeat(40), seeders: 40, cachedOnTorBox: false },
    ];

    const subOnly = scorer.analyzeStreamAudio(candidates[1].title);
    assert.strictEqual(subOnly.hasRussianAudio, false);
    assert.strictEqual(subOnly.isRussianSubOnly, true);

    const lf = scorer.analyzeStreamAudio(candidates[2].title);
    assert.strictEqual(lf.hasRussianAudio, true);
    assert.strictEqual(lf.studioName, "LostFilm");

    const rankedAll = scorer.filterAndRankStreams(candidates, { streamFilterMode: "all", quality: "1080p" });
    assert.strictEqual(rankedAll.streams[0].infoHash, "c".repeat(40));
    assert.strictEqual(rankedAll.streams[1].infoHash, "d".repeat(40));
    // Rus Sub MUST rank below Russian audio
    const ruSubIndex = rankedAll.streams.findIndex((s) => s.infoHash === "b".repeat(40));
    const ruDubIndex = rankedAll.streams.findIndex((s) => s.infoHash === "d".repeat(40));
    assert.ok(ruSubIndex > ruDubIndex);

    const ruOnly = scorer.filterAndRankStreams(candidates, { streamFilterMode: "ru_only_strict" });
    assert.strictEqual(ruOnly.streams.length, 2);
    assert.strictEqual(ruOnly.streams.some((s) => s.infoHash === "b".repeat(40)), false);

    // Fallback when no Russian audio exists
    const noRu = scorer.filterAndRankStreams([candidates[0], candidates[1]], { streamFilterMode: "ru_only_fallback" });
    assert.strictEqual(noRu.fallbackUsed, true);
    assert.strictEqual(noRu.streams.length, 2);
  });

  // 3. Multi-file season pack picker
  await test("russian-scorer: selectVideoFile picks exact S02E04 and skips samples", () => {
    const files = [
      { id: 0, name: "Season 2/Sample.S02E04.mkv", size: 20000000 },
      { id: 1, name: "Season 2/Show.S02E01.1080p.LostFilm.mkv", size: 1500000000 },
      { id: 2, name: "Season 2/Show.S02E04.1080p.LostFilm.mkv", size: 1600000000 },
      { id: 3, name: "Season 1/Show.S01E04.1080p.LostFilm.mkv", size: 1550000000 },
    ];
    const picked = scorer.selectVideoFile(files, { type: "series", season: 2, episode: 4 });
    assert.ok(picked);
    assert.strictEqual(picked.id, 2);
  });

  // 4. Level B: mpv track-list audio selection
  await test("russian-scorer: pickBestAudioTrack overrides default EN/JP track with RU dub & honors saved studio", () => {
    const tracks = [
      { id: 1, type: "video", lang: "", title: "" },
      { id: 2, type: "audio", lang: "eng", title: "English (Original)", default: true },
      { id: 3, type: "audio", lang: "rus", title: "Комментарии режиссёра", default: false },
      { id: 4, type: "audio", lang: "rus", title: "HDRezka Studio", default: false },
      { id: 5, type: "audio", lang: "und", title: "LostFilm", default: false },
    ];

    const autoPick = scorer.pickBestAudioTrack(tracks, { fallbackChain: ["ru", "en", "orig"] });
    assert.strictEqual(autoPick.track.id, 4); // Skips commentary (id 3), picks Russian studio over default ENG (id 2)

    const savedPick = scorer.pickBestAudioTrack(tracks, {
      preferredAudioTitle: "LostFilm",
      preferredAudioLang: "rus",
      fallbackChain: ["ru", "en", "orig"],
    });
    assert.strictEqual(savedPick.track.id, 5);
  });

  // 5. TorBox URL guard & Zero-P2P enforcement
  await test("torbox: assertTorBoxHttpsUrl blocks magnet, .torrent, http, file", () => {
    const isBlocked = (e) => e && e.code === "BLOCKED_P2P_URL";
    assert.throws(() => torbox.assertTorBoxHttpsUrl("magnet:?xt=urn:btih:" + "a".repeat(40)), isBlocked);
    assert.throws(() => torbox.assertTorBoxHttpsUrl("https://tracker.org/file.torrent"), isBlocked);
    assert.throws(() => torbox.assertTorBoxHttpsUrl("http://cdn.torbox.app/video.mkv"), isBlocked);
    assert.throws(() => torbox.assertTorBoxHttpsUrl("file:///tmp/movie.mkv"), isBlocked);
    const ok = torbox.assertTorBoxHttpsUrl("https://store-01.torbox.app/dl/abc123/video.mkv");
    assert.ok(ok.startsWith("https://"));
  });

  // 6. TorBox API full flow: cached, downloading-in-cloud (no P2P fallback), and resume refresh
  await test("torbox: resolveReleaseToStream & refreshSavedSource", async () => {
    const hashCached = "1".repeat(40);
    const hashDownloading = "2".repeat(40);
    let mylistItems = [
      {
        id: 555,
        hash: hashDownloading,
        name: "Uncached.Show",
        download_state: "downloading",
        download_present: false,
        download_finished: false,
        progress: 0.42,
        files: [{ id: 0, name: "Show.S01E01.mkv", size: 1000 }],
      },
    ];

    const client = torbox.createTorBoxClient({
      sleep: () => Promise.resolve(),
      httpGet: async (url) => {
        if (url.includes("/torrents/checkcached")) {
          return { statusCode: 200, data: { success: true, data: { [hashCached]: { name: "Cached.Show" } } } };
        }
        if (url.includes("/torrents/mylist")) {
          const idMatch = url.match(/id=(\d+)/);
          if (idMatch) {
            const found = mylistItems.find((x) => x.id === Number(idMatch[1]));
            return { statusCode: 200, data: { success: true, data: found || null } };
          }
          return { statusCode: 200, data: { success: true, data: mylistItems } };
        }
        if (url.includes("/torrents/requestdl")) {
          return { statusCode: 200, data: { success: true, data: "https://cdn.torbox.app/stream/777/ep4.mkv?token=xyz" } };
        }
        throw new Error("Unexpected GET " + url);
      },
      postMultipart: async (url, opts) => {
        assert.ok(url.endsWith("/torrents/createtorrent"));
        assert.ok(opts.fields.magnet.includes(hashCached));
        const created = {
          id: 777,
          hash: hashCached,
          name: "Cached.Show",
          download_state: "cached",
          download_present: true,
          download_finished: true,
          progress: 1,
          files: [
            { id: 10, name: "Show.S01E03.mkv", short_name: "Show.S01E03.mkv", size: 1000000000 },
            { id: 11, name: "Show.S01E04.mkv", short_name: "Show.S01E04.mkv", size: 1200000000 },
          ],
        };
        mylistItems.push(created);
        return { statusCode: 200, data: { success: true, data: { torrent_id: 777, hash: hashCached } } };
      },
    });

    // Missing API key -> NO_API_KEY
    await assert.rejects(
      () => client.resolveReleaseToStream("", { infoHash: hashCached }, { type: "series", season: 1, episode: 4 }),
      (e) => e.code === "NO_API_KEY"
    );

    // Downloading in cloud -> DOWNLOADING_IN_CLOUD, no P2P fallback
    const dlRes = await client.resolveReleaseToStream(
      "tb-key",
      { infoHash: hashDownloading, sourceIndexer: "jacred", title: "Uncached" },
      { type: "series", season: 1, episode: 1 }
    );
    assert.strictEqual(dlRes.ok, false);
    assert.strictEqual(dlRes.status, "DOWNLOADING_IN_CLOUD");
    assert.strictEqual(dlRes.url, undefined);

    // Cached release -> TorBox HTTPS URL + exact source
    const okRes = await client.resolveReleaseToStream(
      "tb-key",
      { infoHash: hashCached, sourceIndexer: "jacred", title: "Cached.Show.LostFilm" },
      { type: "series", season: 1, episode: 4 }
    );
    assert.strictEqual(okRes.ok, true);
    assert.strictEqual(okRes.url, "https://cdn.torbox.app/stream/777/ep4.mkv?token=xyz");
    assert.strictEqual(okRes.source.torrentId, 777);
    assert.strictEqual(okRes.source.fileId, 11);

    // Resume refresh by saved torrentId & fileId
    const refRes = await client.refreshSavedSource("tb-key", okRes.source, { type: "series", season: 1, episode: 4 });
    assert.strictEqual(refRes.ok, true);
    assert.strictEqual(refRes.url, "https://cdn.torbox.app/stream/777/ep4.mkv?token=xyz");
  });

  // 7. Indexers: Torrentio + JacRed + Prowlarr combined + base32 magnet + checkCached
  await test("indexers: combined search dedupes, parses base32 magnets, marks TorBox cache", async () => {
    const hashHex = "0123456789abcdef0123456789abcdef01234567";
    const realB32 = "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U"; // 32-char valid base32 SHA-1
    const expectedFromB32 = torbox.base32ToHex(realB32);
    assert.strictEqual(expectedFromB32.length, 40);

    const mockHttpGet = async (url) => {
      if (url.includes("torrentio.strem.fun")) {
        return {
          statusCode: 200,
          data: {
            streams: [
              { name: "Torrentio\n1080p", title: "Movie.2024.1080p.ENG\n👤 50 💾 2.1 GB ⚙️ YTS", infoHash: hashHex },
            ],
          },
        };
      }
      if (url.includes("/api/v1.0/torrents")) {
        return {
          statusCode: 200,
          data: [
            {
              tracker: "rutor",
              title: "Фильм (2024) Дубляж RHS 1080p",
              size: 4200000000,
              sid: 95,
              magnet: "magnet:?xt=urn:btih:" + realB32,
            },
          ],
        };
      }
      if (url.includes("/api/v1/search")) {
        return {
          statusCode: 200,
          data: [
            {
              title: "Фильм (2024) Дубляж RHS 1080p",
              protocol: "torrent",
              infoHash: expectedFromB32,
              magnetUrl: "magnet:?xt=urn:btih:" + expectedFromB32,
              size: 4200000000,
              seeders: 110,
              indexer: "RuTracker",
            },
          ],
        };
      }
      if (url.includes("checkcached")) {
        return { statusCode: 200, data: { success: true, data: { [expectedFromB32]: { name: "cached" } } } };
      }
      throw new Error("Unexpected URL: " + url);
    };

    const tbClient = torbox.createTorBoxClient({
      httpGet: mockHttpGet,
      postMultipart: async () => ({ statusCode: 200, data: { success: true, data: {} } }),
    });

    const res = await indexers.searchAllIndexers(
      { httpGet: mockHttpGet, torboxClient: tbClient },
      {
        torboxApiKey: "tb-key",
        indexerMode: "combined",
        torrentioUrl: "https://torrentio.strem.fun",
        jacredUrl: "http://127.0.0.1:9117",
        prowlarrUrl: "http://127.0.0.1:9696",
        prowlarrApiKey: "pr-key",
        streamFilterMode: "all",
        preferredQuality: "1080p",
      },
      { mediaId: "tt1234567", type: "movie", title: "Movie", originalTitle: "Movie", year: "2024" }
    );

    assert.strictEqual(res.errors.length, 0);
    assert.strictEqual(res.streams.length, 2); // JacRed + Prowlarr deduped into 1!
    assert.strictEqual(res.streams[0].infoHash, expectedFromB32);
    assert.strictEqual(res.streams[0].cachedOnTorBox, true);
    assert.strictEqual(res.streams[0].isRussianAudio, true);
    assert.strictEqual(res.streams[0].seeders, 110);
    // Ensure NO direct playable URL is ever returned by indexers
    res.streams.forEach((s) => assert.strictEqual(s.url, undefined));
  });

  // 8. UTF-16 surrogate pair safety for Torrentio emoji titles
  await test("torbox & indexers: emoji titles crossing index 120 and lone surrogates do not throw URIError", async () => {
    const hash = "a".repeat(40);
    const emojiEdgeTitle = "a".repeat(119) + "🇷🇺🇬🇧👤💾⚙️\uD83D";
    const magnet = torbox.buildMagnetFromHash(hash, emojiEdgeTitle);
    assert.ok(magnet.startsWith("magnet:?xt=urn:btih:" + hash + "&dn="));
    // Decoding dn must succeed cleanly without URIError
    const dn = decodeURIComponent(magnet.split("&dn=")[1]);
    assert.ok(dn.length > 0);

    const streams = await indexers.searchTorrentio(
      async () => ({
        statusCode: 200,
        data: {
          streams: [
            { name: "Torrentio\n1080p", title: "a".repeat(110) + "🇷🇺👤 45 💾 2.5 GB ⚙️ RuTracker", infoHash: hash },
          ],
        },
      }),
      { torrentioUrl: "https://torrentio.strem.fun" },
      { mediaId: "tt0944947", type: "series", season: 1, episode: 1 }
    );
    assert.strictEqual(streams.length, 1);
    assert.strictEqual(streams[0].infoHash, hash);
  });

  // 9. Structured release display formatter
  await test("russian-scorer: formatReleaseDisplay extracts clean quality, dub studio, tracker, and cleans raw stats", () => {
    const d1 = scorer.formatReleaseDisplay({
      title: "Torrentio 2160p Мстители (2026) 2160p WEB-DL HEVC Dolby Vision Дубляж Red Head Sound 5.1 👤 142 💾 14.5 GB ⚙️ RuTracker",
      tracker: "⚙️ RuTracker",
      sourceIndexer: "torrentio",
      sizeBytes: 15569256448,
    });
    assert.strictEqual(d1.qualityLabel, "4K");
    assert.strictEqual(d1.hdrLabel, "DV");
    assert.strictEqual(d1.sourceType, "WEB-DL");
    assert.strictEqual(d1.codecLabel, "HEVC");
    assert.strictEqual(d1.audioChannels, "5.1");
    assert.strictEqual(d1.voiceTitle, "Дубляж · Red Head Sound");
    assert.strictEqual(d1.voiceKind, "ru_dub");
    assert.strictEqual(d1.trackerClean, "RuTracker");
    assert.ok(!d1.cleanFileName.includes("👤"));
    assert.ok(!d1.cleanFileName.includes("⚙️"));

    const d2 = scorer.formatReleaseDisplay({
      title: "Anime.S01E01.1080p.JAP.Rus.Sub.mkv",
      sourceIndexer: "jacred",
      tracker: "rutor",
    });
    assert.strictEqual(d2.qualityLabel, "1080p");
    assert.strictEqual(d2.voiceKind, "ru_sub");
    assert.strictEqual(d2.voiceTitle, "Только русские субтитры");
    assert.strictEqual(d2.trackerClean, "rutor");
  });

  // 9. English/Original classification & scoring vs foreign multi / subs
  await test("russian-scorer: unmarked English releases outrank non-EN foreign dubs and respect preferredLang", () => {
    const enCandidate = {
      title: "Inception.2010.1080p.BluRay.x264-YIFY",
      quality: "1080p",
      seeders: 120,
      cachedOnTorBox: true,
    };
    const frCandidate = {
      title: "Inception.2010.1080p.BluRay.MULTi.VF2.x264-FR",
      quality: "1080p",
      seeders: 120,
      cachedOnTorBox: true,
    };
    const ptCandidate = {
      title: "Inception.2010.1080p.Dublado.Dual.Audio.PT-BR",
      quality: "1080p",
      seeders: 120,
      cachedOnTorBox: true,
    };
    const subCandidate = {
      title: "Inception.2010.1080p.BluRay.Rus.Sub",
      quality: "1080p",
      seeders: 120,
      cachedOnTorBox: true,
    };
    const ruCandidate = {
      title: "Inception.2010.1080p.BluRay.MVO.LostFilm.Rus",
      quality: "1080p",
      seeders: 120,
      cachedOnTorBox: true,
    };

    const enScoreRuPref = scorer.scoreCandidate(enCandidate, { preferredLang: "ru" });
    const frScoreRuPref = scorer.scoreCandidate(frCandidate, { preferredLang: "ru" });
    const ptScoreRuPref = scorer.scoreCandidate(ptCandidate, { preferredLang: "ru" });
    const subScoreRuPref = scorer.scoreCandidate(subCandidate, { preferredLang: "ru" });
    const ruScoreRuPref = scorer.scoreCandidate(ruCandidate, { preferredLang: "ru" });

    assert.strictEqual(enScoreRuPref.analysis.category, "en_audio");
    assert.strictEqual(enScoreRuPref.isEnglishOrOriginal, true);
    assert.ok(enScoreRuPref.score > frScoreRuPref.score, "EN should beat French MULTi VF2");
    assert.ok(enScoreRuPref.score > ptScoreRuPref.score, "EN should beat Portuguese Dublado");
    assert.ok(enScoreRuPref.score > subScoreRuPref.score, "EN should beat Rus Sub only");
    assert.ok(ruScoreRuPref.score > enScoreRuPref.score, "RU dub should beat EN when preferredLang=ru");

    const enScoreEnPref = scorer.scoreCandidate(enCandidate, { preferredLang: "en" });
    const ruScoreEnPref = scorer.scoreCandidate(ruCandidate, { preferredLang: "en" });
    assert.ok(enScoreEnPref.score > ruScoreEnPref.score, "EN should beat RU dub when preferredLang=en");
  });

  // 10. Uncached RU must not block cached EN fallback in ru_only_fallback
  await test("russian-scorer: ru_only_fallback exposes cached English when Russian streams are uncached", () => {
    const candidates = [
      { title: "Movie.2024.1080p.WEB-DL.LostFilm.Rus", quality: "1080p", seeders: 40, cachedOnTorBox: false },
      { title: "Movie.2024.1080p.WEB-DL.x264-GROUP", quality: "1080p", seeders: 80, cachedOnTorBox: true },
    ];

    const fallbackRes = scorer.filterAndRankStreams(candidates, { streamFilterMode: "ru_only_fallback" });
    assert.strictEqual(fallbackRes.fallbackUsed, true);
    assert.strictEqual(fallbackRes.ruCachedCount, 0);
    assert.strictEqual(fallbackRes.enCount, 1);
    assert.strictEqual(fallbackRes.cachedCount, 1);
    assert.ok(fallbackRes.streams.some((s) => s.isEnglishOrOriginal && s.cachedOnTorBox));

    const strictRes = scorer.filterAndRankStreams(candidates, { streamFilterMode: "ru_only_strict" });
    assert.strictEqual(strictRes.streams.length, 1);
    assert.strictEqual(strictRes.streams[0].isRussianAudio, true);
  });

  // 11. Balanced TorBox cache check across >200 RU and EN candidates
  await test("indexers: searchAllIndexers balances TorBox checkCached hashes across RU and EN streams", async () => {
    const torrentioStreams = [];
    for (let i = 0; i < 150; i++) {
      torrentioStreams.push({
        name: "Torrentio\n1080p",
        title: "Show.S01E01.1080p.Rus.Dub." + i + " 👤 50 💾 2.0 GB ⚙️ RuTracker",
        infoHash: ("a" + i.toString(16).padStart(39, "0")).slice(0, 40),
      });
    }
    for (let j = 0; j < 100; j++) {
      torrentioStreams.push({
        name: "Torrentio\n1080p",
        title: "Show.S01E01.1080p.WEB-DL.x264-BTN." + j + " 👤 80 💾 1.8 GB ⚙️ TorrentGalaxy",
        infoHash: ("b" + j.toString(16).padStart(39, "0")).slice(0, 40),
      });
    }

    const checkedHashes = [];
    const mockHttpGet = async () => ({ statusCode: 200, data: { streams: torrentioStreams } });
    const mockTorbox = {
      checkCached: async (apiKey, hashes) => {
        hashes.forEach((h) => checkedHashes.push(h));
        const map = {};
        hashes.forEach((h) => {
          if (h.startsWith("b")) map[h] = { name: "cached" };
        });
        return map;
      },
    };

    const res = await indexers.searchAllIndexers(
      { httpGet: mockHttpGet, torboxClient: mockTorbox },
      { torboxApiKey: "tb-key", indexerMode: "torrentio", torrentioUrl: "https://torrentio.strem.fun", streamFilterMode: "ru_only_fallback" },
      { mediaId: "tt0944947", type: "series", season: 1, episode: 1 }
    );

    const checkedRu = checkedHashes.filter((h) => h.startsWith("a"));
    const checkedEn = checkedHashes.filter((h) => h.startsWith("b"));
    assert.strictEqual(res.errors.length, 0);
    assert.ok(checkedHashes.length <= 160, "checkCached batch capped at 160 hashes");
    assert.ok(checkedRu.length >= 60, "RU hashes included in TorBox checkCached");
    assert.ok(checkedEn.length >= 60, "EN hashes included in TorBox checkCached");
    assert.ok(res.enCount >= 100, "enCount reported");
    assert.ok(res.cachedCount >= 60, "cached EN streams discovered");
  });

  // 12. Prevent double-encoding (%7C options, raw colons in series ID, comma-separated checkCached hashes)
  await test("indexers & torbox: series URLs keep raw colons + %7C options, checkCached keeps commas", async () => {
    let seenTorrentioUrl = "";
    await indexers.searchTorrentio(
      async (url) => {
        seenTorrentioUrl = url;
        return { statusCode: 200, data: { streams: [] } };
      },
      { torrentioUrl: "https://torrentio.strem.fun", torrentioOptions: "sort=qualitysize|qualityfilter=cam,scr,unknown" },
      { mediaId: "tt2580046", type: "series", season: 7, episode: 1 }
    );
    assert.ok(seenTorrentioUrl.includes("%7C"), "options pipe should be %7C encoded");
    assert.ok(!seenTorrentioUrl.includes("|"), "options must not contain raw pipe");
    assert.ok(seenTorrentioUrl.endsWith("/stream/series/tt2580046:7:1.json"), "series ID should keep raw colons");
    assert.ok(!seenTorrentioUrl.includes("%3A") && !seenTorrentioUrl.includes("%3a"), "series ID must not contain %3A");

    let seenCheckCachedUrl = "";
    const tb = torbox.createTorBoxClient({
      httpGet: async (url) => {
        seenCheckCachedUrl = url;
        return { statusCode: 200, data: { success: true, data: {} } };
      },
      postMultipart: async () => ({ statusCode: 200, data: { success: true, data: {} } }),
    });
    const h1 = "1".repeat(40);
    const h2 = "2".repeat(40);
    await tb.checkCached("tb-key", [h1, h2]);
    assert.ok(seenCheckCachedUrl.includes("hash=" + h1 + "," + h2), "hashes should be comma-separated");
    assert.ok(!seenCheckCachedUrl.includes("%2C") && !seenCheckCachedUrl.includes("%2c"), "hashes query must not contain %2C");
  });

  // 13. Storage: dismissed recommendations, listAllProgress, and genres preservation
  await test("storage: dismissRecommendation, listAllProgress, and genres preservation", () => {
    let disk = "";
    const io = { readText: () => disk, writeText: (t) => { disk = t; } };
    const st = storage.createStore(io);
    st.load();
    st.saveProgress({
      mediaId: "tt1375666",
      type: "movie",
      title: "Inception",
      year: "2010",
      genres: ["Sci-Fi", "Thriller"],
      positionSec: 8800,
      durationSec: 8880,
      completed: true,
    });
    const allProg = st.listAllProgress();
    assert.strictEqual(allProg.length, 1);
    assert.deepStrictEqual(allProg[0].genres, ["Sci-Fi", "Thriller"]);

    st.dismissRecommendation({ id: "tt0816692", name: "Interstellar", type: "movie" });
    st.dismissRecommendation({ _tmdb: { media: "tv", id: 99999 }, name: "Hidden Show", type: "series" });
    const dis = st.listDismissed();
    assert.strictEqual(dis.length, 2);

    const reloaded = storage.createStore(io);
    assert.strictEqual(reloaded.listDismissed().length, 2);
    assert.strictEqual(reloaded.undismissRecommendation("tt0816692"), true);
    assert.strictEqual(reloaded.listDismissed().length, 1);
  });

  // 14. Recommendations engine: taste profile, TMDB multi-seed convergence & exclusions
  await test("recommendations: TMDB similarity prioritizes multi-seed overlap and excludes watched/dismissed", async () => {
    const profile = recommendations.buildTasteProfile({
      favorites: [{ mediaId: "tt1", type: "movie", title: "Fav Movie", tmdbId: 101, genres: ["Sci-Fi", "Drama"], year: "2020" }],
      progress: {
        tt2: { mediaId: "tt2", type: "movie", title: "Watched Movie", tmdbId: 102, genres: ["Sci-Fi", "Thriller"], year: "2021", completed: true, positionSec: 5000, durationSec: 5100 },
        tt3: { mediaId: "tt3", type: "movie", title: "Already Watched Rec", tmdbId: 201, genres: ["Sci-Fi"], year: "2019", positionSec: 400, durationSec: 5000 },
      },
      dismissed: [{ mediaId: "tt999", tmdbId: 202, type: "movie", title: "Dismissed Pick" }],
    });

    assert.strictEqual(profile.seeds[0].mediaId, "tt1");
    assert.ok(profile.excludeImdb["tt3"] && profile.excludeTmdb["movie:201"]);
    assert.ok(profile.excludeTmdb["movie:202"]);

    const engine = recommendations.createRecommendationEngine({
      httpGet: async (url) => {
        if (url.includes("/movie/101/recommendations")) {
          return {
            statusCode: 200,
            data: {
              results: [
                { id: 201, title: "Already Watched Rec", poster_path: "/p1.jpg", release_date: "2019-01-01", genre_ids: [878], vote_average: 8.1, popularity: 80 },
                { id: 301, title: "Single Seed Hit", poster_path: "/p2.jpg", release_date: "2022-05-01", genre_ids: [878], vote_average: 7.5, popularity: 70 },
                { id: 302, title: "Convergence Hit", poster_path: "/p3.jpg", release_date: "2023-01-01", genre_ids: [878, 18], vote_average: 8.2, popularity: 60 },
              ],
            },
          };
        }
        if (url.includes("/movie/102/recommendations")) {
          return {
            statusCode: 200,
            data: {
              results: [
                { id: 202, title: "Dismissed Pick", poster_path: "/p4.jpg", release_date: "2020-01-01", genre_ids: [878], vote_average: 7.9, popularity: 50 },
                { id: 302, title: "Convergence Hit", poster_path: "/p3.jpg", release_date: "2023-01-01", genre_ids: [878, 18], vote_average: 8.2, popularity: 60 },
                { id: 303, title: "Second Seed Pick", poster_path: "/p5.jpg", release_date: "2021-01-01", genre_ids: [53], vote_average: 7.3, popularity: 40 },
              ],
            },
          };
        }
        if (url.includes("/similar")) return { statusCode: 200, data: { results: [] } };
        if (url.includes("/discover/")) return { statusCode: 200, data: { results: [] } };
        return { statusCode: 200, data: {} };
      },
    });

    const out = await engine.generate({
      favorites: [{ mediaId: "tt1", type: "movie", title: "Fav Movie", tmdbId: 101, genres: ["Sci-Fi", "Drama"], year: "2020" }],
      progress: {
        tt2: { mediaId: "tt2", type: "movie", title: "Watched Movie", tmdbId: 102, genres: ["Sci-Fi", "Thriller"], year: "2021", completed: true, positionSec: 5000, durationSec: 5100 },
        tt3: { mediaId: "tt3", type: "movie", title: "Already Watched Rec", tmdbId: 201, genres: ["Sci-Fi"], year: "2019", positionSec: 400, durationSec: 5000 },
      },
      dismissed: [{ mediaId: "tt999", tmdbId: 202, type: "movie", title: "Dismissed Pick" }],
    }, { tmdbApiKey: "fake-v3-key" });

    assert.strictEqual(out.hasTasteData, true);
    assert.strictEqual(out.source, "tmdb");
    const ids = out.forYou.map((x) => x._tmdb && x._tmdb.id);
    assert.strictEqual(ids.includes(201), false, "watched item must be excluded");
    assert.strictEqual(ids.includes(202), false, "dismissed item must be excluded");
    assert.strictEqual(ids[0], 302, "multi-seed convergence item should rank #1");
    assert.ok(out.forYou[0].reason.includes("Fav Movie") && out.forYou[0].reason.includes("Watched Movie"));
  });

  // 15. Recommendations engine: Cinemeta fallback & empty taste data
  await test("recommendations: Cinemeta fallback ranks by genre overlap and handles empty history", async () => {
    const engine = recommendations.createRecommendationEngine({
      httpGet: async (url) => {
        if (url.includes("/meta/series/tt100.json")) {
          return { statusCode: 200, data: { meta: { id: "tt100", name: "Dark", genres: ["Mystery", "Sci-Fi"] } } };
        }
        if (url.includes("/catalog/series/")) {
          return {
            statusCode: 200,
            data: {
              metas: [
                { id: "tt100", type: "series", name: "Dark", poster: "https://ex/1.jpg", imdbRating: "8.7", genres: ["Mystery", "Sci-Fi"] },
                { id: "tt101", type: "series", name: "1899", poster: "https://ex/2.jpg", imdbRating: "7.3", genres: ["Mystery", "Sci-Fi"] },
                { id: "tt102", type: "series", name: "Generic Show", poster: "https://ex/3.jpg", imdbRating: "7.0", genres: ["Mystery"] },
              ],
            },
          };
        }
        return { statusCode: 200, data: { metas: [] } };
      },
    });

    const empty = await engine.generate({}, {});
    assert.strictEqual(empty.hasTasteData, false);
    assert.strictEqual(empty.forYou.length, 0);

    const cine = await engine.generate({
      favorites: [{ mediaId: "tt100", type: "series", title: "Dark" }],
    }, { cinemetaUrl: "https://v3-cinemeta.strem.io" });

    assert.strictEqual(cine.hasTasteData, true);
    assert.strictEqual(cine.source, "cinemeta");
    assert.strictEqual(cine.forYou.some((x) => x.id === "tt100"), false, "seed itself must be excluded");
    assert.strictEqual(cine.forYou[0].id, "tt101", "2-genre match should outrank 1-genre match");
  });

  // 16. Storage: poster/year preservation during periodic updates & patchProgressMeta
  await test("storage: preserves poster/year on empty updates, inherits from lists, and patchProgressMeta backfills", () => {
    let disk = "";
    const io = { readText: () => disk, writeText: (t) => { disk = t; } };
    const st = storage.createStore(io);
    st.load();

    // Preserves previously saved poster & year when periodic progress update passes empty strings
    st.saveProgress({
      mediaId: "tt22084616",
      type: "movie",
      title: "Spider-Man: Brand New Day",
      poster: "https://images.metahub.space/poster/small/tt22084616/img",
      year: "2026",
      positionSec: 100,
      durationSec: 8700,
      updatedAt: 1000,
    });
    const afterEmptyUpdate = st.saveProgress({
      mediaId: "tt22084616",
      type: "movie",
      title: "Spider-Man: Brand New Day",
      poster: "",
      year: "",
      positionSec: 1854,
      durationSec: 8700,
      updatedAt: 2000,
    });
    assert.strictEqual(afterEmptyUpdate.poster, "https://images.metahub.space/poster/small/tt22084616/img");
    assert.strictEqual(afterEmptyUpdate.year, "2026");

    // Inherits poster/year/genres from watchLater/favorites if progress save omits them
    st.toggleWatchLater({
      mediaId: "tt7631058",
      type: "series",
      title: "The Rings of Power",
      poster: "https://image.tmdb.org/t/p/w342/bMXWXKM9ydUmMTNvDnYo9QtCBRt.jpg",
      year: "2022",
      genres: ["Sci-Fi & Fantasy"],
    });
    const inherited = st.saveProgress({
      mediaId: "tt7631058",
      type: "series",
      title: "The Rings of Power",
      poster: "",
      year: "",
      season: 1,
      episode: 1,
      positionSec: 300,
      durationSec: 3600,
      updatedAt: 3000,
    });
    assert.strictEqual(inherited.poster, "https://image.tmdb.org/t/p/w342/bMXWXKM9ydUmMTNvDnYo9QtCBRt.jpg");
    assert.strictEqual(inherited.year, "2022");
    assert.deepStrictEqual(inherited.genres, ["Sci-Fi & Fantasy"]);

    // patchProgressMeta backfills missing metadata without altering positionSec or updatedAt
    st.saveProgress({
      mediaId: "tt12324366",
      type: "series",
      title: "Percy Jackson and the Olympians",
      poster: "",
      year: "",
      season: 1,
      episode: 1,
      positionSec: 1090,
      durationSec: 2241,
      updatedAt: 4000,
    });
    const patched = st.patchProgressMeta("tt12324366", {
      poster: "https://images.metahub.space/poster/small/tt12324366/img",
      year: "2023",
      genres: ["Adventure", "Fantasy"],
    });
    assert.strictEqual(patched.poster, "https://images.metahub.space/poster/small/tt12324366/img");
    assert.strictEqual(patched.year, "2023");
    assert.deepStrictEqual(patched.genres, ["Adventure", "Fantasy"]);
    assert.strictEqual(patched.positionSec, 1090, "positionSec must remain unchanged");
    assert.strictEqual(patched.updatedAt, 4000, "updatedAt must remain unchanged");
    assert.strictEqual(st.patchProgressMeta("tt12324366", { poster: "https://other/x.jpg" }), null, "non-empty field not overwritten unless force=true");
  });

  if (!process.exitCode) {
    console.log("\nAll " + passed + " test suites passed!");
  }
}

run();
