'use strict';

/**
 * TMDB ID helpers. Nuvio plugins receive a content ID that can be a TMDB
 * number ("550") or an IMDb ID ("tt0137523"). Stremio addons use IMDb IDs.
 * This module converts between the two when an API key is available.
 */

const DEFAULT_TMDB_BASE = 'https://api.themoviedb.org/3';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function parseVideoRef(id) {
  let value = String(id == null ? '' : id).trim();
  let season = null;
  let episode = null;
  if (/^tmdb[:/]/i.test(value)) value = value.replace(/^tmdb[:/]/i, '');
  const suffix = value.match(/^(.*):(\d+):(\d+)$/);
  if (suffix) {
    value = suffix[1];
    season = Number(suffix[2]);
    episode = Number(suffix[3]);
  }
  let imdbId = '';
  let tmdbId = '';
  if (/^tt\d+$/i.test(value)) imdbId = value.toLowerCase();
  else if (/^\d+$/.test(value)) tmdbId = value;
  else if (/^tt\d+/i.test(value)) imdbId = (value.match(/^tt\d+/i) || [''])[0].toLowerCase();
  return { imdbId, tmdbId, season, episode };
}

async function tmdbGet(path, apiKey, tmdbBase, timeoutMs) {
  const base = (tmdbBase || DEFAULT_TMDB_BASE).replace(/\/+$/, '');
  const sep = path.includes('?') ? '&' : '?';
  const url = base + path + sep + 'api_key=' + encodeURIComponent(apiKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 9000);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'NuvioAudioBridge/1.0' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error('TMDB HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function imdbFromTmdb(tmdbId, isTv, apiKey, tmdbBase) {
  if (!tmdbId || !apiKey) return '';
  const data = await tmdbGet('/' + (isTv ? 'tv' : 'movie') + '/' + encodeURIComponent(tmdbId) + '/external_ids', apiKey, tmdbBase);
  return data && typeof data.imdb_id === 'string' ? data.imdb_id.trim() : '';
}

async function tmdbFromImdb(imdbId, isTv, apiKey, tmdbBase) {
  if (!imdbId || !apiKey) return '';
  const data = await tmdbGet('/find/' + encodeURIComponent(imdbId) + '?external_source=imdb_id', apiKey, tmdbBase);
  const primary = isTv ? data && data.tv_results : data && data.movie_results;
  const secondary = isTv ? data && data.movie_results : data && data.tv_results;
  for (const list of [primary, secondary]) {
    if (Array.isArray(list) && list.length && list[0] && list[0].id != null) return String(list[0].id);
  }
  return '';
}

/**
 * Fill in the missing ID (IMDb <-> TMDB) when possible.
 * @returns {Promise<{imdbId: string, tmdbId: string, season: number|null, episode: number|null, isTv: boolean, warnings: string[]}>}
 */
async function resolveIds(input, caches) {
  const warnings = [];
  const isTv = input.mediaType === 'series';
  const fromRef = parseVideoRef(input.id || '');
  let imdbId = String(input.imdbId || '').trim() || fromRef.imdbId;
  let tmdbId = String(input.tmdbId || '').trim() || fromRef.tmdbId;
  if (!/^\d+$/.test(tmdbId)) tmdbId = '';
  let season = input.season != null ? Number(input.season) : fromRef.season;
  let episode = input.episode != null ? Number(input.episode) : fromRef.episode;
  if (!Number.isFinite(season)) season = null;
  if (!Number.isFinite(episode)) episode = null;

  const apiKey = String(input.apiKey || '').trim();
  const tmdbBase = input.tmdbBase || process.env.NAB_TMDB_BASE || DEFAULT_TMDB_BASE;
  const cache = caches && caches.ids ? caches.ids : new Map();

  const remember = (key, value) => {
    if (cache.size > 2000) cache.clear();
    cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  };
  const recall = (key) => {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    return '';
  };

  if (apiKey) {
    try {
      if (!imdbId && tmdbId) {
        const key = 'i:' + (isTv ? 'tv' : 'movie') + ':' + tmdbId;
        imdbId = recall(key) || (await imdbFromTmdb(tmdbId, isTv, apiKey, tmdbBase));
        if (imdbId) remember(key, imdbId);
      } else if (!tmdbId && imdbId) {
        const key = 't:' + (isTv ? 'tv' : 'movie') + ':' + imdbId;
        tmdbId = recall(key) || (await tmdbFromImdb(imdbId, isTv, apiKey, tmdbBase));
        if (tmdbId) remember(key, tmdbId);
      }
    } catch (error) {
      warnings.push('TMDB lookup failed: ' + (error && error.message ? error.message : String(error)));
    }
  }

  return { imdbId, tmdbId, season, episode, isTv, warnings };
}

module.exports = { DEFAULT_TMDB_BASE, parseVideoRef, resolveIds };
