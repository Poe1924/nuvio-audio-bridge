'use strict';

/**
 * Bridge: config store, source catalog, and the resolve pipeline.
 *
 * resolve():
 *   1. collect streams from every configured addon / Nuvio plugin provider
 *   2. pick the video stream from the chosen video provider (best quality)
 *   3. pick one audio stream for each provider that has a language mapping
 *   4. start an ffmpeg merge job: video copied, audio tracks muxed to AAC
 *   5. return one playable local HLS stream (or a raw fallback when no merge
 *      is possible, so playback still works)
 */

const fs = require('fs');
const path = require('path');
const {
  normalizeConfig,
  normalizeSources,
  normalizeLangValue,
  encodeShareCode,
  decodeShareCode,
  applyConfigOverrides,
  languageName,
} = require('./config');
const { probeSource, fetchStreamsFromProvider } = require('./sources');
const { resolveIds } = require('./tmdb');
const { MergeManager } = require('./merge');
const { normalizeMediaType, fetchText, withTimeout } = require('./util');
const { detectLanguage } = require('./language-detect');

const MANIFEST_TTL_MS = 10 * 60 * 1000;
const MANIFEST_ERROR_TTL_MS = 15 * 1000;
const PROVIDER_CODE_TTL_MS = 10 * 60 * 1000;

function qualityLabel(stream) {
  const rank = Number(stream && stream.qualityRank) || 0;
  if (rank >= 2160) return '4K';
  if (rank > 0) return rank + 'p';
  return 'Auto';
}

function sortStreams(streams) {
  return streams
    .slice()
    .sort((a, b) => (Number(b.qualityRank) || 0) - (Number(a.qualityRank) || 0) || (Number(a.order) || 0) - (Number(b.order) || 0));
}

function findProvider(providers, wanted) {
  const value = String(wanted == null ? '' : wanted)
    .trim()
    .toLowerCase();
  if (!value) return null;
  return (
    providers.find((p) => String(p.key || '').trim().toLowerCase() === value) ||
    providers.find((p) => String(p.name || '').trim().toLowerCase() === value) ||
    providers.find((p) => String(p.sourceName || '').trim().toLowerCase() === value) ||
    null
  );
}

function getLangSetting(languages, provider) {
  const langs = languages && typeof languages === 'object' ? languages : {};
  const names = [provider.key, provider.name, provider.sourceName].filter(Boolean);
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(langs, name)) return normalizeLangValue(langs[name]);
  }
  const wanted = new Set(names.map((n) => String(n).trim().toLowerCase()));
  for (const [key, value] of Object.entries(langs)) {
    if (wanted.has(String(key).trim().toLowerCase())) return normalizeLangValue(value);
  }
  return 'auto';
}

class Bridge {
  constructor(options = {}) {
    this.rootDir = options.rootDir || path.join(__dirname, '..');
    this.dataDir = options.dataDir || process.env.NAB_DATA_DIR || path.join(this.rootDir, 'data');
    this.configPath = options.configPath || process.env.NAB_CONFIG_PATH || path.join(this.rootDir, 'config.json');
    this.ffmpegPath = options.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg';
    this.ffprobePath = options.ffprobePath || process.env.FFPROBE_PATH || 'ffprobe';
    this.tmdbBase = options.tmdbBase || process.env.NAB_TMDB_BASE || 'https://api.themoviedb.org/3';
    this.mergeManager =
      options.mergeManager || new MergeManager({ dataDir: this.dataDir, ffmpegPath: this.ffmpegPath, ffprobePath: this.ffprobePath });
    this.manifestCache = new Map();
    this.providerCodeCache = new Map();
    this.idCache = new Map();
    this.config = this.loadConfig();
  }

  loadConfig() {
    try {
      return normalizeConfig(JSON.parse(fs.readFileSync(this.configPath, 'utf8')));
    } catch (error) {
      return normalizeConfig({});
    }
  }

