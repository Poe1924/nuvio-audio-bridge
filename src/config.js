'use strict';

/**
 * Configuration model, language list, and Export/Import share codes.
 *
 * A share code is: NAB1:<base64url(JSON)>
 * It contains every setting and every provider link, so another person can
 * paste it into the Nuvio plugin or into the config page Import box.
 */

const SHARE_PREFIX = 'NAB1:';

const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'en-US', name: 'English (US)' },
  { code: 'en-GB', name: 'English (UK)' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'pt-BR', name: 'Portuguese (Brazil)' },
  { code: 'pt-PT', name: 'Portuguese (Portugal)' },
  { code: 'es', name: 'Spanish' },
  { code: 'es-ES', name: 'Spanish (Spain)' },
  { code: 'es-419', name: 'Spanish (Latin America)' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'zh', name: 'Chinese' },
  { code: 'zh-Hans', name: 'Chinese (Simplified)' },
  { code: 'zh-Hant', name: 'Chinese (Traditional)' },
  { code: 'hi', name: 'Hindi' },
  { code: 'ar', name: 'Arabic' },
  { code: 'ru', name: 'Russian' },
  { code: 'tr', name: 'Turkish' },
  { code: 'pl', name: 'Polish' },
  { code: 'nl', name: 'Dutch' },
  { code: 'id', name: 'Indonesian' },
  { code: 'th', name: 'Thai' },
  { code: 'vi', name: 'Vietnamese' },
  { code: 'sv', name: 'Swedish' },
  { code: 'uk', name: 'Ukrainian' },
  { code: 'ro', name: 'Romanian' },
  { code: 'cs', name: 'Czech' },
  { code: 'el', name: 'Greek' },
  { code: 'he', name: 'Hebrew' },
  { code: 'hu', name: 'Hungarian' },
  { code: 'da', name: 'Danish' },
  { code: 'fi', name: 'Finnish' },
  { code: 'no', name: 'Norwegian' },
  { code: 'ms', name: 'Malay' },
  { code: 'ta', name: 'Tamil' },
  { code: 'te', name: 'Telugu' },
  { code: 'bn', name: 'Bengali' },
  { code: 'fa', name: 'Persian' },
  { code: 'ur', name: 'Urdu' },
  { code: 'fil', name: 'Filipino' },
  { code: 'und', name: 'Unknown' },
];

const LANGUAGE_BY_LOWER = new Map(LANGUAGES.map((l) => [l.code.toLowerCase(), l.code]));

const LANG_VALUES = {
  auto: 'auto',
  detect: 'auto',
  off: 'off',
  none: 'off',
  no: 'off',
  disabled: 'off',
  skip: 'off',
};

function languageName(code) {
  const value = String(code == null ? '' : code).trim();
  if (!value) return 'Unknown';
  const exact = LANGUAGES.find((l) => l.code === value);
  if (exact) return exact.name;
  const lower = LANGUAGE_BY_LOWER.get(value.toLowerCase());
  if (lower) return LANGUAGES.find((l) => l.code === lower).name;
  return value;
}

function normalizeLangValue(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return 'auto';
  const low = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LANG_VALUES, low)) return LANG_VALUES[low];
  if (LANGUAGE_BY_LOWER.has(low)) return LANGUAGE_BY_LOWER.get(low);
  // Allow custom BCP-47 style tags such as "sr-Latn" or "nb".
  if (/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(raw) && raw.length <= 24) return raw;
  return 'auto';
}

function normalizeSourceUrl(value) {
  if (value && typeof value === 'object') value = value.url;
  if (typeof value !== 'string') return '';
  let url = value.trim().replace(/^["'<]+|["'>]+$/g, '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  if (url.length > 2000) return '';
  return url;
}

function normalizeSources(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const url = normalizeSourceUrl(item);
    if (url && !out.includes(url)) out.push(url);
    if (out.length >= 40) break;
  }
  return out;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const videoProvider = typeof src.videoProvider === 'string' ? src.videoProvider.trim().slice(0, 200) : '';
  const languages = {};
  if (src.languages && typeof src.languages === 'object' && !Array.isArray(src.languages)) {
    for (const [key, value] of Object.entries(src.languages)) {
      const cleanKey = String(key == null ? '' : key).trim().slice(0, 200);
      if (!cleanKey) continue;
      languages[cleanKey] = normalizeLangValue(value);
      if (Object.keys(languages).length >= 100) break;
    }
  }
  const tmdbApiKey = typeof src.tmdbApiKey === 'string' ? src.tmdbApiKey.trim().slice(0, 128) : '';
  return {
    version: 1,
    sources: normalizeSources(src.sources),
    videoProvider,
    languages,
    tmdbApiKey,
  };
}

function toBase64Url(text) {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function encodeShareCode(rawConfig) {
  const config = normalizeConfig(rawConfig);
  const payload = {
    v: 1,
    sources: config.sources,
    videoProvider: config.videoProvider,
    languages: config.languages,
    tmdbApiKey: config.tmdbApiKey,
  };
  return SHARE_PREFIX + toBase64Url(JSON.stringify(payload));
}

function decodeShareCode(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) throw new Error('Share code is empty.');
  const body = raw.replace(/^NAB1:/i, '').replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error('Share code is not valid.');
  let parsed;
  try {
    parsed = JSON.parse(fromBase64Url(body));
  } catch (error) {
    throw new Error('Share code is not valid.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Share code is not valid.');
  }
  const known = ['sources', 'videoProvider', 'languages', 'tmdbApiKey', 'v', 'version'];
  if (!Object.keys(parsed).some((key) => known.includes(key))) {
    throw new Error('Share code is not valid.');
  }
  return normalizeConfig(parsed);
}

/**
 * Merge layers:
 *   server config  ->  share code (replaces it)  ->  explicit fields from
 *   the Nuvio plugin (sources / videoProvider / languages)  ->  TMDB key.
 */
function applyConfigOverrides(baseConfig, override, extra) {
  let config = normalizeConfig(baseConfig);
  if (extra && extra.shareCode) config = decodeShareCode(extra.shareCode);
  const over = override && typeof override === 'object' ? override : {};
  const normalized = normalizeConfig({
    sources: over.sources,
    videoProvider: over.videoProvider,
    languages: over.languages,
  });
  if (normalized.sources.length) config.sources = normalized.sources;
  if (normalized.videoProvider) config.videoProvider = normalized.videoProvider;
  if (Object.keys(normalized.languages).length) {
    config.languages = Object.assign({}, config.languages, normalized.languages);
  }
  if (extra && extra.tmdbApiKey) config.tmdbApiKey = String(extra.tmdbApiKey).trim().slice(0, 128);
  return config;
}

module.exports = {
  LANGUAGES,
  languageName,
  normalizeLangValue,
  normalizeSourceUrl,
  normalizeSources,
  normalizeConfig,
  encodeShareCode,
  decodeShareCode,
  applyConfigOverrides,
};
