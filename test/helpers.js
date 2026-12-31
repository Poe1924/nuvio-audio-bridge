'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const MIME = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
};

/** Generate small real media files with ffmpeg for the tests. */
function generateMedia(ffmpegPath, mediaRoot) {
  const videoDir = path.join(mediaRoot, 'video');
  const audioDir = path.join(mediaRoot, 'audio');
  fs.mkdirSync(videoDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });
  const quiet = { stdio: 'ignore' };
  execFileSync(
    ffmpegPath,
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-g', '50',
      '-f', 'hls', '-hls_time', '2',
      '-hls_segment_filename', path.join(videoDir, 'seg_%03d.ts'),
      path.join(videoDir, 'index.m3u8'),
    ],
    quiet,
  );
  const tones = { pt: 440, es: 660, fr: 880 };
  for (const [name, frequency] of Object.entries(tones)) {
    execFileSync(
      ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=' + frequency + ':duration=10',
        '-c:a', 'aac', '-b:a', '128k',
        path.join(audioDir, name + '.m4a'),
      ],
      quiet,
    );
  }
}

/**
 * Fake addon / plugin / TMDB server.
 * The video media requires the X-Test-Auth header so tests prove that
 * headers from stream behaviorHints.proxyHeaders are passed to ffprobe/ffmpeg.
 */
