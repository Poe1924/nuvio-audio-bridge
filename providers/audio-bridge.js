/**
 * Audio Bridge - Nuvio plugin provider.
 *
 * Runs on your device inside Nuvio (QuickJS). It is a thin client: it sends
 * the settings to the local Audio Bridge server, and the server does the
 * merging with ffmpeg. The merged result is a local HLS stream with one
 * audio track per language, so Nuvio's audio menu can switch languages.
 */

var DEFAULT_BRIDGE_URL = "http://127.0.0.1:8787";
var REQUEST_TIMEOUT_MS = 50000;

function onSettings() {
  return [
    { type: "header", label: "Audio Bridge" },
    {
      type: "info",
      label: "This plugin asks the Audio Bridge program on your PC for one merged stream: the video from the provider you choose, plus one audio track for each language you map. The merge runs only on your PC."
    },
    {
      type: "info",
      label: "Step 1: Start Audio Bridge on your PC (on Windows: unzip the release package and run Start Audio Bridge.bat; it opens http://127.0.0.1:8787/configure). Step 2: on that page add your addon and plugin links, choose the video provider and the language of each provider, then click Save and Export. Step 3: install this plugin and search a movie. The fields below are optional and override the setup page."
    },
    {
      type: "text",
      key: "bridgeUrl",
      label: "Bridge URL",
      placeholder: "http://127.0.0.1:8787",
      description: "Address of the Audio Bridge program. Use http://<server-ip>:8787 when Nuvio runs on another device than Audio Bridge."
    },
    {
      type: "text",
      key: "sources",
      label: "Addon / plugin links (optional here)",
      placeholder: "https://addon.example/manifest.json, https://plugin.example/manifest.json",
      description: "Paste the manifest links of the addons and plugins you want to connect. Separate links with a comma or a space. Leave empty to use the settings saved on the setup page."
    },
    {
      type: "text",
      key: "videoProvider",
      label: "Video provider (optional here)",
      placeholder: "Provider name from the config page",
      description: "Provider that gives the video stream (for example the addon name). Leave empty to use the settings saved on the setup page, or leave empty for automatic."
    },
    {
      type: "text",
      key: "languages",
      label: "Provider languages (optional here)",
      placeholder: "Provider A=pt-BR, Provider B=es",
      description: "Language for each provider that gives audio. Write Provider=language, and separate pairs with a comma. Leave empty to use the settings saved on the setup page."
    },
    {
      type: "text",
      key: "shareCode",
      label: "Import share code (from the Export button)",
      placeholder: "NAB1:...",
      description: "Paste an exported share text here to use all settings and providers from it. It replaces the saved settings and the fields above."
    },
    {
      type: "info",
      label: "Export button: the local setup page has an Export button that copies all settings and provider links as one text. Paste that text here, or into the Import box on the setup page."
    }
  ];
}

function readSettings() {
  try {
    return (typeof SCRAPER_SETTINGS !== "undefined" && SCRAPER_SETTINGS) || {};
  } catch (error) {
    return {};
  }
}

function parseSources(text) {
  var parts = String(text || "").split(/[\s,]+/);
  var out = [];
  var seen = {};
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim();
    if (!/^https?:\/\//i.test(part)) continue;
    if (seen[part]) continue;
    seen[part] = true;
    out.push(part);
  }
  return out;
}

function parseLanguages(text) {
  var out = {};
  var parts = String(text || "").split(/[\n,]+/);
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim();
    if (!part) continue;
    var index = part.lastIndexOf("=");
    if (index <= 0) continue;
    var key = part.slice(0, index).trim();
    var value = part.slice(index + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      reject(new Error("Bridge request timed out after " + Math.round(ms / 1000) + "s"));
    }, ms);
    Promise.resolve(promise).then(
      function (value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      function (error) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function getStreams(tmdbId, mediaType, season, episode) {
  var settings = readSettings();
  var base = String(settings.bridgeUrl || "").trim().replace(/\/+$/, "") || DEFAULT_BRIDGE_URL;
  var tmdbKey = "";
  try {
    tmdbKey = typeof TMDB_API_KEY === "undefined" ? "" : String(TMDB_API_KEY || "");
  } catch (error) {
    tmdbKey = "";
  }

  var payload = {
    id: String(tmdbId == null ? "" : tmdbId),
    mediaType: mediaType || "movie",
    season: season == null ? null : season,
    episode: episode == null ? null : episode,
    tmdbApiKey: tmdbKey,
    config: {
      sources: parseSources(settings.sources),
      videoProvider: String(settings.videoProvider || "").trim(),
      languages: parseLanguages(settings.languages)
    },
    shareCode: String(settings.shareCode || "").trim()
  };

  return withTimeout(
    fetch(base + "/api/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload)
    }).then(function (response) {
      if (!response.ok) throw new Error("Bridge answered HTTP " + response.status);
      return response.json();
    }),
    REQUEST_TIMEOUT_MS
  )
    .then(function (data) {
      var list = data && data.streams && data.streams.length ? data.streams : [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var item = list[i] || {};
        if (!item.url) continue;
        var url = String(item.url);
        if (url.charAt(0) === "/") url = base + url;
        var entry = {
          name: item.name || "Audio Bridge",
          title: item.title || item.name || "Audio Bridge",
          description: item.description || item.title || "",
          url: url,
          quality: item.quality || "",
          language: item.language || "",
          provider: item.provider || "Audio Bridge",
          type: item.type || "hls"
        };
        if (item.headers && typeof item.headers === "object") entry.headers = item.headers;
        if (item.subtitles && item.subtitles.length) entry.subtitles = item.subtitles;
        out.push(entry);
      }
      return out;
    })
    .catch(function (error) {
      console.error("[AudioBridge] " + (error && error.message ? error.message : String(error)));
      return [];
    });
}

module.exports = {
  onSettings: onSettings,
  getStreams: getStreams
};
