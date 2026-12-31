#!/usr/bin/env node
'use strict';

/**
 * Nuvio Audio Bridge - local server.
 *
 *   node server.js
 *
 * Serves:
 *   /configure            config page (add links, choose video provider, languages, Export button)
 *   /manifest.json        Stremio/Nuvio addon manifest (Config button in Nuvio opens /configure)
 *   /stream/:type/:id.json  addon stream endpoint (merged local HLS stream)
 *   /api/*                config, probe, export, import, resolve
 *   /merge/:job/:file     local HLS output from ffmpeg
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { Bridge } = require('./src/bridge');
const { normalizeConfig, encodeShareCode, decodeShareCode, LANGUAGES } = require('./src/config');
const { HttpError } = require('./src/util');
const pkg = require('./package.json');

const ROOT = __dirname;
const PLUGIN_INSTALL_URL =
  process.env.NAB_PLUGIN_URL || 'https://raw.githubusercontent.com/Poe1924/nuvio-audio-bridge/main/manifest.json';
const WINDOWS_DOWNLOAD_URL =
  process.env.NAB_WINDOWS_URL || 'https://github.com/Poe1924/nuvio-audio-bridge/releases/latest';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function openBrowser(url) {
  try {
    const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    if (child && child.unref) child.unref();
  } catch (error) {
    /* the URL is printed in the terminal anyway */
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, contentType) {
  const body = String(text == null ? '' : text);
  res.writeHead(status, {
    'Content-Type': contentType || 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (error) => reject(error));
  });
}

async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch (error) {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

function originFor(req, fallbackPort) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:' + fallbackPort).split(',')[0].trim();
  return proto + '://' + host;
}

function lanAddresses() {
  const out = [];
  try {
    const interfaces = os.networkInterfaces();
    for (const list of Object.values(interfaces)) {
      for (const item of list || []) {
        if (!item || item.internal) continue;
        if (item.family === 'IPv4' || item.family === 4) {
          if (!out.includes(item.address)) out.push(item.address);
        }
      }
    }
  } catch (error) {
    /* ignore */
  }
  return out;
}

