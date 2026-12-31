'use strict';

/**
 * FFmpeg merge manager.
 *
 * One merge job = one ffmpeg process that reads the chosen video stream plus
 * one audio stream per selected language, copies the video (no re-encode),
 * converts the audio to AAC, and writes a local HLS set:
 *
 *   stream_0.m3u8        video
 *   stream_1..N.m3u8     audio (one per language)
 *   seg_<v>_<nnnnn>.ts   segments
 *
 * The bridge serves its own master.m3u8 that links the audio renditions, so
 * players show an audio track menu with language names and provider names.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { DEFAULT_UA, headerValue, headersKey, HttpError } = require('./util');

const MIME_BY_EXT = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.aac': 'audio/aac',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkBinary(bin) {
  if (!bin) return false;
  try {
    const result = spawnSync(bin, ['-version'], { timeout: 8000, stdio: 'ignore' });
    return result.status === 0;
  } catch (error) {
    return false;
  }
}

function connectionArgs(url, headers) {
  if (!/^https?:\/\//i.test(String(url || ''))) return [];
  const args = [];
  const userAgent = headerValue(headers, 'user-agent') || DEFAULT_UA;
  args.push('-user_agent', userAgent);
  const lines = [];
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === 'user-agent') continue;
    const clean = String(value).replace(/[\r\n]+/g, ' ').trim();
    if (clean) lines.push(key + ': ' + clean);
  }
  if (lines.length) args.push('-headers', lines.join('\r\n') + '\r\n');
  return args;
}

function buildFfmpegArgs(job) {
  const args = ['-hide_banner', '-loglevel', 'warning', '-y'];
  args.push(...connectionArgs(job.video.url, job.video.headers), '-i', job.video.url);

  let inputIndex = 1;
  const audioMaps = [];
  for (const audio of job.audios) {
    if (audio.self) {
      audioMaps.push('0:a:0');
    } else {
      args.push(...connectionArgs(audio.url, audio.headers), '-i', audio.url);
      audioMaps.push(inputIndex + ':a:0');
      inputIndex += 1;
    }
  }

  args.push('-map', '0:v:0');
  for (const map of audioMaps) args.push('-map', map);

  args.push(
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ac', '2',
    '-f', 'hls',
    '-hls_time', '6',
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-max_muxing_queue_size', '2048',
    '-var_stream_map', ['v:0,agroup:aud', ...job.audios.map((_, index) => 'a:' + index + ',agroup:aud')].join(' '),
    '-hls_segment_filename', path.join(job.dir, 'seg_%v_%05d.ts'),
    path.join(job.dir, 'stream_%v.m3u8'),
  );
  return args;
}

function escapeAttr(value) {
  return String(value == null ? '' : value).replace(/[\r\n"]+/g, "'").slice(0, 120);
}

function buildMasterPlaylist(job) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  job.audios.forEach((audio, index) => {
    const name = (audio.langName || audio.lang || 'Audio') + ' - ' + (audio.providerName || 'Provider');
    lines.push(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="' + escapeAttr(name) + '",LANGUAGE="' + escapeAttr(audio.lang || 'und') + '",DEFAULT=' + (index === 0 ? 'YES' : 'NO') + ',AUTOSELECT=YES,CHANNELS="2",URI="stream_' + (index + 1) + '.m3u8"',
    );
  });
  lines.push('#EXT-X-STREAM-INF:BANDWIDTH=8000000,AUDIO="aud"');
  lines.push('stream_0.m3u8');
  return lines.join('\n') + '\n';
}

class MergeManager {
  constructor(options = {}) {
    this.mergesDir = path.join(options.dataDir || path.join(process.cwd(), 'data'), 'merges');
    this.ffmpegPath = options.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg';
    this.ffprobePath = options.ffprobePath || process.env.FFPROBE_PATH || 'ffprobe';
    this.maxJobs = Math.max(1, Number(options.maxJobs) || 3);
    this.jobs = new Map();
    this.probeCache = new Map();
    this._ffmpegOk = undefined;
    this._ffprobeOk = undefined;

    try {
      fs.mkdirSync(this.mergesDir, { recursive: true });
      for (const name of fs.readdirSync(this.mergesDir)) {
        const leftover = path.join(this.mergesDir, name);
        try {
          if (Date.now() - fs.statSync(leftover).mtimeMs > 30 * 60 * 1000) fs.rmSync(leftover, { recursive: true, force: true });
        } catch (error) {
          /* ignore */
        }
      }
    } catch (error) {
      /* ignore */
    }

    this.cleanupTimer = setInterval(() => this.cleanup(), 60 * 1000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  ffmpegAvailable() {
    if (this._ffmpegOk === undefined) this._ffmpegOk = checkBinary(this.ffmpegPath);
    return this._ffmpegOk;
  }

  ffprobeAvailable() {
    if (this._ffprobeOk === undefined) this._ffprobeOk = checkBinary(this.ffprobePath);
    return this._ffprobeOk;
  }

  /** Probe one stream URL with ffprobe. Results are cached for 5 minutes. */
  async probe(url, headers, timeoutMs = 12000) {
    if (!this.ffprobeAvailable()) return { ok: false, error: 'ffprobe is not available' };
    const key = String(url) + '|' + headersKey(headers);
    const hit = this.probeCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    const args = [
      '-v', 'error',
      ...connectionArgs(url, headers),
      '-show_entries', 'stream=codec_type,codec_name:format=duration',
      '-of', 'json',
      url,
    ];
    const result = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let done = false;
      let child;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      let timer = null;
      try {
        child = spawn(this.ffprobePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        resolve({ ok: false, error: error.message || String(error) });
        return;
      }
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (error) {
          /* ignore */
        }
        finish({ ok: false, error: 'ffprobe timed out' });
      }, timeoutMs);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('error', (error) => finish({ ok: false, error: error.message || String(error) }));
      child.on('close', (code) => {
        if (code !== 0) {
          finish({ ok: false, error: (stderr || 'ffprobe exit code ' + code).trim().slice(0, 300) });
          return;
        }
        try {
          const data = JSON.parse(stdout);
          const streams = Array.isArray(data.streams) ? data.streams : [];
          const video = streams.find((s) => s.codec_type === 'video');
          const audio = streams.find((s) => s.codec_type === 'audio');
          finish({
            ok: true,
            hasVideo: !!video,
            hasAudio: !!audio,
            videoCodec: video ? video.codec_name || '' : '',
            audioCodec: audio ? audio.codec_name || '' : '',
            duration: data.format && data.format.duration ? Number(data.format.duration) : null,
          });
        } catch (error) {
          finish({ ok: false, error: 'ffprobe returned invalid data' });
        }
      });
    });

    if (this.probeCache.size > 500) this.probeCache.clear();
    this.probeCache.set(key, { value: result, expires: Date.now() + 5 * 60 * 1000 });
    return result;
  }

  createJob({ video, audios }) {
    if (!this.ffmpegAvailable()) {
      throw new Error('ffmpeg is not available. Install ffmpeg or set FFMPEG_PATH.');
    }
    const id = crypto.randomBytes(8).toString('hex');
    const dir = path.join(this.mergesDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const job = {
      id,
      dir,
      video,
      audios,
      proc: null,
      error: null,
      stderrTail: '',
      exitCode: null,
      stopping: false,
      createdAt: Date.now(),
      lastAccess: Date.now(),
    };
    job.args = buildFfmpegArgs(job);
    const proc = spawn(this.ffmpegPath, job.args, { stdio: ['ignore', 'ignore', 'pipe'] });
    job.proc = proc;
    proc.stderr.on('data', (chunk) => {
      job.stderrTail = (job.stderrTail + chunk.toString()).slice(-4000);
    });
    proc.on('error', (error) => {
      job.error = error.message || String(error);
    });
    proc.on('exit', (code) => {
      job.exitCode = code;
      if (code !== 0 && code !== null && !job.stopping) {
        const tail = job.stderrTail.trim().split('\n').slice(-3).join(' | ');
        job.error = job.error || 'ffmpeg exited with code ' + code + (tail ? ': ' + tail : '');
      }
    });
    this.jobs.set(id, job);
    this.enforceLimit();
    return job;
  }

  enforceLimit() {
    while (this.jobs.size > this.maxJobs) {
      let oldest = null;
      for (const job of this.jobs.values()) {
        if (job.id === '') continue;
        if (!oldest || job.createdAt < oldest.createdAt) oldest = job;
      }
      if (!oldest) break;
      this.stopJob(oldest);
    }
  }

  stopJob(job) {
    if (!job || job.stopping) return;
    job.stopping = true;
    try {
      job.proc.kill('SIGTERM');
    } catch (error) {
      /* ignore */
    }
    const killTimer = setTimeout(() => {
      try {
        job.proc.kill('SIGKILL');
      } catch (error) {
        /* ignore */
      }
    }, 1500);
    if (killTimer.unref) killTimer.unref();
    try {
      fs.rmSync(job.dir, { recursive: true, force: true });
    } catch (error) {
      /* ignore */
    }
    this.jobs.delete(job.id);
  }

  cleanup() {
    const now = Date.now();
    for (const job of Array.from(this.jobs.values())) {
      const idle = now - job.lastAccess;
      if ((job.exitCode !== null && idle > 5 * 60 * 1000) || idle > 20 * 60 * 1000) {
        this.stopJob(job);
      }
    }
  }

  destroy() {
    clearInterval(this.cleanupTimer);
    for (const job of Array.from(this.jobs.values())) this.stopJob(job);
  }

  masterPlaylist(job) {
    return buildMasterPlaylist(job);
  }

  /**
   * @returns {Promise<{body?: string, filePath?: string, contentType: string, cacheControl: string}>}
   */
  async handleFile(jobId, file) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) throw new HttpError(404, 'Merge session not found or expired.');
    const name = String(file || '');
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..')) throw new HttpError(400, 'Bad file name.');
    job.lastAccess = Date.now();

    if (name === 'master.m3u8') {
      if (job.error && !fs.existsSync(path.join(job.dir, 'stream_0.m3u8'))) {
        throw new HttpError(502, 'Merge failed: ' + job.error);
      }
      return {
        body: this.masterPlaylist(job),
        contentType: MIME_BY_EXT['.m3u8'],
        cacheControl: 'no-store',
      };
    }

    const target = path.resolve(job.dir, name);
    if (!target.startsWith(path.resolve(job.dir) + path.sep)) throw new HttpError(400, 'Bad file name.');
    const deadline = Date.now() + 30000;
    while (!fs.existsSync(target)) {
      if (job.error && job.exitCode !== null) throw new HttpError(502, 'Merge failed: ' + job.error);
      if (job.exitCode !== null && job.exitCode === 0) throw new HttpError(404, 'File not found.');
      if (Date.now() > deadline) throw new HttpError(504, 'The merge is still starting. Try again.');
      await sleep(120);
    }
    return {
      filePath: target,
      contentType: MIME_BY_EXT[path.extname(name).toLowerCase()] || 'application/octet-stream',
      cacheControl: 'no-store',
    };
  }
}

module.exports = { MergeManager, buildMasterPlaylist, buildFfmpegArgs, connectionArgs };
