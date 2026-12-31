# Nuvio Audio Bridge

A local Nuvio plugin and a small local server that put **the video from one provider together with audio tracks from your other providers**. You choose the video provider, and you choose the language each provider gives. Nuvio then shows one merged stream with an audio menu (for example: English, Portuguese, Spanish).

## Install in Nuvio (plugin)

Paste this link in **Nuvio → Settings → Plugins → Add repository**, then install **Audio Bridge**:

```text
https://raw.githubusercontent.com/Poe1924/nuvio-audio-bridge/main/manifest.json
```

The gear is **not** on the repository card. In **Nuvio → Settings → Media**, scroll down below the repository list to **Providers**, then tap the **gear icon** on **Audio Bridge**.

> The plugin is only the client. Start Audio Bridge on your PC first (see below). The merge runs only on your PC with ffmpeg.

## Windows one-click package (no setup)

Download **`nuvio-audio-bridge-windows.zip`** from [GitHub Releases](https://github.com/Poe1924/nuvio-audio-bridge/releases/latest). It includes Node.js, ffmpeg and ffprobe.

1. Unzip the ZIP.
2. Run **`Start Audio Bridge.bat`**.
3. A console window opens. Your browser opens `http://127.0.0.1:8787/configure`.
4. Keep the console window open while you watch. Close it to stop.

All settings and the merge stay on your PC. Only your own addon and plugin links are contacted.

You can also install the **local addon** instead. In **Nuvio → Addons → Add addon**, paste:

```text
http://<server-ip>:8787/manifest.json
```

Use `127.0.0.1` when Nuvio runs on the same device as the server. Use the computer's LAN IP (for example `192.168.1.20`) when Nuvio runs on a TV or phone. **Audio Bridge (Local)** has a **Config button** in Nuvio that opens the setup page.

## What you need

- [Node.js](https://nodejs.org/) 18 or newer (no `npm install` is needed for the basic server).
- `ffmpeg` and `ffprobe` in your `PATH`, or set `FFMPEG_PATH` and `FFPROBE_PATH`.
  - Use a recent ffmpeg build. Some old or static builds crash when they read HLS (`.m3u8`) input.
  - Optional: `npm install` adds `cheerio` and `crypto-js` for Nuvio plugin providers that need them.

## 1. Start the server

Download this repository (green **Code** button → **Download ZIP**) or clone it. Then run:

```bash
node server.js
```

Or:

```bash
npm start
```

The server listens on port `8787` and prints these links:

```text
Config page:  http://127.0.0.1:8787/configure
Addon link:   http://127.0.0.1:8787/manifest.json
```

Keep the server running while you watch. Stop it with `Ctrl+C`.

Useful environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Port of the local server |
| `HOST` | `0.0.0.0` | Listen address (needed for devices on your LAN) |
| `FFMPEG_PATH` | `ffmpeg` | Path to the ffmpeg program |
| `FFPROBE_PATH` | `ffprobe` | Path to the ffprobe program |
| `NAB_CONFIG_PATH` | `./config.json` | Where the settings are saved |
| `NAB_DATA_DIR` | `./data` | Where the temporary HLS merge files go |
| `NAB_OPEN_BROWSER` | off | Set to `1` to open the setup page in a browser on start |

## 2. Configure it

Open the config page: `http://127.0.0.1:8787/configure`

1. **Addon and plugin links** — paste the manifest links of your addons and Nuvio plugins, one per line. Click **Scan sources**.
   - Stremio/Nuvio addon manifests work (the bridge fetches `/stream/...` from them).
   - Nuvio plugin manifests work (the bridge runs their provider JavaScript in a sandbox).
2. **Video provider** — choose the provider that gives the video stream. The bridge takes its best quality stream and copies the video without re-encoding.
3. **Audio language for each provider** — choose a language for each provider (for example `pt-BR` for your Portuguese dub addon, `es` for Spanish). Use **Auto-detect** to read the language from the stream title, or **Not used for audio** to skip it. Providers that are mapped to the same language are skipped after the first one. Up to 6 audio tracks are merged.
4. **TMDB API key (optional)** — the Nuvio plugin sends Nuvio's own TMDB key. Add a key here only if you use the local addon and your links include Nuvio plugins.
5. Click **Save settings**.

The same settings can also be typed in the Nuvio plugin **gear (config) button**:

| Field | What to put |
| --- | --- |
| **Bridge URL** | `http://127.0.0.1:8787`, or `http://<server-ip>:8787` when Nuvio is on another device |
| **Addon / plugin links** | The links, separated with commas (optional; empty uses the config page settings) |
| **Video provider** | Provider name, for example `Torrentio` or `MyPlugin / MyProvider` (optional) |
| **Provider languages** | `Provider A=pt-BR, Provider B=es` (optional) |
| **Import share code** | Paste an exported `NAB1:...` text to replace all settings |

## 3. Export and share

On the config page, click **Export (copy share text)**. The page copies one text that contains **all settings and provider links** (sources, video provider, language map, TMDB key):

```text
NAB1:eyJ2IjoxLCJzb3VyY2VzIjpbImh0dHBzOi8vLi4uIl0s...
```

Give that text to another person. They can:

- paste it into the Nuvio plugin **Import share code** field, or
- paste it into the **Import a share text** box on their config page and click **Import and save**.

The share text can contain private addon links and tokens. Share it only with people you trust.

## How it works

1. The Nuvio plugin `providers/audio-bridge.js` runs on your device. It sends the title ID and settings to the local server (`POST /api/resolve`).
2. The server reads the manifests of all configured addon and plugin links and collects their streams.
3. It picks the best stream of the **video provider** (probed with `ffprobe` to check that it has a video track).
4. For each provider with a language, it picks one audio stream (probed with `ffprobe` to check that it has an audio track).
5. It starts `ffmpeg`:
   - video: copied (`-c:v copy`), no quality loss,
   - audio: one track per language, converted to AAC 192 kbps stereo,
   - output: local HLS files (`stream_0.m3u8` video, `stream_1..N.m3u8` audio, `.ts` segments).
6. The plugin returns one stream: `http://<bridge>/merge/<job>/master.m3u8`. The master playlist has one audio group with all languages. Nuvio's audio menu shows entries like **Portuguese (Brazil) - DublaPT**.
7. Merge jobs stop after they finish or after 20 minutes without use, and their temporary files are deleted.

If no audio provider is mapped (or ffmpeg/ffprobe is missing), the bridge still returns the chosen video stream directly, so playback works without a merge. If the chosen video provider gives no playable video for a title, the bridge tries the next best provider and adds a warning.

## Troubleshooting

- **The gear icon is not on the repository card** — scroll down in **Nuvio → Settings → Media** to the **Providers** section. The gear is on the **Audio Bridge** provider card there.
- **The plugin test shows 0 streams** — check that the server is running (`http://127.0.0.1:8787/api/status` in a browser). Check the **Bridge URL** in the plugin settings. On a phone or TV, use the computer's LAN IP, not `127.0.0.1`.
- **`ffmpeg or ffprobe missing`** — use the Windows ZIP package (it includes ffmpeg), or install ffmpeg (it includes ffprobe), or set `FFMPEG_PATH` and `FFPROBE_PATH` and start the server again.
- **"Merge failed"** or a black video — run the server in a terminal and read the warnings. Often the provider stream expired or needs a header it does not send. Try another stream or another video provider.
- **A provider's language is not detected** — set its language in the config page instead of **Auto-detect**. Type the exact provider name shown in the list. For a Nuvio plugin provider the name is `<plugin name> / <scraper name>`.
- **First play takes a few seconds** — ffmpeg must write the first HLS segment before Nuvio can start. Later plays are faster.
- **Nuvio on another device cannot connect** — both devices must be on the same network. Allow port 8787 in the computer firewall (private network only).
- **Nuvio plugin test fails on a provider that needs `cheerio` or `crypto-js`** — run `npm install` in the project folder, then restart the server.

## Security

- The server has no password. Run it only on your own device or trusted home network. Do not expose port 8787 to the internet.
- The config page and API are open to anyone who can reach the port.
- Nuvio plugin providers run in a Node `vm` context with a small `require` allow-list (`cheerio`, `crypto-js`). Install only plugin links you trust.
- The share code is not encrypted. It contains your addon links, which can include private tokens.

## Tests

```bash
npm test
```

The test suite builds small real HLS and audio files with ffmpeg, starts a fake addon/plugin/TMDB server, loads `providers/audio-bridge.js` in a Nuvio-style runtime, runs a full merge, and checks with `ffprobe` that the merged HLS has one video track and the expected AAC audio tracks with language tags.

If the ffmpeg in your `PATH` is broken for HLS input, point the tests to a good build:

```bash
FFMPEG_PATH=/path/to/ffmpeg FFPROBE_PATH=/path/to/ffprobe npm test
```

## Files

```text
manifest.json               Nuvio plugin manifest (the link you paste in Nuvio → Plugins)
providers/audio-bridge.js   Nuvio plugin provider: settings layout + calls the local server
server.js                   Local server: config page, addon endpoints, API, HLS files
src/bridge.js               Resolve pipeline: collect streams, pick video + audio, start merge
src/sources.js              Probe addon/plugin manifests and fetch their streams
src/plugin-runner.js        Sandbox that runs Nuvio plugin provider JavaScript
src/merge.js                ffmpeg/ffprobe merge manager
src/config.js               Config model, languages, Export/Import share codes
src/tmdb.js                 TMDB ID conversion (TMDB number <-> IMDb ID)
src/language-detect.js      Language hints from stream titles
public/configure.html       Config page with the Export button
test/                       Tests and fixtures
```

## License

MIT
