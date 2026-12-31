'use strict';

/**
 * Source probing and stream fetching.
 *
 * A source link can be:
 *  - a Stremio/Nuvio addon manifest (has "resources" or "catalogs"), or
 *  - a Nuvio plugin manifest (has "scrapers"; provider JS files run in a vm).
 *
 * Both are turned into "providers". One addon is one provider. One Nuvio
 * plugin scraper is one provider, named "<plugin name> / <scraper name>".
 */

const { fetchJson, fetchText, manifestBase, resolveProviderUrl, normalizeMediaType, cleanHeaders } = require('./util');
const { runProvider } = require('./plugin-runner');
const { detectLanguage } = require('./language-detect');

function classifyManifest(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return 'unknown';
  if (Array.isArray(json.scrapers)) return 'nuvio-plugin';
  if (Array.isArray(json.resources) || Array.isArray(json.catalogs)) return 'stremio-addon';
  if (typeof json.id === 'string' && typeof json.version === 'string' && typeof json.name === 'string') return 'stremio-addon';
  return 'unknown';
}

function normalizeResources(json) {
  const defaultTypes = Array.isArray(json.types) ? json.types.map(String) : [];
  const defaultPrefixes = Array.isArray(json.idPrefixes) ? json.idPrefixes.map(String) : [];
  return (Array.isArray(json.resources) ? json.resources : [])
    .map((resource) => {
      if (typeof resource === 'string') {
        return { name: resource, types: defaultTypes, idPrefixes: defaultPrefixes };
      }
      if (resource && typeof resource === 'object' && resource.name) {
        return {
          name: String(resource.name),
          types: Array.isArray(resource.types) ? resource.types.map(String) : defaultTypes,
          idPrefixes: Array.isArray(resource.idPrefixes) ? resource.idPrefixes.map(String) : defaultPrefixes,
        };
      }
      return null;
    })
    .filter(Boolean);
}

function qualityRankFromText(text) {
  const value = String(text == null ? '' : text).toLowerCase();
  if (/\b(2160p?|4k|uhd)\b/.test(value)) return 2160;
  if (/\b(1440p?|2k)\b/.test(value)) return 1440;
  if (/\b(1080p?|fhd)\b/.test(value)) return 1080;
  if (/\b(720p?)\b/.test(value)) return 720;
  if (/\b(576p?)\b/.test(value)) return 576;
  if (/\b(480p?)\b/.test(value)) return 480;
  if (/\b(360p?)\b/.test(value)) return 360;
  if (/\b(240p?)\b/.test(value)) return 240;
  return 0;
}

function inferFormat(url, rawType) {
  const type = String(rawType == null ? '' : rawType).toLowerCase();
  if (type === 'hls' || type === 'm3u8') return 'hls';
  if (type === 'mp4' || type === 'mkv' || type === 'webm' || type === 'mp3' || type === 'm4a') return type;
  let path = '';
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch (error) {
    path = String(url || '').split('?')[0].toLowerCase();
  }
  if (path.endsWith('.m3u8')) return 'hls';
  if (path.endsWith('.mp4')) return 'mp4';
  if (path.endsWith('.mkv')) return 'mkv';
  if (path.endsWith('.webm')) return 'webm';
  if (path.endsWith('.m4a') || path.endsWith('.aac')) return 'm4a';
  return '';
}

function makeStream({ provider, index, url, headers, title, name, qualityText, languageHint, format }) {
  const text = [qualityText, name, title].filter(Boolean).join(' ');
  return {
    providerKey: provider.key,
    providerName: provider.name,
    url,
    headers: cleanHeaders(headers),
    order: index,
    qualityRank: qualityRankFromText(text),
    languageHint: String(languageHint || '').trim() || detectLanguage([name, title].filter(Boolean).join(' ')),
    format: inferFormat(url, format),
    title: String(title || name || '').trim(),
    name: String(name || '').trim(),
  };
}