  saveConfig(rawConfig) {
    const config = normalizeConfig(rawConfig);
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      const tmp = this.configPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
      fs.renameSync(tmp, this.configPath);
    } catch (error) {
      throw new Error('Could not save config: ' + (error && error.message ? error.message : String(error)));
    }
    this.config = config;
    return config;
  }

  exportCode(rawConfig) {
    return encodeShareCode(rawConfig || this.config);
  }

  importCode(code) {
    const config = decodeShareCode(code);
    return this.saveConfig(config);
  }

  async getProviderCode(url) {
    const hit = this.providerCodeCache.get(url);
    if (hit && hit.expires > Date.now()) return hit.code;
    const code = await fetchText(url, {}, 15000);
    if (!code || !code.trim()) throw new Error('Empty provider file: ' + url);
    if (this.providerCodeCache.size > 200) this.providerCodeCache.clear();
    this.providerCodeCache.set(url, { code, expires: Date.now() + PROVIDER_CODE_TTL_MS });
    return code;
  }

  async getCatalog(rawConfig) {
    const config = normalizeConfig(rawConfig);
    const results = await Promise.all(
      config.sources.map(async (url) => {
        const hit = this.manifestCache.get(url);
        if (hit && hit.expires > Date.now()) return hit.result;
        try {
          const descriptor = await probeSource(url, 12000);
          this.manifestCache.set(url, { result: descriptor, expires: Date.now() + MANIFEST_TTL_MS });
          return descriptor;
        } catch (error) {
          const failed = { url, error: error && error.message ? error.message : String(error) };
          this.manifestCache.set(url, { result: failed, expires: Date.now() + MANIFEST_ERROR_TTL_MS });
          return failed;
        }
      }),
    );

    const descriptorByUrl = new Map();
    const providers = [];
    const usedKeys = new Set();
    for (const result of results) {
      if (!result || result.error) continue;
      descriptorByUrl.set(result.url, result);
      for (const baseProvider of result.providers || []) {
        let key = baseProvider.key;
        let n = 1;
        while (usedKeys.has(key.toLowerCase())) {
          n += 1;
          key = baseProvider.key + ' (' + n + ')';
        }
        usedKeys.add(key.toLowerCase());
        providers.push(Object.assign({}, baseProvider, { key }));
      }
    }
    return { sources: results, descriptorByUrl, providers };
  }

  async probeCatalog(rawSources) {
    const config = normalizeConfig({ sources: rawSources });
    const catalog = await this.getCatalog(config);
    const uniqueKeyBySourceAndBase = new Map(catalog.providers.map((p) => [p.sourceUrl + '\n' + p.sourceName + '\n' + p.name + '\n' + p.scraperId, p.key]));
    return {
      sources: catalog.sources.map((source) => {
        if (source.error) return { url: source.url, ok: false, error: source.error };
        return {
          url: source.url,
          ok: true,
          kind: source.kind,
          name: source.name,
          description: source.description || '',
          version: source.version || '',
          providers: (source.providers || []).map((p) => ({
            key: uniqueKeyBySourceAndBase.get(source.url + '\n' + p.sourceName + '\n' + p.name + '\n' + p.scraperId) || p.key,
            name: p.name,
            kind: p.kind,
          })),
        };
      }),
      providers: catalog.providers.map((p) => ({
        key: p.key,
        name: p.name,
        kind: p.kind,
        sourceUrl: p.sourceUrl,
        sourceName: p.sourceName,
      })),
    };
  }

  rawResult(provider, stream, note) {
    const label = qualityLabel(stream);
    const item = {
      name: 'Audio Bridge' + (note ? ' (' + note + ')' : '') + ' • ' + label + ' • ' + provider.name,
      title: stream.title || stream.name || 'Stream from ' + provider.key,
      description: 'Raw stream from ' + provider.key + (note ? ' (' + note + ')' : '') + '.',
      url: stream.url,
      quality: label,
      language: stream.languageHint || '',
      provider: 'Audio Bridge',
      type: stream.format || 'auto',
    };
    if (stream.headers && Object.keys(stream.headers).length) item.headers = stream.headers;
    return item;
  }

  async resolve(input = {}) {
    const warnings = [];
    let config = this.config;
    if (input.shareCode) {
      try {
        config = decodeShareCode(input.shareCode);
      } catch (error) {
        warnings.push('Share code: ' + (error && error.message ? error.message : String(error)));
      }
    }
    config = applyConfigOverrides(config, input.config, { tmdbApiKey: input.tmdbApiKey });

    const mediaType = normalizeMediaType(input.mediaType);
    const ids = await resolveIds(
      {
        id: input.id != null ? String(input.id) : '',
        imdbId: input.imdbId || '',
        tmdbId: input.tmdbId != null ? String(input.tmdbId) : '',
        mediaType,
        season: input.season,
        episode: input.episode,
        apiKey: config.tmdbApiKey,
        tmdbBase: this.tmdbBase,
      },
      { ids: this.idCache },
    );
    warnings.push(...(ids.warnings || []));

    const debug = {
      ids: {
        imdbId: ids.imdbId || null,
        tmdbId: ids.tmdbId || null,
        mediaType,
        season: ids.season,
        episode: ids.episode,
      },
      config: {
        sources: config.sources.length,
        videoProvider: config.videoProvider || 'auto',
        languages: config.languages,
      },
      providers: [],
      video: null,
      audios: [],
      skipped: [],
      warnings,
      jobId: null,
      mergeUrl: null,
    };

    if (!config.sources.length) {
      warnings.push('No addon or plugin links are configured. Open the config page and add them.');
      return { streams: [], debug };
    }

    const catalog = await this.getCatalog(config);
    for (const source of catalog.sources) {
      if (source.error) {
        warnings.push('Source failed (' + source.url + '): ' + source.error);
        debug.providers.push({ key: source.url, kind: 'source', streams: 0, error: source.error });
      }
    }

    const fetchOptions = {
      tmdbApiKey: config.tmdbApiKey,
      getProviderCode: (url) => this.getProviderCode(url),
    };
    const entriesByKey = new Map();
    await Promise.all(
      catalog.providers.map(async (provider) => {
        const descriptor = catalog.descriptorByUrl.get(provider.sourceUrl);
        if (!descriptor) return;
        let streams = [];
        try {
          streams = await withTimeout(
            fetchStreamsFromProvider(descriptor, provider, ids, fetchOptions).then((out) => {
              for (const warning of (out && out.warnings) || []) warnings.push(provider.key + ': ' + warning);
              return (out && out.streams) || [];
            }),
            22000,
            'source took too long',
          );
        } catch (error) {
          warnings.push(provider.key + ': ' + (error && error.message ? error.message : String(error)));
        }
        const usable = (streams || []).filter((s) => s && /^https?:\/\//i.test(s.url || ''));
        entriesByKey.set(provider.key, { provider, streams: usable });
        debug.providers.push({ key: provider.key, kind: provider.kind, streams: usable.length });
      }),
    );

    const orderedEntries = catalog.providers.map((p) => entriesByKey.get(p.key)).filter((e) => e && e.streams.length);
    if (!orderedEntries.length) {
      warnings.push('No streams were found from the configured addon and plugin links for this title.');
      return { streams: [], debug };
    }

    // ---- 1. Video stream ----
    const wantedProvider = findProvider(catalog.providers, config.videoProvider);
    if (config.videoProvider && !wantedProvider) {
      warnings.push('Video provider "' + config.videoProvider + '" is not in the configured links. Using the best automatic choice.');
    }

    const wantedEntry = wantedProvider ? entriesByKey.get(wantedProvider.key) : null;
    if (wantedProvider && (!wantedEntry || !wantedEntry.streams.length)) {
      warnings.push('Video provider "' + wantedProvider.key + '" gave no streams for this title. Using the best automatic choice.');
    }

    const providerPriority = [];
    if (wantedProvider && wantedEntry && wantedEntry.streams.length) providerPriority.push(wantedEntry);
    const otherEntries = orderedEntries
      .filter((entry) => !wantedEntry || entry.provider.key !== wantedEntry.provider.key)
      .sort((a, b) => sortStreams(b.streams)[0].qualityRank - sortStreams(a.streams)[0].qualityRank);
    providerPriority.push(...otherEntries);

    let video = null;
    let probeBudget = 6;
    for (const entry of providerPriority) {
      if (video || probeBudget <= 0) break;
      const candidates = sortStreams(entry.streams).slice(0, 2);
      for (const stream of candidates) {
        if (probeBudget <= 0) break;
        probeBudget -= 1;
        const probe = await this.mergeManager.probe(stream.url, stream.headers, 12000);
        if (probe.ok && probe.hasVideo) {
          video = { provider: entry.provider, stream, probe, label: qualityLabel(stream) };
          break;
        }
      }
    }

    if (!video) {
      warnings.push('No playable video stream was found (ffprobe could not read a video track). Returning raw streams instead.');
      return { streams: this.rawFallback(orderedEntries), debug };
    }

    debug.video = {
      provider: video.provider.key,
      quality: video.label,
      codec: video.probe.videoCodec || '',
      hasAudio: !!video.probe.hasAudio,
    };

    // ---- 2. Audio streams ----
    const plans = await Promise.all(
      catalog.providers.map(async (provider) => {
        const entry = entriesByKey.get(provider.key);
        if (!entry || !entry.streams.length) return null;
        const setting = getLangSetting(config.languages, provider);
        if (setting === 'off') {
          debug.skipped.push(provider.key + ': audio is off');
          return null;
        }
        const isVideoProvider = provider.key === video.provider.key;

        let picked = null;
        if (isVideoProvider) {
          if (video.probe.hasAudio) picked = { stream: video.stream, self: true };
        } else {
          const candidates = sortStreams(entry.streams).slice(0, 2);
          const probes = await Promise.all(candidates.map((stream) => this.mergeManager.probe(stream.url, stream.headers, 12000)));
          const index = probes.findIndex((probe) => probe.ok && probe.hasAudio);
          if (index >= 0) picked = { stream: candidates[index], self: false };
        }
        if (!picked) {
          debug.skipped.push(provider.key + ': no usable audio stream');
          return null;
        }

        let code = setting;
        if (code === 'auto') {
          code = picked.stream.languageHint || '';
          if (!code) code = detectLanguage([picked.stream.title, picked.stream.name].join(' '));
          if (!code) {
            debug.skipped.push(provider.key + ': language not detected. Pick a language for it on the config page.');
            return null;
          }
        }
        code = normalizeLangValue(code);
        if (code === 'off') return null;
        if (code === 'auto') code = 'und';
        return {
          provider,
          stream: picked.stream,
          self: picked.self,
          lang: code,
          langName: languageName(code),
        };
      }),
    );

    const audioPlan = [];
    const usedLanguages = new Set();
    for (const plan of plans) {
      if (!plan) continue;
      const key = plan.lang.toLowerCase();
      if (usedLanguages.has(key)) {
        debug.skipped.push(plan.provider.key + ': duplicate language ' + plan.lang + ' (kept the first provider)');
        continue;
      }
      usedLanguages.add(key);
      audioPlan.push(plan);
      if (audioPlan.length >= 6) break;
    }

    // ---- 3a. Raw fallback when there is nothing to merge ----
    if (!audioPlan.length) {
      warnings.push('No audio tracks were selected, so the video is returned without a merge. Set a language for at least one provider on the config page.');
      return { streams: [this.rawResult(video.provider, video.stream, 'no merge')], debug };
    }

    if (!this.mergeManager.ffmpegAvailable()) {
      warnings.push('ffmpeg is not available, so the video is returned without a merge. Install ffmpeg or set FFMPEG_PATH.');
      return { streams: [this.rawResult(video.provider, video.stream, 'no ffmpeg')], debug };
    }

    // ---- 3b. Start the FFmpeg merge ----
    const job = this.mergeManager.createJob({
      video: { url: video.stream.url, headers: video.stream.headers || {} },
      audios: audioPlan.map((plan) => ({
        url: plan.stream.url,
        headers: plan.self ? {} : plan.stream.headers || {},
        self: plan.self,
        lang: plan.lang,
        langName: plan.langName,
        providerName: plan.provider.name,
      })),
    });

    debug.audios = audioPlan.map((plan) => ({
      language: plan.lang,
      languageName: plan.langName,
      provider: plan.provider.key,
      self: !!plan.self,
    }));
    debug.jobId = job.id;
    debug.mergeUrl = '/merge/' + job.id + '/master.m3u8';

    const langList = audioPlan.map((plan) => plan.langName + ' from ' + plan.provider.name).join(', ');
    const merged = {
      name: 'Audio Bridge • ' + video.label + ' • ' + audioPlan.map((plan) => plan.lang).join(' + '),
      title: 'Video: ' + video.provider.name + ' (' + video.label + ') • Audio: ' + langList,
      description:
        'Merged by Audio Bridge. Video from ' +
        video.provider.key +
        ' (' +
        video.label +
        '). Audio tracks: ' +
        audioPlan.map((plan) => plan.langName + ' (' + plan.provider.name + ')').join(', ') +
        '. Use the player audio menu to change language.',
      url: '/merge/' + job.id + '/master.m3u8',
      quality: video.label,
      language: audioPlan.map((plan) => plan.lang).join(', '),
      provider: 'Audio Bridge',
      type: 'hls',
    };
    return { streams: [merged], debug };
  }

  rawFallback(orderedEntries, limit = 8) {
    const items = [];
    const seen = new Set();
    for (const entry of orderedEntries) {
      for (const stream of sortStreams(entry.streams)) {
        if (seen.has(stream.url)) continue;
        seen.add(stream.url);
        items.push(this.rawResult(entry.provider, stream, 'raw'));
        if (items.length >= limit) return items;
      }
    }
    return items;
  }
}

module.exports = { Bridge, findProvider, getLangSetting, sortStreams, qualityLabel };
