'use strict';

/**
 * Runs a Nuvio plugin provider file (the same JavaScript that Nuvio runs on
 * your device) inside a Node.js vm context, with the globals that the Nuvio
 * plugin runtime gives it: SCRAPER_SETTINGS, TMDB_API_KEY, fetch, timers,
 * URL, atob/btoa, TextEncoder, and require('cheerio' | 'crypto-js').
 */

const vm = require('vm');

let cheerioModule;
let cheerioLoaded = false;
let cryptoJsModule;
let cryptoJsLoaded = false;

function loadOptional(name) {
  if (name === 'cheerio') {
    if (!cheerioLoaded) {
      cheerioLoaded = true;
      try {
        cheerioModule = require('cheerio');
      } catch (error) {
        cheerioModule = null;
      }
    }
    return cheerioModule;
  }
  if (name === 'crypto-js') {
    if (!cryptoJsLoaded) {
      cryptoJsLoaded = true;
      try {
        cryptoJsModule = require('crypto-js');
      } catch (error) {
        cryptoJsModule = null;
      }
    }
    return cryptoJsModule;
  }
  return null;
}

function buildRequire() {
  return function requireShim(name) {
    if (name === 'cheerio' || name === 'cheerio-without-node-native' || name === 'react-native-cheerio') {
      const mod = loadOptional('cheerio');
      if (!mod) throw new Error("Module 'cheerio' is not installed. Run: npm install");
      return mod;
    }
    if (name === 'crypto-js') {
      const mod = loadOptional('crypto-js');
      if (!mod) throw new Error("Module 'crypto-js' is not installed. Run: npm install");
      return mod;
    }
    throw new Error("Module '" + name + "' is not available");
  };
}

function buildSandbox(options) {
  const logs = [];
  const pushLog = (level) => (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : safeString(a))).join(' ');
    logs.push(level + ': ' + text);
    if (logs.length > 40) logs.shift();
  };
  const sandbox = {
    console: {
      log: pushLog('log'),
      info: pushLog('info'),
      warn: pushLog('warn'),
      error: pushLog('error'),
      debug: pushLog('debug'),
    },
    fetch: (...args) => fetch(...args),
    Headers: globalThis.Headers,
    Request: globalThis.Request,
    Response: globalThis.Response,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    URL: globalThis.URL,
    URLSearchParams: globalThis.URLSearchParams,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    atob: globalThis.atob ? globalThis.atob.bind(globalThis) : (s) => Buffer.from(String(s), 'base64').toString('binary'),
    btoa: globalThis.btoa ? globalThis.btoa.bind(globalThis) : (s) => Buffer.from(String(s), 'binary').toString('base64'),
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
    queueMicrotask,
    require: buildRequire(),
    scrubbedLogs: logs,
    SCRAPER_SETTINGS: options.scraperSettings || {},
    TMDB_API_KEY: options.tmdbApiKey || '',
    SCRAPER_ID: options.scraperId || '',
  };
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

function safeString(value) {
  try {
    if (value instanceof Error) return value.message;
    return String(value);
  } catch (error) {
    return '[unprintable]';
  }
}

/**
 * @returns {Promise<{results: any[], error: string|null, logs: string[]}>}
 */
function runProvider(code, options = {}) {
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 20000);
  const tmdbId = String(options.tmdbId == null ? '' : options.tmdbId);
  const mediaType = options.mediaType === 'tv' || options.mediaType === 'series' ? 'tv' : 'movie';
  const season = options.season == null ? null : Number(options.season);
  const episode = options.episode == null ? null : Number(options.episode);

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (results, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ results: Array.isArray(results) ? results : [], error: error || null, logs });
    };

    const logs = [];
    try {
      const sandbox = buildSandbox({
        scraperId: options.scraperId || 'plugin',
        scraperSettings: options.scraperSettings || (options.scraperId ? { [options.scraperId]: true } : {}),
        tmdbApiKey: options.tmdbApiKey || '',
      });
      logs.splice(0, logs.length, ...sandbox.scrubbedLogs);
      const context = vm.createContext(sandbox);

      const script = new vm.Script(
        `
        (function () {
          var module = { exports: {} };
          var exports = module.exports;
          (function () {
${code}
          })();
          var fn = (module.exports && module.exports.getStreams) || globalThis.getStreams;
          if (typeof fn !== 'function') return Promise.resolve([]);
          return Promise.resolve(
            fn(${JSON.stringify(tmdbId)}, ${JSON.stringify(mediaType)}, ${JSON.stringify(season)}, ${JSON.stringify(episode)})
          ).then(function (value) { return value || []; });
        })()
        `,
        { filename: String(options.scraperId || 'provider') + '.js' },
      );

      timer = setTimeout(() => {
        finish([], 'Provider timed out after ' + Math.round(timeoutMs / 1000) + 's');
      }, timeoutMs);

      const result = script.runInContext(context, { timeout: Math.min(timeoutMs, 10000) });
      Promise.resolve(result).then(
        (value) => finish(value, null),
        (error) => finish([], safeString(error && error.stack ? error.message : error)),
      );
    } catch (error) {
      finish([], safeString(error && error.message ? error.message : error));
    }
  });
}

module.exports = { runProvider };
