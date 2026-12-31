'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Bridge } = require('../src/bridge');
const { createServer } = require('../server');
const { normalizeConfig, encodeShareCode, decodeShareCode } = require('../src/config');
const { generateMedia, startFixtureServer, loadNuvioProvider } = require('./helpers');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const ROOT = path.join(__dirname, '..');
const PLUGIN_FILE = path.join(ROOT, 'providers', 'audio-bridge.js');
const TMP_ROOT = path.join(__dirname, '.tmp', 'run-' + process.pid);
const MEDIA_ROOT = path.join(TMP_ROOT, 'media');

let fixture;
let server;
let bridge;
let bridgeBase;
let baseConfig;

function listen(app) {
  return new Promise((resolve) => {
    app.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + app.address().port));
  });
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function fullConfig() {
  return {
    sources: [
      fixture.base + '/addon-video/manifest.json',
      fixture.base + '/addon-pt/manifest.json',
      fixture.base + '/addon-es/manifest.json',
      fixture.base + '/plugin-fr/manifest.json',
    ],
    videoProvider: 'VideoPrime',
    languages: {
      DublaPT: 'pt-BR',
      CineES: 'es',
      'FrenchPlug / French Dub': 'fr',
    },
    tmdbApiKey: 'test-key',
  };
}

// Use async spawn (not spawnSync): the test server runs in this same process,
// so blocking the event loop would block the HTTP responses ffprobe needs.
function probeHls(url) {
  return new Promise((resolve) => {
    const child = spawn(
      FFPROBE,
      ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:stream_tags=language', '-of', 'json', url],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (error) {
        /* ignore */
      }
      resolve(null);
    }, 15000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(stdout || '{}');
        resolve(Array.isArray(parsed.streams) ? parsed.streams : null);
      } catch (error) {
        resolve(null);
      }
    });
  });
}

async function waitForHlsStreams(url, expectedCount, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await probeHls(url);
    if (last && last.length >= expectedCount) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return last;
}

before(async () => {
  fs.mkdirSync(MEDIA_ROOT, { recursive: true });
  generateMedia(FFMPEG, MEDIA_ROOT);
  fixture = await startFixtureServer(MEDIA_ROOT);
  bridge = new Bridge({
    rootDir: ROOT,
    dataDir: path.join(TMP_ROOT, 'data'),
    configPath: path.join(TMP_ROOT, 'config.json'),
    ffmpegPath: FFMPEG,
    ffprobePath: FFPROBE,
    tmdbBase: fixture.base + '/tmdb',
  });
  server = createServer({ bridge });
  bridgeBase = await listen(server);
  baseConfig = {
    sources: [fixture.base + '/addon-video/manifest.json'],
    videoProvider: 'VideoPrime',
    languages: {},
    tmdbApiKey: '',
  };
});

after(async () => {
  try {
    bridge.mergeManager.destroy();
  } catch (error) {
    /* ignore */
  }
  await new Promise((resolve) => server.close(resolve));
  await fixture.close();
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch (error) {
    /* ignore */
  }
});

test('share code round trip keeps every setting and provider link', () => {
  const config = normalizeConfig(fullConfig());
  const code = encodeShareCode(config);
  assert.match(code, /^NAB1:[A-Za-z0-9_-]+$/);
  const decoded = decodeShareCode(code);
  assert.deepEqual(decoded.sources, config.sources);
  assert.equal(decoded.videoProvider, config.videoProvider);
  assert.deepEqual(decoded.languages, config.languages);
  assert.equal(decoded.tmdbApiKey, 'test-key');
  assert.throws(() => decodeShareCode('NAB1:not-valid-data'), /not valid/);
  assert.throws(() => decodeShareCode(''), /empty/);
});

test('Nuvio plugin manifest and settings layout expose the config fields', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.scrapers) && manifest.scrapers.length === 1);
  const scraper = manifest.scrapers[0];
  assert.equal(scraper.hasSettings, true);
  assert.equal(scraper.filename, 'providers/audio-bridge.js');
  assert.ok(fs.existsSync(path.join(ROOT, scraper.filename)));

  const provider = loadNuvioProvider(PLUGIN_FILE, {}, {});
  const layout = await provider.onSettings();
  assert.ok(Array.isArray(layout));
  const keys = layout.filter((item) => item.type === 'text').map((item) => item.key);
  assert.deepEqual(Array.from(keys), ['bridgeUrl', 'sources', 'videoProvider', 'languages', 'shareCode']);
  assert.ok(layout.some((item) => item.type === 'info' && /Export/.test(item.label)));
  assert.ok(layout.some((item) => item.type === 'text' && item.key === 'bridgeUrl' && /127\.0\.0\.1:8787/.test(item.placeholder)));
});