function proxyHeadersOf(stream) {
  const hints = stream && stream.behaviorHints && typeof stream.behaviorHints === 'object' ? stream.behaviorHints : null;
  const request = hints && hints.proxyHeaders && hints.proxyHeaders.request;
  if (request && typeof request === 'object') return cleanHeaders(request);
  if (stream && stream.headers && typeof stream.headers === 'object') return cleanHeaders(stream.headers);
  return {};
}

async function probeSource(url, timeoutMs = 12000) {
  const json = await fetchJson(url, {}, timeoutMs);
  const kind = classifyManifest(json);
  if (kind === 'stremio-addon') {
    const name = String(json.name || 'Addon').trim() || 'Addon';
    return {
      url,
      kind,
      name,
      description: String(json.description || '').trim(),
      version: String(json.version || '').trim(),
      resources: normalizeResources(json),
      types: Array.isArray(json.types) ? json.types.map(String) : [],
      idPrefixes: Array.isArray(json.idPrefixes) ? json.idPrefixes.map(String) : [],
      providers: [{ key: name, name, kind: 'stremio-addon', sourceUrl: url, sourceName: name }],
    };
  }
  if (kind === 'nuvio-plugin') {
    const name = String(json.name || 'Nuvio plugin').trim() || 'Nuvio plugin';
    const scrapers = (Array.isArray(json.scrapers) ? json.scrapers : [])
      .filter((s) => s && typeof s === 'object' && s.id && s.filename)
      .map((s) => ({
        id: String(s.id),
        name: String(s.name || s.id).trim() || String(s.id),
        description: String(s.description || '').trim(),
        filename: String(s.filename),
        enabled: s.enabled !== false,
        supportedTypes: Array.isArray(s.supportedTypes) && s.supportedTypes.length ? s.supportedTypes.map(String) : ['movie', 'tv'],
      }));
    if (!scrapers.length) throw new Error('Nuvio plugin manifest has no providers.');
    const providers = scrapers
      .filter((s) => s.enabled)
      .map((s) => ({
        key: name + ' / ' + s.name,
        name: s.name,
        kind: 'nuvio-plugin',
        sourceUrl: url,
        sourceName: name,
        scraperId: s.id,
        filename: s.filename,
        supportedTypes: s.supportedTypes,
      }));
    return {
      url,
      kind,
      name,
      description: String(json.description || '').trim(),
      version: String(json.version || '').trim(),
      providers,
    };
  }
  throw new Error('This link is not a Stremio/Nuvio addon manifest or a Nuvio plugin manifest.');
}

function pickAddonBaseId(prefixes, ids) {
  const list = (prefixes || []).map((p) => String(p).toLowerCase());
  const wantsImdb = list.some((p) => p === 'tt' || p.startsWith('tt'));
  const wantsTmdb = list.some((p) => p.startsWith('tmdb'));
  if (wantsImdb && ids.imdbId) return ids.imdbId;
  if (wantsTmdb && ids.tmdbId) return 'tmdb:' + ids.tmdbId;
  if (!list.length) return ids.imdbId || (ids.tmdbId ? 'tmdb:' + ids.tmdbId : '');
  return '';
}

