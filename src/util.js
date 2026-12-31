'use strict';

const DEFAULT_UA = 'NuvioAudioBridge/1.0';

function normalizeMediaType(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (v === 'tv' || v === 'series' || v === 'show' || v === 'tvshow') return 'series';
  return 'movie';
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { redirect: 'follow', ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, options = {}, timeoutMs = 12000) {
  const headers = Object.assign({ 'User-Agent': DEFAULT_UA }, options.headers || {});
  const res = await fetchWithTimeout(url, Object.assign({}, options, { headers }), timeoutMs);
  if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
  return await res.text();
}

async function fetchJson(url, options = {}, timeoutMs = 12000) {
  const headers = Object.assign({ Accept: 'application/json', 'User-Agent': DEFAULT_UA }, options.headers || {});
  const text = await fetchText(url, Object.assign({}, options, { headers }), timeoutMs);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error('Invalid JSON from ' + url);
  }
}

/** Split "https://host/path/manifest.json?token=1" into base URL and query. */
function manifestBase(manifestUrl) {
  const url = new URL(manifestUrl);
  const query = url.search || '';
  let pathname = url.pathname.replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
  return { base: url.origin + pathname, query, origin: url.origin };
}

function resolveProviderUrl(manifestUrl, filename) {
  const name = String(filename || '').trim();
  if (/^https?:\/\//i.test(name)) return name;
  return new URL(name.replace(/^\/+/, ''), manifestBase(manifestUrl).base + '/').toString();
}

function cleanHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input)) {
    const k = String(key || '').trim();
    if (!k) continue;
    if (/[\r\n]/.test(k)) continue;
    if (value == null) continue;
    const v = String(value).replace(/[\r\n]+/g, ' ').trim();
    if (v) out[k] = v;
  }
  return out;
}

function headerValue(headers, name) {
  const wanted = String(name || '').toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return '';
}

function headersKey(headers) {
  return Object.entries(headers || {})
    .map(([k, v]) => k.toLowerCase() + ':' + v)
    .sort()
    .join('|');
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(message || 'Timed out after ' + Math.round(ms / 1000) + 's'));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

module.exports = {
  DEFAULT_UA,
  normalizeMediaType,
  fetchWithTimeout,
  fetchText,
  fetchJson,
  manifestBase,
  resolveProviderUrl,
  cleanHeaders,
  headerValue,
  headersKey,
  withTimeout,
  HttpError,
};