test('plugin resolves one merged stream: video from VideoPrime, audio from PT + ES + FR', async () => {
  bridge.saveConfig(fullConfig());
  const provider = loadNuvioProvider(PLUGIN_FILE, { bridgeUrl: bridgeBase }, { tmdbApiKey: 'test-key' });
  const streams = await provider.getStreams('550', 'movie', undefined, undefined);
  assert.equal(streams.length, 1);
  const stream = streams[0];
  assert.equal(stream.provider, 'Audio Bridge');
  assert.match(stream.name, /pt-BR \+ es \+ fr/);
  assert.match(stream.title, /VideoPrime/);
  assert.ok(stream.url.startsWith(bridgeBase + '/merge/'));
  assert.ok(stream.url.endsWith('/master.m3u8'));

  const masterRes = await fetch(stream.url);
  assert.equal(masterRes.status, 200);
  const master = await masterRes.text();
  assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO/);
  assert.match(master, /LANGUAGE="pt-BR"/);
  assert.match(master, /LANGUAGE="es"/);
  assert.match(master, /LANGUAGE="fr"/);
  assert.match(master, /Portuguese \(Brazil\) - DublaPT/);
  assert.match(master, /Spanish - CineES/);
  assert.match(master, /French - French Dub/);
  assert.match(master, /stream_0\.m3u8/);
  assert.equal((master.match(/#EXT-X-STREAM-INF/g) || []).length, 1);

  // The video playlist is served after ffmpeg writes the first segment.
  const videoPlaylistRes = await fetch(new URL('stream_0.m3u8', stream.url));
  assert.equal(videoPlaylistRes.status, 200);
  const videoPlaylist = await videoPlaylistRes.text();
  assert.match(videoPlaylist, /#EXTM3U/);
  assert.match(videoPlaylist, /seg_0_00000\.ts/);

  // Real check with ffprobe: one video track and three AAC audio tracks with language tags.
  const probed = await waitForHlsStreams(stream.url, 4);
  assert.ok(probed && probed.length === 4, 'expected 4 streams in merged HLS, got ' + JSON.stringify(probed));
  const video = probed.filter((s) => s.codec_type === 'video');
  const audio = probed.filter((s) => s.codec_type === 'audio');
  assert.equal(video.length, 1);
  assert.equal(video[0].codec_name, 'h264');
  assert.equal(audio.length, 3);
  assert.deepEqual(
    audio.map((s) => s.tags && s.tags.language).sort(),
    ['es', 'fr', 'pt-BR'],
  );
  assert.ok(audio.every((s) => s.codec_name === 'aac'));

  // Wait for ffmpeg to finish the whole 10 second test clip, then check every playlist.
  const jobId = stream.url.split('/merge/')[1].split('/')[0];
  const job = bridge.mergeManager.jobs.get(jobId);
  assert.ok(job, 'merge job should exist');
  const exitDeadline = Date.now() + 20000;
  while (job.exitCode === null && Date.now() < exitDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(job.exitCode, 0, 'ffmpeg should exit cleanly: ' + (job.stderrTail || ''));
  for (let i = 0; i < 4; i += 1) {
    const playlistRes = await fetch(new URL('stream_' + i + '.m3u8', stream.url));
    assert.equal(playlistRes.status, 200);
    const playlist = await playlistRes.text();
    assert.match(playlist, /#EXT-X-ENDLIST/);
    const durations = [...playlist.matchAll(/#EXTINF:([0-9.]+)/g)].map((m) => Number(m[1]));
    const total = durations.reduce((sum, value) => sum + value, 0);
    assert.ok(total > 8 && total < 13, 'stream_' + i + ' should be about 10s, got ' + total);
  }

  // Headers from the video addon were sent to the video media (the fixture requires them).
  const videoMediaRequests = fixture.requests.filter((r) => r.path === '/media/video/index.m3u8');
  assert.ok(videoMediaRequests.length > 0);
  assert.ok(videoMediaRequests.some((r) => r.headers['x-test-auth'] === 'video-secret'));
});

test('plugin settings fields override the bridge config (links, video provider, languages)', async () => {
  bridge.saveConfig({});
  const provider = loadNuvioProvider(
    PLUGIN_FILE,
    {
      bridgeUrl: bridgeBase,
      sources: fixture.base + '/addon-video/manifest.json, ' + fixture.base + '/addon-pt/manifest.json',
      videoProvider: 'VideoPrime',
      languages: 'DublaPT=pt-BR',
    },
    { tmdbApiKey: 'test-key' },
  );
  const streams = await provider.getStreams('550', 'movie');
  assert.equal(streams.length, 1);
  assert.match(streams[0].name, /pt-BR/);
  assert.doesNotMatch(streams[0].name, /\bes\b/);
  const master = await (await fetch(streams[0].url)).text();
  assert.equal((master.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) || []).length, 1);
  assert.match(master, /LANGUAGE="pt-BR"/);
});

test('share code pasted in the plugin Import field replaces all settings', async () => {
  bridge.saveConfig({});
  const code = encodeShareCode(fullConfig());
  const provider = loadNuvioProvider(PLUGIN_FILE, { bridgeUrl: bridgeBase, shareCode: code }, { tmdbApiKey: 'test-key' });
  const streams = await provider.getStreams('550', 'movie');
  assert.equal(streams.length, 1);
  assert.match(streams[0].name, /pt-BR \+ es \+ fr/);
  const master = await (await fetch(streams[0].url)).text();
  assert.equal((master.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) || []).length, 3);
});

test('plugin works for a series ID (IMDb style with season and episode)', async () => {
  bridge.saveConfig(fullConfig());
  const provider = loadNuvioProvider(PLUGIN_FILE, { bridgeUrl: bridgeBase }, { tmdbApiKey: 'test-key' });
  const streams = await provider.getStreams('tt0944947:1:2', 'series', 1, 2);
  assert.equal(streams.length, 1);
  assert.match(streams[0].name, /pt-BR \+ es \+ fr/);
  const probed = await waitForHlsStreams(streams[0].url, 4);
  assert.ok(probed && probed.length === 4);
});

test('local addon: manifest has a config button, stream endpoint returns absolute local URL', async () => {
  bridge.saveConfig(fullConfig());
  const manifestRes = await requestJson(bridgeBase + '/manifest.json');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.data.behaviorHints.configurable, true);
  assert.ok(manifestRes.data.resources.includes('stream'));
  assert.ok(manifestRes.data.idPrefixes.includes('tt'));

  const movieRes = await requestJson(bridgeBase + '/stream/movie/tt0137523.json');
  assert.equal(movieRes.status, 200);
  assert.equal(movieRes.data.streams.length, 1);
  const stream = movieRes.data.streams[0];
  assert.ok(stream.url.startsWith(bridgeBase + '/merge/'));
  assert.ok(stream.url.endsWith('/master.m3u8'));
  assert.match(stream.name, /Audio Bridge/);
  const master = await (await fetch(stream.url)).text();
  assert.match(master, /LANGUAGE="pt-BR"/);

  const seriesRes = await requestJson(bridgeBase + '/stream/series/tt0944947%3A1%3A2.json');
  assert.equal(seriesRes.status, 200);
  assert.equal(seriesRes.data.streams.length, 1);
  assert.ok(seriesRes.data.streams[0].url.startsWith(bridgeBase + '/merge/'));
});

test('export/import API, config page, and status endpoint', async () => {
  const exportRes = await requestJson(bridgeBase + '/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: fullConfig() }),
  });
  assert.equal(exportRes.status, 200);
  assert.match(exportRes.data.code, /^NAB1:/);

  const importRes = await requestJson(bridgeBase + '/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: exportRes.data.code }),
  });
  assert.equal(importRes.status, 200);
  assert.deepEqual(importRes.data.config.sources, fullConfig().sources);
  assert.equal(importRes.data.config.videoProvider, 'VideoPrime');
  assert.deepEqual(importRes.data.config.languages, fullConfig().languages);

  const configRes = await requestJson(bridgeBase + '/api/config');
  assert.equal(configRes.data.config.videoProvider, 'VideoPrime');

  const badImport = await requestJson(bridgeBase + '/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'NAB1:bad' }),
  });
  assert.equal(badImport.status, 400);
  assert.equal(badImport.data.ok, false);

  const page = await fetch(bridgeBase + '/configure');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Export \(copy share text\)/);
  assert.match(html, /Import share code/);
  assert.match(html, /data-lang-provider/);

  const statusRes = await requestJson(bridgeBase + '/api/status');
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.ffmpeg, true);
  assert.equal(statusRes.data.ffprobe, true);
  assert.equal(statusRes.data.pluginInstallUrl, 'https://raw.githubusercontent.com/Poe1924/nuvio-audio-bridge/main/manifest.json');
  assert.ok(Array.isArray(statusRes.data.languages) && statusRes.data.languages.length > 20);
  assert.ok(statusRes.data.urls.addonLocal.endsWith('/manifest.json'));
});

test('raw fallback without audio mapping returns the video stream directly', async () => {
  bridge.saveConfig(baseConfig);
  const resolveRes = await requestJson(bridgeBase + '/api/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'tt0137523', mediaType: 'movie' }),
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.data.streams.length, 1);
  const stream = resolveRes.data.streams[0];
  assert.equal(stream.provider, 'Audio Bridge');
  assert.match(stream.name, /no merge/);
  assert.equal(stream.url, fixture.base + '/media/video/index.m3u8');
  assert.equal(stream.headers['X-Test-Auth'], 'video-secret');
  assert.equal(resolveRes.data.debug.video.provider, 'VideoPrime');
});

test('source URLs that are not manifests give a clear error from probe', async () => {
  const probeRes = await requestJson(bridgeBase + '/api/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [fixture.base + '/addon-video/manifest.json', fixture.base + '/missing.json'] }),
  });
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.data.providers.length, 1);
  assert.equal(probeRes.data.providers[0].key, 'VideoPrime');
  const failed = probeRes.data.sources.find((s) => !s.ok);
  assert.ok(failed && /404/.test(failed.error));
});