async function fetchAddonStreams(descriptor, provider, ids, options = {}) {
  const warnings = [];
  const type = ids.isTv ? 'series' : 'movie';
  const resource = (descriptor.resources || []).find((r) => r.name === 'stream');
  if (!resource) return { streams: [], warnings: ['This addon has no stream resource.'] };
  if (resource.types && resource.types.length) {
    const supports = resource.types.some((t) => normalizeMediaType(t) === type);
    if (!supports) return { streams: [], warnings: ['This addon does not support ' + type + '.'] };
  }
  const prefixes = resource.idPrefixes && resource.idPrefixes.length ? resource.idPrefixes : descriptor.idPrefixes || [];
  const baseId = pickAddonBaseId(prefixes, ids);
  if (!baseId) {
    return { streams: [], warnings: ['No compatible ID for this addon (it asks for ' + (prefixes.join(', ') || 'a specific ID') + ').'] };
  }
  let id = baseId;
  if (ids.isTv && ids.season != null && ids.episode != null) id += ':' + ids.season + ':' + ids.episode;
  const { base, query } = manifestBase(descriptor.url);
  const url = base + '/stream/' + type + '/' + encodeURIComponent(id) + '.json' + query;
  let json;
  try {
    json = await fetchJson(url, {}, options.timeoutMs || 15000);
  } catch (error) {
    return { streams: [], warnings: ['Stream request failed: ' + (error && error.message ? error.message : String(error))] };
  }
  const rawStreams = Array.isArray(json && json.streams) ? json.streams : [];
  const streams = [];
  rawStreams.forEach((stream, index) => {
    if (!stream || typeof stream !== 'object') return;
    const streamUrl = typeof stream.url === 'string' ? stream.url.trim() : '';
    if (!/^https?:\/\//i.test(streamUrl)) return;
    const qualityText = [stream.quality, stream.title, stream.name, stream.description].filter(Boolean).join(' ');
    streams.push(
      makeStream({
        provider,
        index,
        url: streamUrl,
        headers: proxyHeadersOf(stream),
        title: stream.title || stream.description || '',
        name: stream.name || '',
        qualityText,
        languageHint: stream.language || '',
        format: stream.type || '',
      }),
    );
  });
  return { streams, warnings };
}

async function fetchPluginStreams(descriptor, provider, ids, options = {}) {
  const warnings = [];
  const type = ids.isTv ? 'series' : 'movie';
  const supported = (provider.supportedTypes || ['movie', 'tv']).map((t) => normalizeMediaType(t));
  if (!supported.includes(type)) return { streams: [], warnings: ['Provider does not support ' + type + '.'] };
  if (!ids.tmdbId) return { streams: [], warnings: ['A TMDB ID is needed to run Nuvio plugin providers. Add a TMDB API key on the config page.'] };
  const codeUrl = resolveProviderUrl(descriptor.url, provider.filename);
  let code;
  try {
    code = await options.getProviderCode(codeUrl);
  } catch (error) {
    return { streams: [], warnings: ['Could not download provider file: ' + (error && error.message ? error.message : String(error))] };
  }
  const run = await runProvider(code, {
    scraperId: provider.scraperId,
    tmdbId: ids.tmdbId,
    mediaType: type,
    season: ids.season,
    episode: ids.episode,
    tmdbApiKey: options.tmdbApiKey || '',
    timeoutMs: Math.min(Number(options.timeoutMs) || 20000, 20000),
  });
  if (run.error) warnings.push('Provider error: ' + run.error);
  const streams = [];
  (run.results || []).forEach((result, index) => {
    if (!result || typeof result !== 'object') return;
    let streamUrl = '';
    if (typeof result.url === 'string') streamUrl = result.url.trim();
    else if (result.url && typeof result.url === 'object' && typeof result.url.url === 'string') streamUrl = result.url.url.trim();
    if (!/^https?:\/\//i.test(streamUrl)) return;
    const hints = result.behaviorHints && typeof result.behaviorHints === 'object' ? result.behaviorHints : null;
    const headers = cleanHeaders(result.headers && typeof result.headers === 'object' ? result.headers : hints && hints.proxyHeaders && hints.proxyHeaders.request ? hints.proxyHeaders.request : {});
    const qualityText = [result.quality, result.title, result.name, result.size].filter(Boolean).join(' ');
    streams.push(
      makeStream({
        provider,
        index,
        url: streamUrl,
        headers,
        title: result.title || result.description || '',
        name: result.name || '',
        qualityText,
        languageHint: result.language || '',
        format: result.type || '',
      }),
    );
  });
  return { streams, warnings };
}

async function fetchStreamsFromProvider(descriptor, provider, ids, options = {}) {
  if (provider.kind === 'nuvio-plugin') return fetchPluginStreams(descriptor, provider, ids, options);
  return fetchAddonStreams(descriptor, provider, ids, options);
}

module.exports = {
  classifyManifest,
  probeSource,
  fetchStreamsFromProvider,
  qualityRankFromText,
  fetchText,
};