function addonManifest(origin) {
  return {
    id: 'org.poe1924.nuvio-audio-bridge',
    version: pkg.version,
    name: 'Audio Bridge (Local)',
    description:
      'Merges audio tracks from your addons and plugins into the video stream of the provider you choose. Runs on your local network. Use the config button to open the setup page.',
    logo: origin + '/logo.svg',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

function addonStreamItem(stream, origin) {
  const item = {
    name: stream.name || 'Audio Bridge',
    title: stream.title || stream.name || 'Audio Bridge',
    description: stream.description || stream.title || stream.name || '',
  };
  const url = String(stream.url || '');
  item.url = /^https?:\/\//i.test(url) ? url : origin + (url.startsWith('/') ? url : '/' + url);
  if (stream.headers && typeof stream.headers === 'object' && Object.keys(stream.headers).length) {
    item.behaviorHints = { proxyHeaders: { request: stream.headers } };
  }
  return item;
}

function createServer(options = {}) {
  const bridge = options.bridge || new Bridge({ rootDir: ROOT });
  const publicDir = options.publicDir || path.join(ROOT, 'public');
  const pluginInstallUrl = options.pluginInstallUrl || PLUGIN_INSTALL_URL;

  const server = http.createServer(async (req, res) => {
    // CORS for local/LAN players and pages.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const currentPort = server.address() && typeof server.address() === 'object' ? server.address().port : 8787;
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (error) {
      sendJson(res, 400, { ok: false, error: 'Bad request URL.' });
      return;
    }
    const pathname = url.pathname;
    const origin = originFor(req, currentPort);

    try {
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(302, { Location: '/configure' });
        res.end();
        return;
      }

      if (req.method === 'GET' && (pathname === '/configure' || pathname === '/configure/')) {
        const html = await fs.promises.readFile(path.join(publicDir, 'configure.html'));
        sendText(res, 200, html, 'text/html; charset=utf-8');
        return;
      }

      if (req.method === 'GET' && pathname === '/logo.svg') {
        const svg = await fs.promises.readFile(path.join(publicDir, 'logo.svg'));
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
        res.end(svg);
        return;
      }

      if (req.method === 'GET' && pathname === '/manifest.json') {
        sendJson(res, 200, addonManifest(origin));
        return;
      }

      const streamMatch = pathname.match(/^\/stream\/(movie|series|tv)\/(.+)\.json$/i);
      if (req.method === 'GET' && streamMatch) {
        const mediaType = streamMatch[1].toLowerCase();
        let id;
        try {
          id = decodeURIComponent(streamMatch[2]);
        } catch (error) {
          throw new HttpError(400, 'Bad stream ID.');
        }
        const result = await bridge.resolve({ id, mediaType });
        sendJson(res, 200, { streams: (result.streams || []).map((stream) => addonStreamItem(stream, origin)) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const local = 'http://127.0.0.1:' + currentPort;
        const lan = lanAddresses().map((ip) => 'http://' + ip + ':' + currentPort);
        sendJson(res, 200, {
          ok: true,
          version: pkg.version,
          pluginInstallUrl,
          windowsDownloadUrl: WINDOWS_DOWNLOAD_URL,
          languages: LANGUAGES,
          ffmpeg: bridge.mergeManager.ffmpegAvailable(),
          ffprobe: bridge.mergeManager.ffprobeAvailable(),
          ffmpegPath: bridge.ffmpegPath,
          ffprobePath: bridge.ffprobePath,
          urls: {
            local,
            lan,
            configureLocal: local + '/configure',
            configureLan: lan.map((base) => base + '/configure'),
            addonLocal: local + '/manifest.json',
            addonLan: lan.map((base) => base + '/manifest.json'),
          },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, { ok: true, config: bridge.config });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const saved = bridge.saveConfig(body.config && typeof body.config === 'object' ? body.config : body);
        sendJson(res, 200, { ok: true, config: saved });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/probe') {
        const body = await readJsonBody(req);
        const sources = Array.isArray(body.sources) ? body.sources : [];
        const catalog = await bridge.probeCatalog(sources);
        sendJson(res, 200, { ok: true, sources: catalog.sources, providers: catalog.providers });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/export') {
        const body = await readJsonBody(req);
        const config = normalizeConfig(body.config && typeof body.config === 'object' ? body.config : bridge.config);
        sendJson(res, 200, { ok: true, code: encodeShareCode(config) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/import') {
        const body = await readJsonBody(req);
        let config;
        try {
          config = decodeShareCode(body.code);
        } catch (error) {
          throw new HttpError(400, error.message || 'Share code is not valid.');
        }
        const saved = bridge.saveConfig(config);
        sendJson(res, 200, { ok: true, config: saved });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/resolve') {
        const body = await readJsonBody(req);
        const result = await bridge.resolve(body);
        sendJson(res, 200, { ok: true, streams: result.streams, debug: result.debug });
        return;
      }

      const mergeMatch = pathname.match(/^\/merge\/([A-Za-z0-9]+)\/([A-Za-z0-9_.-]+)$/);
      if (req.method === 'GET' && mergeMatch) {
        try {
          const out = await bridge.mergeManager.handleFile(mergeMatch[1], mergeMatch[2]);
          if (out.body != null) {
            sendText(res, 200, out.body, out.contentType);
            return;
          }
          const stat = await fs.promises.stat(out.filePath);
          res.writeHead(200, {
            'Content-Type': out.contentType,
            'Content-Length': stat.size,
            'Cache-Control': out.cacheControl || 'no-store',
          });
          fs.createReadStream(out.filePath).pipe(res);
          return;
        } catch (error) {
          const status = error instanceof HttpError ? error.status : 500;
          sendText(res, status, error.message || 'Merge error');
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error && error.message ? error.message : String(error);
      if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
      else res.end();
    }
  });

  server.bridge = bridge;
  return server;
}

function printBanner(port) {
  const local = 'http://127.0.0.1:' + port;
  const lan = lanAddresses().map((ip) => 'http://' + ip + ':' + port);
  console.log('');
  console.log('Nuvio Audio Bridge v' + pkg.version + ' is running.');
  console.log('');
  console.log('  Config page (add links, video provider, languages, Export):');
  console.log('    ' + local + '/configure');
  for (const base of lan) console.log('    ' + base + '/configure');
  console.log('');
  console.log('  Addon link for Nuvio (Config button opens the page above):');
  console.log('    ' + local + '/manifest.json');
  for (const base of lan) console.log('    ' + base + '/manifest.json');
  console.log('');
  console.log('  Nuvio plugin install link (paste in Nuvio > Settings > Plugins):');
  console.log('    ' + PLUGIN_INSTALL_URL);
  console.log('');
  console.log('  Windows one-click package (Node.js and ffmpeg included):');
  console.log('    ' + WINDOWS_DOWNLOAD_URL);
  console.log('');
  const bridge = createServerBridgeStatus();
  console.log('  ffmpeg: ' + (bridge.ffmpeg ? 'found' : 'NOT FOUND') + '   ffprobe: ' + (bridge.ffprobe ? 'found' : 'NOT FOUND'));
  if (!bridge.ffmpeg || !bridge.ffprobe) {
    console.log('  Install ffmpeg (which includes ffprobe), or set FFMPEG_PATH and FFPROBE_PATH.');
  }
  console.log('  Keep this window open while you watch. Press Ctrl+C to stop.');
  console.log('');
}

let activeBridge = null;
function createServerBridgeStatus() {
  if (!activeBridge) return { ffmpeg: false, ffprobe: false };
  return { ffmpeg: activeBridge.mergeManager.ffmpegAvailable(), ffprobe: activeBridge.mergeManager.ffprobeAvailable() };
}

if (require.main === module) {
  const port = Number(process.env.PORT || process.env.NAB_PORT || 8787);
  const host = process.env.HOST || process.env.NAB_HOST || '0.0.0.0';
  const server = createServer();
  activeBridge = server.bridge;
  server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE') {
      console.error('Port ' + port + ' is already in use. Stop the other program or start with: PORT=8788 node server.js');
    } else {
      console.error('Server error: ' + (error && error.message ? error.message : String(error)));
    }
    process.exit(1);
  });
  server.listen(port, host, () => {
    printBanner(port);
    if (process.env.NAB_OPEN_BROWSER === '1' || process.env.NAB_OPEN_BROWSER === 'true') {
      openBrowser('http://127.0.0.1:' + port + '/configure');
    }
  });
  const shutdown = () => {
    try {
      server.bridge.mergeManager.destroy();
    } catch (error) {
      /* ignore */
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer, addonManifest, addonStreamItem, openBrowser };
