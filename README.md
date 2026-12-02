# Tokki Play

**Author:** Night Rabbit Lab  
**Based on:** [ContentPlay](https://github.com/Arnav12S/iina-contentplay) by **Arnav** (`Arnav12S`)

**Tokki Play** is an independent IINA plugin (`com.nightrabbitlab.tokkiplay`) designed to run cleanly side-by-side with the original `ContentPlay` plugin without sharing directories, playlists, hotkeys, or preferences.

## Key Features

- **Strict TorBox-Only Routing (Zero Direct P2P):** All streams and downloads are resolved exclusively via the TorBox API (`https://api.torbox.app`). Direct BitTorrent clients, `magnet:` playback, and direct tracker downloads are strictly disabled.
- **Multi-Indexer Search:** Supports **Torrentio** (metadata-only), **JacRed**, **Prowlarr**, or **Combined** mode, with deduplication by `infoHash` and TorBox cache checking.
- **2-Level Russian Audio Priority:**
  - **Level A (Stream Scoring & Filtering):** Prioritizes Russian dubs and studios (`LostFilm`, `HDRezka`, `Кубик в кубе`, `Jaskier`, `AniLibria`, `AniDUB`, `Студийная Банда`, `Red Head Sound`, `RHS`, `TVShows`, `ColdFilm`, `NewStudio`, `BaibaKo`, `AlexFilm`, `Дубляж`, `MVO`, `DVO`, `AVO`, `ПМ`, `ПД`, `RUS`/`RU`) while keeping subtitle-only releases (`Rus Sub` / `Subtitles`) strictly lower.
  - **Level B (`mpv` Track Switching):** Automatically forces the Russian audio track (`aid`) over container `default` flags in multi-track `.mkv` files, and remembers manual studio switches across episodes.
- **Favorites & Watch Later:** Persistent local lists (`favorites`, `watchLater`) accessible from catalog tiles, series pages, the player sidebar, and dedicated tabs.
- **Exact Progress & TorBox Source Resume:** Saves `season`, `episode`, `positionSec`, TorBox source (`torrentId`, `fileId`, `infoHash`, `sourceIndexer`), and preferred audio studio. Resuming requests a fresh TorBox HTTPS link for the exact saved source and seeks to the saved second.

## Installation (Coexists with ContentPlay)

### From GitHub inside IINA (Recommended — Auto-Updates Enabled)
1. Open IINA ▸ **Settings ▸ Plugins ▸ Get Plugins…** → **Install from GitHub**.
2. Paste `Nightrabbit25/iina-tokki-play` and install.
3. Restart IINA. IINA will automatically check `Nightrabbit25/iina-tokki-play` (`ghVersion` in `Info.json`) for future updates.

### From Package
Open `TokkiPlay.iinaplgz` with IINA (or **Settings ▸ Plugins ▸ Install Local Package…**) and restart IINA.

### Dev Link
```sh
"/Applications/IINA.app/Contents/MacOS/iina-plugin" link "/Users/zhora/.gemini/antigravity/scratch/iina-tokki-play"
```

### Building `.iinaplgz`
```sh
./pack.sh
```

## Default Shortcuts (Separated from ContentPlay)

- **Open Tokki Play:** `Ctrl+Alt+Meta+t`
- **Close Window:** `Ctrl+Alt+Meta+x`
- **Skip Recap / Intro / Next:** `Ctrl+Shift+Meta+s`
- **Cancel Auto-Skip / Dismiss:** `Ctrl+Shift+Meta+c`

## Credits

Original plugin architecture, Discover UI, Cinemeta/TMDB integration, IntroDB/chapter skip overlay, and paused info panel were created by **Arnav** in [`Arnav12S/iina-contentplay`](https://github.com/Arnav12S/iina-contentplay) (MIT License).