function startFixtureServer(mediaRoot) {
  const requests = [];
  let base = '';

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, base || 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    requests.push({ method: req.method, path: pathname, headers: req.headers });

    const send = (status, type, body, extraHeaders) => {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      res.writeHead(status, Object.assign({ 'Content-Type': type, 'Content-Length': buffer.length }, extraHeaders || {}));
      res.end(req.method === 'HEAD' ? undefined : buffer);
    };
    const json = (status, value) => send(status, 'application/json', JSON.stringify(value));
    const videoHeaders = { Referer: base + '/', 'X-Test-Auth': 'video-secret' };

    // ---- TMDB ----
    if (pathname.startsWith('/tmdb/')) {
      if (url.searchParams.get('api_key') !== 'test-key') {
        json(401, { status_message: 'Invalid API key' });
        return;
      }
      if (pathname === '/tmdb/movie/550/external_ids') return json(200, { imdb_id: 'tt0137523' });
      if (pathname === '/tmdb/tv/1399/external_ids') return json(200, { imdb_id: 'tt0944947' });
      if (pathname === '/tmdb/find/tt0137523') return json(200, { movie_results: [{ id: 550 }], tv_results: [{ id: 1399 }] });
      if (pathname === '/tmdb/find/tt0944947') return json(200, { movie_results: [{ id: 550 }], tv_results: [{ id: 1399 }] });
      return json(404, { status_message: 'Not found' });
    }

    // ---- Media files ----
    if (pathname.startsWith('/media/')) {
      if (pathname.startsWith('/media/video/') && req.headers['x-test-auth'] !== 'video-secret') {
        send(403, 'text/plain', 'Missing X-Test-Auth header');
        return;
      }
      const relative = pathname.slice('/media/'.length).split('/').filter((part) => part && part !== '.' && part !== '..').join('/');
      const filePath = path.join(mediaRoot, relative);
      if (!filePath.startsWith(mediaRoot) || !fs.existsSync(filePath)) {
        send(404, 'text/plain', 'Media not found');
        return;
      }
      const data = fs.readFileSync(filePath);
      send(200, MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', data, { 'Access-Control-Allow-Origin': '*' });
      return;
    }

    // ---- Addon manifests ----
    if (pathname === '/addon-video/manifest.json') {
      return json(200, {
        id: 'org.test.videoprime',
        version: '1.0.0',
        name: 'VideoPrime',
        description: 'Test addon with the best video streams.',
        resources: ['stream'],
        types: ['movie', 'series'],
        idPrefixes: ['tt'],
        catalogs: [],
      });
    }
    if (pathname === '/addon-pt/manifest.json') {
      return json(200, {
        id: 'org.test.dublapt',
        version: '1.0.0',
        name: 'DublaPT',
        description: 'Test addon with Portuguese audio.',
        resources: ['stream'],
        types: ['movie', 'series'],
        idPrefixes: ['tt'],
        catalogs: [],
      });
    }
    if (pathname === '/addon-es/manifest.json') {
      return json(200, {
        id: 'org.test.cinees',
        version: '1.0.0',
        name: 'CineES',
        description: 'Test addon with Spanish audio.',
        resources: ['stream'],
        types: ['movie', 'series'],
        idPrefixes: ['tt'],
        catalogs: [],
      });
    }

    // ---- Addon streams ----
    const streamMatch = pathname.match(/^\/addon-(video|pt|es)\/stream\/(movie|series)\/(.+)\.json$/);
    if (streamMatch) {
      const addon = streamMatch[1];
      if (addon === 'video') {
        return json(200, {
          streams: [
            {
              name: 'VideoPrime 720p',
              title: 'VideoPrime 720p stream',
              url: base + '/media/video/index.m3u8?quality=720',
              behaviorHints: { proxyHeaders: { request: videoHeaders } },
            },
            {
              name: 'VideoPrime 1080p',
              title: 'VideoPrime 1080p stream',
              url: base + '/media/video/index.m3u8',
              behaviorHints: { proxyHeaders: { request: videoHeaders } },
            },
          ],
        });
      }
      if (addon === 'pt') {
        return json(200, {
          streams: [
            {
              name: 'DublaPT',
              title: 'Dublado Português (Brasil) 1080p',
              url: base + '/media/audio/pt.m4a',
            },
          ],
        });
      }
      return json(200, {
        streams: [
          {
            name: 'CineES',
            title: 'Spanish audio 1080p',
            url: base + '/media/audio/es.m4a',
          },
        ],
      });
    }

    // ---- Nuvio plugin source ----
    if (pathname === '/plugin-fr/manifest.json') {
      return json(200, {
        name: 'FrenchPlug',
        version: '1.0.0',
        description: 'Test Nuvio plugin with a French audio provider.',
        author: 'tests',
        scrapers: [
          {
            id: 'fr-dub',
            name: 'French Dub',
            description: 'French audio',
            version: '1.0.0',
            author: 'tests',
            supportedTypes: ['movie', 'tv'],
            filename: 'providers/fr-dub.js',
            enabled: true,
            hasSettings: false,
            formats: ['m4a'],
            contentLanguage: ['fr'],
          },
        ],
      });
    }
    if (pathname === '/plugin-fr/providers/fr-dub.js') {
      const code = [
        'module.exports = {',
        '  getStreams: function (tmdbId, mediaType, season, episode) {',
        '    if (!tmdbId) return Promise.resolve([]);',
        '    return Promise.resolve([{',
        "      name: 'French Dub',",
        "      title: 'French audio 1080p',",
        "      url: '" + base + "/media/audio/fr.m4a',",
        "      language: 'fr',",
        "      provider: 'FrenchPlug'",
        '    }]);',
        '  }',
        '};',
      ].join('\n');
      return send(200, 'application/javascript', code);
    }

    json(404, { error: 'Not found: ' + pathname });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      base = 'http://127.0.0.1:' + address.port;
      resolve({ server, base, requests, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

/** Load the Nuvio plugin provider the same way the Nuvio runtime wraps it. */
function loadNuvioProvider(filePath, settings, extra) {
  const code = fs.readFileSync(filePath, 'utf8');
  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    fetch: (...args) => fetch(...args),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    atob: globalThis.atob.bind(globalThis),
    btoa: globalThis.btoa.bind(globalThis),
    SCRAPER_SETTINGS: settings || {},
    TMDB_API_KEY: (extra && extra.tmdbApiKey) || '',
    SCRAPER_ID: 'audio-bridge',
  };
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  const wrapped = 'var module = { exports: {} }; var exports = module.exports; (function(){\n' + code + '\n})(); module.exports;';
  return vm.runInContext(wrapped, context, { filename: filePath });
}

module.exports = { generateMedia, startFixtureServer, loadNuvioProvider };
