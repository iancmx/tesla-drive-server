'use strict';
/*
 * v2 pass-through API — see docs/ARCHITECTURE-V2.md.
 *
 * Providers resolve the source's own stream URLs, the media endpoint
 * relays byte ranges between the source and the car (media hosts send
 * no CORS headers a browser could use, so a same-origin relay is
 * required), and the client demuxes + decodes with WebCodecs. On the
 * main paths H.264/AAC passes through untouched; the exceptions are
 * the HLS fMP4 feeder (flattens a server's HLS transcode back into
 * one fragmented-MP4 stream), the YouTube live remux (HLS/TS live
 * manifests stream-copied to fragmented MP4), the Jellyfin remux pipe
 * for a source that will not serve MP4 (stream copy into fragmented
 * MP4, audio to AAC only when needed, HEVC video re-encoded to
 * H.264), and ffmpeg subtitle extraction for embedded tracks the
 * Jellyfin server will not extract itself.
 *
 * Clean-room implementation; concepts are the standard web-player
 * approach. Providers: youtube (yt-dlp), jellyfin (its own API).
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { URL } = require('url');
const { spawn } = require('child_process');
const { createLimiter, hostIsPrivate, validatePublicUrl } = require('./limit');

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const WATCH_URL = (id) => 'https://www.youtube.com/watch?v=' + id;

// Credential-bearing query params must never reach the logs.
// Jellyfin/Remux spells it ApiKey in stream URLs and api_key in
// image URLs — a filter for only one spelling leaks the other
// (the stream-info params log did exactly that). Session ids are
// capabilities too, so they go as well.
const SECRET_PARAM_RE = /api_?key|token|session|auth|password|secret/i;
function redactSecrets(text) {
  return String(text).replace(
    /((?:^|[\s?&])(?:api_?key|access_?token|token|play_?session_?id|session_?id|auth|password|secret)=)[^&\s'"]+/gim,
    '$1<redacted>');
}

// ---------------------------------------------------------------------
// Media token store: token -> { url, mime, refresh, expiresAt }
// A token is a capability: unguessable, short-lived, single-purpose.
// ---------------------------------------------------------------------
const mediaTokens = new Map();
const MEDIA_TOKEN_TTL_MS = 30 * 60 * 1000;
const MEDIA_TOKEN_MAX = 500;

function putMediaToken(entry) {
  if (mediaTokens.size >= MEDIA_TOKEN_MAX) {
    // Evict the oldest entries (Map preserves insertion order).
    const drop = mediaTokens.size - MEDIA_TOKEN_MAX + 1;
    let i = 0;
    for (const k of mediaTokens.keys()) { if (i++ >= drop) break; mediaTokens.delete(k); }
  }
  const token = crypto.randomBytes(18).toString('base64url');
  mediaTokens.set(token, { ...entry, expiresAt: Date.now() + MEDIA_TOKEN_TTL_MS });
  return token;
}

function getMediaToken(token) {
  const e = mediaTokens.get(token);
  if (!e) return null;
  if (Date.now() > e.expiresAt) { mediaTokens.delete(token); return null; }
  return e;
}

// Minimal HTTP(S) request helper returning the response stream.
function openUpstream(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || undefined,
      path: u.pathname + u.search, method,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', ...headers },
    }, (up) => resolve({ req, up }));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function fetchJson(urlStr, opts = {}) {
  const { up } = await openUpstream(urlStr, opts);
  const chunks = [];
  await new Promise((resolve, reject) => {
    up.on('data', (c) => chunks.push(c));
    up.on('end', resolve);
    up.on('error', reject);
  });
  const text = Buffer.concat(chunks).toString('utf8');
  if (up.statusCode < 200 || up.statusCode >= 300) {
    const e = new Error('HTTP ' + up.statusCode + ' from ' + new URL(urlStr).host);
    e.status = up.statusCode;
    e.body = text.slice(0, 300);
    throw e;
  }
  // 204/empty-body success responses (Jellyfin progress reports)
  // are not JSON; treating them as parse failures made every
  // progress report log FAILED even though it landed.
  if (!text.trim()) return null;
  return JSON.parse(text);
}

// ---------------------------------------------------------------------
// registerV2(app, { ytDlp, ffmpegLimit, fetchFeed, mapFlatEntry })
//   ytDlp: server.js's wrapper — (args, timeoutMs, maxBuffer) =>
//          Promise<stdout>, rejecting with .type/.stderr on failure.
//   ffmpegLimit: shared ffmpeg-slot limiter (see ffLimit below).
//   fetchFeed: personalized-feed fetcher (see below).
//   mapFlatEntry: server.js's yt-dlp flat-entry -> grid item mapper,
//          shared so the search fallback maps entries identically.
// ---------------------------------------------------------------------
function registerV2(app, { ytDlp, ffmpegLimit, fetchFeed, mapFlatEntry }) {
  // fetchFeed: server.js's personalized-feed fetcher (kind) =>
  // Promise<results>; the /api/v2/home fallback reuses it instead
  // of duplicating the yt-dlp feed call. Optional — without it the
  // home endpoint skips the For You step and goes straight to the
  // trending fallback indicator.
  // server.js parses JSON per-route; the v2 POST endpoints need it too.
  app.use('/api/v2', express.json({ limit: '64kb' }));
  // ffmpeg slots are shared with server.js (max 2 concurrent remux /
  // subtitle-extraction jobs). A test or standalone caller that does
  // not pass one gets a local limiter with the same shape.
  const ffLimit = ffmpegLimit || createLimiter(2, 10000);
  // Live remuxes are stream-copy only (no re-encode, near-zero CPU),
  // so they get their own small limiter: one live play spawns two
  // ffmpeg processes (one per feed), and sharing the Jellyfin
  // limiter would let a single live play block both remux/subtitle
  // slots. Two slots = one live play at a time; a second live play
  // gets 503 'busy' rather than queueing behind Jellyfin work.
  const liveFfLimit = createLimiter(2, 10000);
  // Feeder session ids in logs: two feeders for the same item
  // routinely overlap (a superseded session's close propagates
  // through the proxies tens of seconds late), and without ids
  // their log lines interleave into a false story — 2026-12-21
  // a dead session's segment_00007 timeout read as the live
  // session (entry seg#114) dying.
  let hlsFeederSeq = 0;

  // ---- media range proxy -------------------------------------------
  // Remux pipe: the source serves a container the player cannot
  // demux (Matroska from a Jellyfin that will not transcode), so
  // ffmpeg stream-copies it into fragmented MP4 on the fly. Video is
  // never re-encoded when it is already H.264; audio is copied when
  // AAC and converted otherwise. Input seeking (-ss before -i)
  // starts mid-file; the fragmented-MP4 muxer normalizes output
  // timestamps to ~0 regardless of offset flags (verified), so the
  // client shifts chunk timestamps by the reported timeOffset to
  // stay on the source's absolute timeline.
  // Byte-range seeking is impossible on a pipe: the client restarts
  // playback at the target time instead (seekMode 'restart').
  async function proxyRemux(req, res, entry) {
    const start = Math.max(0, Number(entry.startSec) || 0);
    const args = ['-hide_banner', '-loglevel', 'error'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', entry.url,
      '-map', '0:v:0',
      '-map', entry.audioIndex != null ? '0:' + entry.audioIndex : '0:a:0');
    if (entry.videoCodec === 'h264') args.push('-c:v', 'copy');
    else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23');
    if (entry.audioCodec === 'aac') args.push('-c:a', 'copy');
    else args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');
    args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-frag_duration', '2000000',
      '-f', 'mp4', 'pipe:1');
    return proxyFfmpegRemux(req, res, {
      // ffmpeg slot (max 2 concurrent remux/extraction jobs): without
      // it, parallel plays of HEVC titles could each spawn a full
      // libx264 re-encode and pin Tower's CPU (audit 2026-12-14).
      limiter: ffLimit, label: 'remux', args,
      startLog: '[v2] remux start at=' + start + 's v=' + (entry.videoCodec || '?') +
        ' a=' + (entry.audioCodec || '?') + ' path=' + (() => { try { return new URL(entry.url).pathname; } catch (e) { return '?'; } })(),
      doneLog: 'remux done',
    });
  }


  // ---- YouTube live remux ----------------------------------------
  // Live streams arrive as HLS playlists of MPEG-TS segments (no
  // EXT-X-MAP, no fMP4), so the fMP4-only feeder cannot play them.
  // ffmpeg reads the manifest directly and stream-copies it into
  // fragmented MP4: video and audio are never re-encoded (H.264/AAC
  // in, same out). Two processes per play — one per feed — because
  // the player wants separate video/audio byte streams. Each reads
  // the same manifest within milliseconds, so both start on the
  // same segment (verified in the rig: identical first sq=).
  // The TS audio is ADTS-framed; copying it to MP4 needs the
  // aac_adtstoasc bitstream filter, or the muxer dies on the first
  // audio packet ("Malformed AAC bitstream"). -re paces the reads
  // to realtime (see below). When the stream ends the playlist
  // gains EXT-X-ENDLIST,
  // ffmpeg exits 0, the pipe ends, and the client shows "Stream
  // ended". A non-zero exit is a failure, not an ending; it still
  // ends the pipe (the client cannot tell them apart yet), but the
  // exit code is logged here so it stays visible.
  async function proxyLiveRemux(req, res, entry) {
    const track = entry.track === 'audio' ? 'audio' : 'video';
    // -re paces packet reads to realtime. Without it the HLS
    // demuxer dumps the whole DVR window in bursts and then waits
    // 10-25s for the playlist to advance — the byte flow stalls
    // long enough to underrun the player's buffer at startup
    // (measured in the rig: 790KB, then nothing for 25s). With -re
    // the output is a steady ~256KB fragment every ~5s. The cost
    // is ~15s more behind the live edge (the demuxer starts 3
    // segments back and -re will not race ahead to catch up), which
    // is invisible to the viewer.
    const args = ['-hide_banner', '-loglevel', 'error', '-re', '-i', entry.url];
    if (track === 'video') args.push('-map', '0:v:0', '-c:v', 'copy', '-an');
    else args.push('-map', '0:a:0', '-c:a', 'copy', '-bsf:a', 'aac_adtstoasc', '-vn');
    args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-frag_duration', '2000000',
      '-f', 'mp4', 'pipe:1');
    return proxyFfmpegRemux(req, res, {
      limiter: liveFfLimit, label: 'live remux', args,
      startLog: '[v2] live remux start track=' + track + ' path=' + (() => { try { return new URL(entry.url).pathname; } catch (e) { return '?'; } })(),
      doneLog: 'live remux done track=' + track,
    });
  }

  // Shared skeleton for the two ffmpeg remux pipes above: headers,
  // HEAD, limiter slot (busy -> 503), spawn, stderr-tail logging,
  // pipe to the client, SIGKILL on client disconnect. The callers
  // own everything kind-specific: limiter choice, ffmpeg args, and
  // the exact log lines (label / startLog / doneLog).
  async function proxyFfmpegRemux(req, res, { limiter, label, args, startLog, doneLog }) {
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') return res.end();
    let releaseFfmpeg = null;
    try {
      releaseFfmpeg = await limiter.acquire();
    } catch (e) {
      if (!res.headersSent) res.status(503).json({ ok: false, error: 'busy', detail: 'Server is busy — try again in a moment.' });
      return;
    }
    let released = false;
    const releaseOnce = () => { if (!released) { released = true; releaseFfmpeg(); } };
    const ff = spawn(process.env.FFMPEG || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const t0 = Date.now();
    let sent = 0;
    let errTail = '';
    ff.stderr.on('data', (c) => { errTail = (errTail + c.toString()).slice(-600); });
    ff.stdout.on('data', (c) => { sent += c.length; });
    console.log(startLog);
    ff.on('error', (e) => {
      console.error('[v2] ' + label + ' spawn failed: ' + e.message);
      releaseOnce();
      if (!res.headersSent) res.status(502).json({ ok: false, error: 'remux-unavailable' });
      else res.destroy();
    });
    ff.on('close', (code) => {
      console.log('[v2] ' + doneLog + ' code=' + code + ' sent=' + sent + ' in ' + (Date.now() - t0) + 'ms' +
        (code && errTail ? ' err=' + redactSecrets(errTail).replace(/\s+/g, ' ').slice(0, 300) : ''));
      releaseOnce();
      if (!res.writableEnded) res.end();
    });
    ff.stdout.pipe(res);
    req.on('close', () => { releaseOnce(); try { ff.kill('SIGKILL'); } catch (e) {} });
  }


  // ---- HLS fMP4 feeder ---------------------------------------------
  // The server (Remux/Jellyfin) does the remux/transcode into HLS
  // fMP4 segments; this endpoint flattens master -> variant -> init +
  // segments back into the single fragmented-MP4 byte stream the
  // player demuxes. Segment fetches stay server-side (the car
  // browser cannot read them cross-origin), the playlist is polled
  // while the transcode session grows it, and seeking restarts
  // playback at the target time like the remux pipe.
  async function fetchUpstream(urlStr, { headers = {}, redirects = 3 } = {}) {
    let url = urlStr;
    for (;;) {
      const { req, up } = await openUpstream(url, { headers });
      if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location && redirects > 0) {
        redirects--;
        const next = new URL(up.headers.location, url).href;
        // A redirect is a second fetch to a host the caller never
        // named — it must pass the same SSRF guard (audit 2026-12-14).
        if (await hostIsPrivate(new URL(next).hostname)) {
          up.resume();
          throw new Error('redirect to private host');
        }
        url = next;
        up.resume();
        continue;
      }
      return { req, up, url };
    }
  }
  async function fetchTextAuth(urlStr, token) {
    return fetchTextHeaders(urlStr, token ? { 'X-Emby-Token': token } : {});
  }
  async function fetchTextHeaders(urlStr, headers) {
    // Bounded: a playlist fetch that hangs forever leaves the
    // feeder zombie (keepalives flowing, no segments, no error)
    // and the client buffering against a frozen picture. The
    // feeder's playlist retry loop can only retry what fails.
    let playlistTimedOut = false;
    const pendingFetch = fetchUpstream(urlStr, { headers });
    pendingFetch.then((f) => {
      if (playlistTimedOut) { try { f.req.destroy(); } catch (e) {} }
    }).catch(() => {});
    let fetched;
    try {
      fetched = await Promise.race([
        pendingFetch,
        new Promise((_, reject) => setTimeout(() => reject(new Error('playlist fetch timeout')), 15000)),
      ]);
    } catch (e) {
      playlistTimedOut = true;
      throw e;
    }
    const { up, url } = fetched;
    const chunks = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { fetched.req.destroy(); } catch (e) {}
        reject(new Error('playlist fetch timeout'));
      }, 15000);
      up.on('data', (c) => chunks.push(c));
      up.on('end', () => { clearTimeout(timer); resolve(); });
      up.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    if (up.statusCode < 200 || up.statusCode >= 300) {
      throw new Error('HTTP ' + up.statusCode + ' from ' + new URL(urlStr).pathname);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), url };
  }
  // First variant URI of a master playlist, resolved absolute. A
  // playlist that is already a variant (has segments / EXT-X-MAP)
  // resolves to itself.
  function hlsVariantUrl(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        for (let j = i + 1; j < lines.length; j++) {
          const uri = lines[j].trim();
          if (uri && !uri.startsWith('#')) return new URL(uri, baseUrl).href;
        }
      }
    }
    return baseUrl;
  }
  function parseVariantPlaylist(text, baseUrl) {
    let initUri = null;
    const segments = []; // {url, dur, start} — start = cumulative EXTINF
    let ended = false;
    let mediaSequence = 0;
    let pendingDur = null;
    let cum = 0;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('#EXT-X-MAP:')) {
        const m = /URI="([^"]+)"/.exec(line);
        if (m) initUri = new URL(m[1], baseUrl).href;
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      } else if (line.startsWith('#EXTINF:')) {
        pendingDur = parseFloat(line.slice('#EXTINF:'.length)) || 0;
      } else if (line === '#EXT-X-ENDLIST') {
        ended = true;
      } else if (line && !line.startsWith('#')) {
        const dur = pendingDur == null ? 6 : pendingDur;
        segments.push({ url: new URL(line, baseUrl).href, dur, start: cum });
        cum += dur;
        pendingDur = null;
      }
    }
    return { initUri, segments, ended, mediaSequence, totalDur: cum };
  }
  // Where playback should enter this playlist for a resume/seek
  // target. Two server shapes exist: a full-length playlist from
  // segment 0 (Remux/Jellyfin — the first segment REQUEST decides
  // where ffmpeg starts, so entering at segment 0 plays from the
  // beginning no matter what StartTimeTicks said), and a playlist
  // that already starts at the seek point (media sequence > 0).
  // Returns the index of the first segment to send and its content
  // start time, or null when the playlist has not grown far enough
  // to tell yet.
  function hlsEntryPoint(parsed, startSec) {
    if (!parsed.segments.length) return null;
    if (startSec <= 0 || parsed.mediaSequence > 0) {
      return { index: 0, contentStart: parsed.mediaSequence > 0 ? startSec : 0 };
    }
    for (let i = 0; i < parsed.segments.length; i++) {
      const seg = parsed.segments[i];
      if (seg.start + seg.dur > startSec) return { index: i, contentStart: seg.start };
    }
    return parsed.ended
      ? { index: parsed.segments.length - 1, contentStart: parsed.segments[parsed.segments.length - 1].start }
      : null;
  }
  // Verify an HLS offer really carries fMP4 segments (not MPEG-TS):
  // fetch master -> variant, wait briefly for the init segment to
  // appear while the transcode session starts, sniff its magic.
  // Fetching the master also starts/pre-warms the session, which is
  // keyed by PlaySessionId and reused by the feeder.

  async function verifyHlsFmp4(masterUrl, token, startSec) {
    try {
      const master = await fetchTextAuth(masterUrl, token);
      const variantUrl = hlsVariantUrl(master.text, master.url);
      const deadline = Date.now() + 12000;
      for (;;) {
        const variant = await fetchTextAuth(variantUrl, token);
        const parsed = parseVariantPlaylist(variant.text, variant.url);
        if (parsed.initUri) {
          const { up } = await fetchUpstream(parsed.initUri, {
            headers: { ...(token ? { 'X-Emby-Token': token } : {}), Range: 'bytes=0-65535' },
          });
          const chunks = [];
          let total = 0;
          await new Promise((resolve) => {
            up.on('data', (c) => { chunks.push(c); total += c.length; if (total >= 16) { up.destroy(); resolve(); } });
            up.on('end', resolve);
            up.on('error', resolve);
            up.on('close', resolve);
          });
          const buf = Buffer.concat(chunks);
          if (!(buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp')) {
            return { verdict: 'not-fmp4' };
          }
          const entry = hlsEntryPoint(parsed, startSec || 0);
          console.log('[v2] hls verify mediaSeq=' + parsed.mediaSequence +
            ' segments=' + parsed.segments.length + ' totalDur=' + Math.round(parsed.totalDur) +
            's entry=' + (entry ? ('seg#' + entry.index + ' at ' + Math.round(entry.contentStart) + 's') : 'not-grown-yet'));
          return { verdict: 'fmp4', contentStart: entry ? entry.contentStart : null };
        }
        if (parsed.segments.length && !parsed.initUri) return { verdict: 'ts-segments' };
        if (Date.now() > deadline) return { verdict: 'no-init-yet' };
        await new Promise((r) => setTimeout(r, 1000));
      }
    } catch (e) {
      return { verdict: 'error:' + e.message.slice(0, 60) };
    }
  }
  async function proxyHls(req, res, entry) {
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') return res.end();
    const t0 = Date.now();
    const feederId = ++hlsFeederSeq;
    let sent = 0;
    let closed = false;
    req.on('close', () => { closed = true; });
    res.on('close', () => { closed = true; });
    // Keepalive + pacing (2026-12-17): the proxies between Tower
    // and the client (Nginx Proxy Manager, Cloudflare) buffer this
    // stream, so the feeder races hundreds of seconds ahead of
    // playback and demands segments Remux has not produced yet.
    // Those fetches stall (25s timeouts, in-order retries), and
    // during a stall no bytes flow, so once the buffered data
    // drains the idle connection is cut by a proxy timeout and
    // the client dies with "network error" (seen live 2026-12-17:
    // segment_00096 fetched while playback was at 232s, repeated
    // stalls, error after ~8 minutes, several restarts). Guards:
    //  - Pacing: never fetch a segment more than ~90s ahead of
    //    plausible playback position (startSec + elapsed wall
    //    time; pauses only make the true position smaller, and
    //    seeks start a fresh feeder with a fresh startSec).
    //  - Keepalive: during any no-bytes period (segment retry,
    //    pacing wait, playlist poll) emit an MP4 `free` box every
    //    ~15s so the connection never idles long enough to be
    //    cut. Demuxers skip free boxes; they are emitted only
    //    between segments, never inside one, and never before
    //    the init segment has gone out.
    let lastWriteAt = Date.now();
    let initSent = false;
    let writingSegment = false;
    let keepalives = 0;
    let keepaliveStallLogged = false;
    let pacingLogged = false;
    const FREE_BOX = Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]); // size 8, 'free'
    const keepaliveTimer = setInterval(() => {
      if (closed || !initSent || writingSegment || res.writableEnded) return;
      if (Date.now() - lastWriteAt < 15000) return;
      try { res.write(FREE_BOX); } catch (e) { return; }
      sent += FREE_BOX.length;
      lastWriteAt = Date.now();
      keepalives++;
      if (!keepaliveStallLogged) {
        keepaliveStallLogged = true;
        console.log('[v2] hls feeder keepalive id=' + feederId + ': free box every 15s while waiting for a segment');
      }
    }, 5000);
    const writeAll = (buf) => new Promise((resolve) => {
      if (closed) return resolve(false);
      sent += buf.length;
      lastWriteAt = Date.now();
      if (res.write(buf)) return resolve(true);
      // Backpressure wait must also wake on close: a client that
      // disconnects while the socket buffer is full may never
      // emit 'drain', leaving this promise — and the feeder —
      // pending forever with no done log.
      const done = (ok) => {
        res.removeListener('drain', onDrain);
        res.removeListener('close', onClose);
        resolve(ok && !closed);
      };
      const onDrain = () => done(true);
      const onClose = () => done(false);
      res.once('drain', onDrain);
      res.once('close', onClose);
    });
    console.log('[v2] hls feeder start id=' + feederId + ' startSec=' + Math.round(entry.startSec || 0) +
      ' path=' + (() => { try { return new URL(entry.url).pathname; } catch (e) { return '?'; } })());
    try {
      const master = await fetchTextAuth(entry.url, entry.token);
      const variantUrl = hlsVariantUrl(master.text, master.url);
      const sentUris = new Set();
      let failures = 0;
      let loggedPlaylist = false;
      let segLogCount = 0;
      for (;;) {
        if (closed) break;
        let parsed;
        try {
          const variant = await fetchTextAuth(variantUrl, entry.token);
          parsed = parseVariantPlaylist(variant.text, variant.url);
          failures = 0;
        } catch (e) {
          if (++failures > 10) throw e;
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        if (!initSent && parsed.initUri) {
          const { up } = await fetchUpstream(parsed.initUri, {
            headers: entry.token ? { 'X-Emby-Token': entry.token } : {},
          });
          if (up.statusCode < 200 || up.statusCode >= 300) throw new Error('init segment HTTP ' + up.statusCode);
          writingSegment = true;
          for await (const chunk of up) { if (!await writeAll(chunk)) break; }
          writingSegment = false;
          initSent = true;
        }
        // Enter the playlist at the resume/seek target: on a
        // full-length playlist the first segment requested is
        // where the server starts ffmpeg, so segments before the
        // target are never requested at all.
        const entryPoint = hlsEntryPoint(parsed, entry.startSec || 0);
        if (!loggedPlaylist) {
          loggedPlaylist = true;
          console.log('[v2] hls feeder playlist id=' + feederId + ' mediaSeq=' + parsed.mediaSequence +
            ' segments=' + parsed.segments.length + ' ended=' + parsed.ended +
            ' first=' + (parsed.segments[0] ? new URL(parsed.segments[0].url).pathname : '-') +
            ' entry=' + (entryPoint ? ('seg#' + entryPoint.index + ' at ' + Math.round(entryPoint.contentStart) + 's') : 'not-grown-yet'));
        }
        if (!entryPoint) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        let progressed = false;
        for (let i = entryPoint.index; i < parsed.segments.length; i++) {
          if (closed) break;
          const seg = parsed.segments[i];
          if (sentUris.has(seg.url)) continue;
          // Pacing (see the keepalive note at the top of
          // proxyHls): hold this fetch until the segment is no
          // more than ~90s ahead of plausible playback position.
          // seg.start is cumulative within the playlist window;
          // convert to content time via the entry point. The
          // wait is a no-bytes period, so the keepalive timer
          // covers it like any other.
          const segContentStart = entryPoint.contentStart +
            (seg.start - parsed.segments[entryPoint.index].start);
          let paceWaitMs = (segContentStart - 90 - (entry.startSec || 0)) * 1000 - (Date.now() - t0);
          if (paceWaitMs > 0 && !pacingLogged) {
            pacingLogged = true;
            console.log('[v2] hls feeder pacing id=' + feederId + ': holding segment fetches to ~90s ahead of playback');
          }
          while (!closed && paceWaitMs > 0) {
            await new Promise((r) => setTimeout(r, Math.min(paceWaitMs, 1000)));
            paceWaitMs = (segContentStart - 90 - (entry.startSec || 0)) * 1000 - (Date.now() - t0);
          }
          if (closed) break;
          // runtimeTicks tells the server this segment's exact
          // position (Jellyfin convention) so a transcode restart
          // seeks precisely instead of approximating by index.
          // Only add it when the playlist URI does not already
          // carry it: Remux's synthetic playlist includes
          // runtimeTicks itself, and a duplicated query parameter
          // makes its deserializer reject the request (HTTP 400 —
          // the 91-second stall, 2026-12-10).
          const segUrl = /[?&]runtimeTicks=/i.test(seg.url)
            ? seg.url
            : seg.url + (seg.url.includes('?') ? '&' : '?') +
              'runtimeTicks=' + Math.round(seg.start * 1e7) +
              '&actualSegmentLengthTicks=' + Math.round(seg.dur * 1e7);
          // In-order delivery: NEVER advance past a segment that
          // has not been sent. The old code `continue`d to the next
          // segment on a fetch timeout or a non-2xx, so the failed
          // segment only went out on the next playlist poll — after
          // every later segment. The player then got fragments whose
          // timestamps jumped forward past the missing span and later
          // backwards, and the video decoder stalled at the gap while
          // audio kept going (the 5-8 minute freeze, proven live in
          // the rig 2026-12-14: fragment order 1..50, 52..100, 51).
          // Retry THIS segment in place, with backoff; after 10
          // failed attempts re-poll the playlist (the session may
          // have died) and resume from the first unsent segment.
          // The 25s timeout also destroys the hung request — the old
          // Promise.race left it running unconsumed.
          const segT0 = Date.now();
          let up = null;
          let needRepoll = false;
          for (let attempt = 1; ; attempt++) {
            if (closed) break;
            let pendingReq = null;
            let fetchTimedOut = false;
            const pending = fetchUpstream(segUrl, { headers: entry.token ? { 'X-Emby-Token': entry.token } : {} });
            pending.then((f) => {
              pendingReq = f.req;
              // Headers arriving after the timeout already fired:
              // destroy now, or the hung request outlives its
              // retry and contends with it upstream.
              if (fetchTimedOut) { try { pendingReq.destroy(); } catch (_) {} }
            }).catch(() => {});
            let timer;
            try {
              const fetched = await Promise.race([
                pending,
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('segment fetch timeout')), 25000); }),
              ]);
              clearTimeout(timer);
              up = fetched.up;
            } catch (e) {
              clearTimeout(timer);
              fetchTimedOut = true;
              if (pendingReq) { try { pendingReq.destroy(); } catch (_) {} }
              pending.catch(() => {});
              console.log('[v2] hls feeder segment id=' + feederId + ' ' + new URL(seg.url).pathname +
                ' fetch failed after ' + (Date.now() - segT0) + 'ms: ' + e.message +
                ' (retrying same segment, attempt ' + attempt + ')');
              if (attempt >= 10) { needRepoll = true; break; }
              await new Promise((r) => setTimeout(r, Math.min(1000 * attempt, 5000)));
              continue;
            }
            if (segLogCount < 3) {
              segLogCount++;
              console.log('[v2] hls feeder segment ' + new URL(seg.url).pathname +
                ' HTTP ' + up.statusCode + ' after ' + (Date.now() - segT0) + 'ms');
            }
            if (up.statusCode >= 200 && up.statusCode < 300) break;
            // Segment not ready yet (session still producing it);
            // wait and retry THIS segment, not the next one.
            up.resume();
            console.log('[v2] hls feeder segment ' + new URL(seg.url).pathname +
              ' HTTP ' + up.statusCode + ' (retrying same segment, attempt ' + attempt + ')');
            if (attempt >= 10) { needRepoll = true; break; }
            await new Promise((r) => setTimeout(r, Math.min(1000 * attempt, 5000)));
          }
          if (closed) break;
          if (needRepoll) break;
          writingSegment = true;
          for await (const chunk of up) { if (!await writeAll(chunk)) break; }
          writingSegment = false;
          sentUris.add(seg.url);
          progressed = true;
          keepaliveStallLogged = false;
        }
        if (parsed.ended && parsed.segments.slice(entryPoint.index).every((s) => sentUris.has(s.url))) break;
        if (!progressed) await new Promise((r) => setTimeout(r, 1000));
      }
      console.log('[v2] hls feeder done id=' + feederId + ' sent=' + sent + ' keepalives=' + keepalives + ' in ' + (Date.now() - t0) + 'ms' + (closed ? ' (client closed)' : ''));
    } catch (e) {
      console.error('[v2] hls feeder failed id=' + feederId + ' sent=' + sent + ' keepalives=' + keepalives + ': ' + e.message);
    }
    clearInterval(keepaliveTimer);
    if (!res.writableEnded) res.end();
  }

  async function proxyMedia(req, res) {
    const entry = getMediaToken(req.params.token);
    if (!entry) return res.status(404).json({ ok: false, error: 'media-token-expired' });
    if (entry.kind === 'remux') return proxyRemux(req, res, entry);
    if (entry.kind === 'hls') return proxyHls(req, res, entry);
    if (entry.kind === 'live') return proxyLiveRemux(req, res, entry);
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    let retried = false;
    let redirects = 0;
    for (;;) {
      let up;
      try {
        ({ up } = await openUpstream(entry.url, { method: req.method, headers }));
      } catch (e) {
        if (!res.headersSent) res.status(502).json({ ok: false, error: 'upstream-unreachable' });
        return;
      }
      if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location && redirects < 3) {
        // Media hosts (Jellyfin especially) sometimes bounce the
        // stream URL to the real file location; follow it here so the
        // car only ever talks to this origin.
        redirects++;
        const loc = new URL(up.headers.location, entry.url).href;
        up.resume();
        entry.url = loc;
        continue;
      }
      if ((up.statusCode === 403 || up.statusCode === 410) && entry.refresh && !retried) {
        // Signed URLs expire; re-resolve once and retry transparently.
        retried = true;
        up.resume();
        try {
          entry.url = await entry.refresh();
          entry.expiresAt = Date.now() + MEDIA_TOKEN_TTL_MS;
          console.log('[v2] media token refreshed after upstream ' + up.statusCode);
          continue;
        } catch (e) {
          if (!res.headersSent) res.status(502).json({ ok: false, error: 'refresh-failed' });
          return;
        }
      }
      res.status(up.statusCode);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
        if (up.headers[h]) res.setHeader(h, up.headers[h]);
      }
      if (entry.mime && !up.headers['content-type']) res.setHeader('Content-Type', entry.mime);
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') { up.resume(); return res.end(); }
      // Delivery diagnostics: how many bytes actually left for the
      // client, and how the stream ended. A play that stalls in the
      // browser shows up here as a small `sent=` that never grows.
      const mediaT0 = Date.now();
      let mediaSent = 0;
      up.on('data', (ch) => { mediaSent += ch.length; });
      const mediaPath = (() => { try { return new URL(entry.url).pathname; } catch (e) { return '?'; } })();
      console.log('[v2] media start ' + up.statusCode + ' ' + (up.headers['content-type'] || entry.mime || '?') +
        ' len=' + (up.headers['content-length'] || '?') + ' range=' + (req.headers.range ? 'y' : 'n') + ' path=' + mediaPath);
      res.on('finish', () => {
        console.log('[v2] media done sent=' + mediaSent + ' in ' + (Date.now() - mediaT0) + 'ms path=' + mediaPath);
      });
      res.on('close', () => {
        if (!res.writableEnded) console.log('[v2] media aborted sent=' + mediaSent + ' in ' + (Date.now() - mediaT0) + 'ms path=' + mediaPath);
      });
      up.pipe(res);
      req.on('close', () => { try { up.destroy(); } catch (e) {} });
      return;
    }
  }
  app.get('/api/v2/media/:token', proxyMedia);
  app.head('/api/v2/media/:token', proxyMedia);

  // ---- YouTube provider --------------------------------------------
  // Resolve the DASH format set once; the refresh closures re-run the
  // same selection to mint a fresh signed URL for the same itag.
  async function resolveYouTubeFormats(videoId) {
    const out = await ytDlp(['-J', '--no-playlist', '--no-warnings', WATCH_URL(videoId)],
      45000, 32 * 1024 * 1024);
    return JSON.parse(out);
  }

  // A playable track is a direct media file, not a manifest. Some
  // videos expose HLS manifest entries in the format list whose codec
  // fields describe the underlying variant (avc1, real height, high
  // bitrate) — they outrank the direct formats in a naive sort, and
  // the player then feeds playlist text to the demuxer and buffers
  // forever (seen live 2026-12-09: itag 311, application/vnd.apple
  // .mpegurl). Direct googlevideo files carry protocol http/https;
  // manifests are m3u8_native / http_dash_segments and their URLs
  // contain the manifest path.
  function isDirectFile(f) {
    if (!f || !f.url || !/^https?:\/\//.test(f.url)) return false;
    if (f.protocol && f.protocol !== 'http' && f.protocol !== 'https') return false;
    if (/\.m3u8($|\?)|\/api\/manifest\//.test(f.url)) return false;
    return true;
  }

  // ---- Segment index (sidx) -----------------------------------------
  // A fragmented MP4 can carry a segment index near its head mapping
  // fragment start times to byte offsets. Handing that table to the
  // client lets a seek jump its download straight to the target
  // fragment instead of downloading everything in between (at a few
  // hundred KB/s a 4-minute skip otherwise takes minutes — the
  // download-through chase is the fallback for files without one).
  // Returns [{t, off}] or null.
  function parseSidx(buf) {
    let pos = 0;
    const frags = [];
    while (pos + 8 <= buf.length) {
      let size = buf.readUInt32BE(pos);
      const type = buf.toString('latin1', pos + 4, pos + 8);
      let hdr = 8;
      if (size === 1) { size = Number(buf.readBigUInt64BE(pos + 8)); hdr = 16; }
      if (size === 0 || size < hdr) break;
      if (type === 'moof') break;
      if (type === 'sidx') {
        const p = pos + hdr;
        const version = buf[p];
        const timescale = buf.readUInt32BE(p + 8);
        let t, off, q;
        if (version === 1) {
          t = Number(buf.readBigUInt64BE(p + 12)) / timescale;
          off = pos + size + Number(buf.readBigUInt64BE(p + 20));
          q = p + 28;
        } else {
          t = buf.readUInt32BE(p + 12) / timescale;
          off = pos + size + buf.readUInt32BE(p + 16);
          q = p + 20;
        }
        const refCount = buf.readUInt16BE(q + 2);
        q += 4;
        for (let i = 0; i < refCount; i++) {
          const refSize = buf.readUInt32BE(q) & 0x7fffffff;
          const dur = buf.readUInt32BE(q + 4) / timescale;
          frags.push({ t: +t.toFixed(3), off });
          t += dur; off += refSize; q += 12;
        }
      }
      pos += size;
    }
    return frags.length ? frags : null;
  }

  // Fetch the head of a media file and parse its sidx. Best-effort:
  // any failure just means the client falls back to the seek chase.
  async function fetchFragments(url) {
    try {
      const { up } = await fetchUpstream(url, { headers: { Range: 'bytes=0-4194303' } });
      if (up.statusCode !== 200 && up.statusCode !== 206) { up.resume(); return null; }
      const chunks = [];
      let size = 0;
      for await (const ch of up) {
        chunks.push(ch); size += ch.length;
        if (size >= 4 * 1024 * 1024) { try { up.destroy(); } catch (e) {} break; }
      }
      return parseSidx(Buffer.concat(chunks));
    } catch (e) { return null; }
  }

  function pickYouTubeTracks(info, quality) {
    const formats = (info.formats || []).filter(isDirectFile);
    const videos = formats
      .filter((f) => f.vcodec && f.vcodec.startsWith('avc1') && (!f.acodec || f.acodec === 'none') && f.height)
      .sort((a, b) => (b.height - a.height) || ((b.tbr || 0) - (a.tbr || 0)));
    const audios = formats
      .filter((f) => f.acodec && f.acodec.startsWith('mp4a') && (!f.vcodec || f.vcodec === 'none'))
      // Prefer the original-language track: yt-dlp marks it
      // language_preference 10 and every auto-dub -1. Sorting by
      // bitrate alone picked the first dub on ties — every 140
      // dub is 129.476kbps, so "Uncle Roger Meets Jamie Oliver"
      // played the Arabic auto-dub (140-0) instead of the English
      // original (140-20, same bitrate). Videos without dubs all
      // sit at 0, so this falls back to pure bitrate as before.
      .sort((a, b) => ((b.language_preference || 0) - (a.language_preference || 0)) || ((b.abr || b.tbr || 0) - (a.abr || a.tbr || 0)));
    if (!videos.length || !audios.length) return null;
    const want = parseInt(quality, 10) || 720;
    const video = videos.find((f) => f.height <= want) || videos[videos.length - 1];
    return { video, audio: audios[0], heights: [...new Set(videos.map((f) => f.height))].sort((a, b) => b - a) };
  }

  // Live streams have no DASH files: every playable format is a
  // muxed HLS manifest (m3u8_native) carrying H.264 + AAC. Pick by
  // height like VOD. (Verified on ABC News Live: 91=144p, 92=240p,
  // 93=360p, 94=480p, 95=720p — itags vary by stream, so select on
  // protocol/codecs/height, never on itag numbers.)
  function pickLiveYouTubeTrack(info, quality) {
    const cands = (info.formats || []).filter((f) =>
      f.protocol === 'm3u8_native' && f.vcodec && f.vcodec.startsWith('avc1') &&
      f.acodec && f.acodec.startsWith('mp4a') && f.height && f.url);
    if (!cands.length) return null;
    cands.sort((a, b) => (b.height - a.height) || ((b.tbr || 0) - (a.tbr || 0)));
    const want = parseInt(quality, 10) || 720;
    return cands.find((f) => f.height <= want) || cands[cands.length - 1];
  }

  // ---- YouTube captions ----------------------------------------------
  // yt-dlp's -J carries `subtitles` (manual) and `automatic_captions`
  // (YouTube ASR), each lang -> format list. We hand the client a token
  // URL per track; the captions endpoint fetches the json3 file
  // server-side and returns normalized cues, so the client never deals
  // with caption formats or cross-origin fetches.
  function findCaptionFormat(trackMap, lang) {
    const fmts = (trackMap && trackMap[lang]) || [];
    return fmts.find((f) => f && f.ext === 'json3' && f.url) || fmts.find((f) => f && f.url) || null;
  }

  function pickCaptionTracks(info, videoId) {
    const out = [];
    const seen = new Set();
    const mkRefresh = (auto, lang) => async () => {
      const fresh = await resolveYouTubeFormats(videoId);
      const f = findCaptionFormat(auto ? fresh.automatic_captions : fresh.subtitles, lang);
      if (!f) throw new Error('caption track gone on re-resolve');
      return f.url;
    };
    const addFrom = (trackMap, auto) => {
      if (!trackMap) return;
      const langs = Object.keys(trackMap).sort((a, b) =>
        (a === 'en' || a.startsWith('en-') ? 0 : 1) - (b === 'en' || b.startsWith('en-') ? 0 : 1) || a.localeCompare(b));
      for (const lang of langs) {
        if (out.length >= 20 || seen.has(lang)) continue;
        const f = findCaptionFormat(trackMap, lang);
        if (!f) continue;
        seen.add(lang);
        const tok = putMediaToken({ kind: 'caption', url: f.url, mime: 'application/json', refresh: mkRefresh(auto, lang) });
        out.push({ lang, name: f.name || lang, auto, url: '/api/v2/captions/' + tok });
      }
    };
    addFrom(info.subtitles, false);
    addFrom(info.automatic_captions, true);
    return out;
  }

  function parseJson3Cues(text) {
    const doc = JSON.parse(text);
    const raw = [];
    for (const ev of doc.events || []) {
      if (!ev.segs) continue;
      const t = ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      raw.push({ start: (ev.tStartMs || 0) / 1000, dur: ev.dDurationMs ? ev.dDurationMs / 1000 : null, text: t });
    }
    for (let i = 0; i < raw.length; i++) {
      if (raw[i].dur == null) {
        const next = raw[i + 1];
        raw[i].dur = next ? Math.min(5, Math.max(0.5, next.start - raw[i].start)) : 2;
      }
    }
    return raw;
  }

  async function fetchText(urlStr) {
    const { up } = await fetchUpstream(urlStr);
    // A redirect fetchUpstream still returns means its redirect
    // budget ran out (it follows up to 3, with the SSRF check).
    if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
      up.resume();
      throw new Error('too many redirects');
    }
    if (up.statusCode !== 200) { up.resume(); const err = new Error('upstream ' + up.statusCode); err.statusCode = up.statusCode; throw err; }
    const chunks = [];
    let size = 0;
    for await (const ch of up) { size += ch.length; if (size > 4 * 1024 * 1024) throw new Error('caption file too large'); chunks.push(ch); }
    return Buffer.concat(chunks).toString('utf8');
  }

  app.get('/api/v2/captions/:token', async (req, res) => {
    const entry = getMediaToken(String(req.params.token || ''));
    if (!entry || entry.kind !== 'caption') return res.status(404).json({ ok: false, error: 'captions-unavailable' });
    try {
      if (!entry.cues) {
        let text;
        try { text = await fetchText(entry.url); }
        catch (e) {
          if ((e.statusCode === 403 || e.statusCode === 410) && entry.refresh) {
            entry.url = await entry.refresh();
            text = await fetchText(entry.url);
          } else throw e;
        }
        entry.cues = parseJson3Cues(text);
      }
      res.json({ ok: true, cues: entry.cues });
    } catch (e) {
      console.error('[v2] captions failed: ' + e.message);
      res.status(502).json({ ok: false, error: 'captions-failed' });
    }
  });

  app.get('/api/v2/stream-info', async (req, res) => {
    const id = String(req.query.v || '');
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'invalid-video-id' });
    const quality = req.query.quality;
    try {
      const t0 = Date.now();
      let info = await resolveYouTubeFormats(id);
      if (info.is_live) {
        const live = pickLiveYouTubeTrack(info, quality);
        if (!live) {
          // Log what yt-dlp actually returned: a pick failure with
          // no format list in the logs is undiagnosable (Dec 15:
          // pinned yt-dlp 2026.10.26 returned no muxed live formats
          // at all for a 60fps stream, while 2026.12.12 returns
          // 91/92/93/94/300/301 — the version, not the stream).
          const fmts = info.formats || [];
          console.error('[v2] stream-info live v=' + id + ' no-live-formats: n=' + fmts.length +
            ' protos=' + [...new Set(fmts.map((f) => f.protocol))].join(',') +
            ' ids=' + fmts.map((f) => f.format_id).join(','));
          return res.status(422).json({ ok: false, error: 'no-live-formats', detail: "This live stream can't be played in this player." });
        }
        // Manifest URLs expire (~6h), but the live pipe does not
        // re-resolve mid-stream — a manifest expiring mid-play ends
        // that feed (see proxyLiveRemux) — so live tokens carry no
        // refresh closure: kind:'live' bypasses the generic proxy
        // path that would invoke it.
        const heights = [...new Set((info.formats || [])
          .filter((f) => f.protocol === 'm3u8_native' && f.vcodec && f.vcodec.startsWith('avc1') && f.height)
          .map((f) => f.height))].sort((a, b) => b - a);
        const vTok = putMediaToken({ kind: 'live', track: 'video', url: live.url, mime: 'video/mp4' });
        const aTok = putMediaToken({ kind: 'live', track: 'audio', url: live.url, mime: 'audio/mp4' });
        console.log('[v2] stream-info live v=' + id + ' q=' + live.height + 'p itag=' + live.format_id + ' resolve=' + (Date.now() - t0) + 'ms');
        return res.json({
          ok: true, provider: 'youtube', id,
          title: info.title || '', duration: null, live: true, seekMode: 'restart',
          tracks: [
            { kind: 'video', codec: live.vcodec, width: live.width, height: live.height,
              bitrate: Math.round((live.tbr || 0) * 1000), url: '/api/v2/media/' + vTok, fragments: null },
            { kind: 'audio', codec: live.acodec, bitrate: live.abr ? Math.round(live.abr * 1000) : null,
              sampleRate: live.asr || 44100, channels: 2, language: live.language || null, url: '/api/v2/media/' + aTok, fragments: null },
          ],
          heights,
          // Live captions are untested (the caption tracks for a live
          // video point at live caption streams); CC stays off for
          // live in v1 rather than offering a broken track.
          captions: [],
        });
      }
      let picked = pickYouTubeTracks(info, quality);
      if (!picked) {
        return res.status(422).json({ ok: false, error: 'no-h264-formats', detail: "This video can't be played in this player." });
      }
      const mkRefresh = (itag) => async () => {
        const fresh = await resolveYouTubeFormats(id);
        const f = (fresh.formats || []).find((x) => String(x.format_id) === String(itag) && isDirectFile(x));
        if (!f) throw new Error('format gone on re-resolve');
        return f.url;
      };
      const vTok = putMediaToken({ url: picked.video.url, mime: 'video/mp4', refresh: mkRefresh(picked.video.format_id) });
      const aTok = putMediaToken({ url: picked.audio.url, mime: 'audio/mp4', refresh: mkRefresh(picked.audio.format_id) });
      const [vFrags, aFrags] = await Promise.all([fetchFragments(picked.video.url), fetchFragments(picked.audio.url)]);
      console.log('[v2] stream-info v=' + id + ' q=' + (picked.video.height) + 'p resolve=' + (Date.now() - t0) + 'ms' +
        ' frags=' + (vFrags ? vFrags.length : 0) + '/' + (aFrags ? aFrags.length : 0));
      res.json({
        ok: true, provider: 'youtube', id,
        title: info.title || '', duration: info.duration || null, live: false,
        tracks: [
          { kind: 'video', codec: picked.video.vcodec, width: picked.video.width, height: picked.video.height,
            bitrate: Math.round((picked.video.tbr || 0) * 1000), url: '/api/v2/media/' + vTok, fragments: vFrags },
          { kind: 'audio', codec: picked.audio.acodec, bitrate: Math.round((picked.audio.abr || picked.audio.tbr || 0) * 1000),
            sampleRate: picked.audio.asr || 44100, channels: 2, language: picked.audio.language || null, url: '/api/v2/media/' + aTok, fragments: aFrags },
        ],
        heights: picked.heights,
        captions: pickCaptionTracks(info, id),
      });
    } catch (e) {
      console.error('[v2] stream-info v=' + id + ' failed: ' + (e.type || 'error') +
        (e.stderr ? ' — ' + String(e.stderr).slice(0, 160) : ''));
      res.status(502).json({ ok: false, error: e.type || 'resolve-failed',
        detail: e.type === 'busy' ? 'Server is busy — try again in a moment.' : '' });
    }
  });

  // ---- YouTube live chat -------------------------------------------
  // Stateless relay over YouTube's internal (youtubei) API — no
  // OAuth, no sign-in, read-only. First call fetches the live_chat
  // page, parses ytInitialData for the seed messages + the first
  // invalidation continuation + the web API key; later calls POST
  // get_live_chat with the continuation the previous call returned.
  // Proven against real streams in the rig (2026-12-15): the initial
  // page carries ~26-73 recent messages, polls return ~5 new ones
  // per ~15s on a busy chat and 0 on a quiet one, with a fresh
  // continuation each time. A stream with chat off answers with a
  // messageRenderer ("Chat is disabled for this live stream") and
  // no liveChatRenderer — that is an explicit chat-disabled state,
  // not an error.
  const LIVE_CHAT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8'; // public web-client key; fallback for live-chat and home/search youtubei calls when the page scrape yields none
  const liveChatKeys = new Map(); // videoId -> {apiKey, visitorData}
  function liveChatCachePut(id, val) {
    if (liveChatKeys.size >= 20) liveChatKeys.delete(liveChatKeys.keys().next().value);
    liveChatKeys.set(id, val);
  }
  // Brace-match a JSON object starting at s[i] === '{'.
  function jsonObjectAt(s, i) {
    let depth = 0, instr = false, esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (instr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') instr = false;
      } else if (c === '"') instr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (!depth) return s.slice(i, j + 1); }
    }
    return null;
  }
  // openUpstream with a timeout and a collected body. The timeout
  // matters here: a hung chat fetch would otherwise pile up behind
  // the client's 5s poll loop.
  function fetchTextUpstream(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(to); fn(v); } };
      const to = setTimeout(() => {
        try { if (req) req.destroy(new Error('timeout')); } catch (e) {}
        done(reject, new Error('upstream timeout'));
      }, timeoutMs);
      openUpstream(urlStr, { method, headers, body }).then(({ req: r, up }) => {
        req = r;
        const chunks = [];
        up.on('data', (c) => chunks.push(c));
        up.on('end', () => done(resolve, { status: up.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        up.on('error', (e) => done(reject, e));
      }).catch((e) => done(reject, e));
    });
  }
  function liveChatRunsText(runs) {
    return (runs || []).map((r) => (typeof r.text === 'string' ? r.text : '')).join('');
  }
  function liveChatParseMessages(actions) {
    const out = [];
    for (const a of actions || []) {
      const item = (a && a.addChatItemAction && a.addChatItemAction.item) || null;
      if (!item) continue;
      const r = item.liveChatTextMessageRenderer || item.liveChatPaidMessageRenderer || null;
      if (!r) continue; // memberships, stickers, polls, banners: not text chat
      const authorName = r.authorName || {};
      const author = authorName.simpleText || liveChatRunsText(authorName.runs) || 'Unknown';
      const text = liveChatRunsText(r.message && r.message.runs);
      const badges = (r.authorBadges || []).map((b) => (b.liveChatAuthorBadgeRenderer || {}).tooltip || '').filter(Boolean);
      const photo = (r.authorPhoto && r.authorPhoto.thumbnails) || [];
      out.push({
        author,
        authorChannelId: r.authorExternalChannelId || null,
        avatar: photo.length ? photo[photo.length - 1].url : null,
        text,
        badges,
        isOwner: badges.some((b) => /owner/i.test(b)),
        isModerator: badges.some((b) => /moderator/i.test(b)),
        amount: r.purchaseAmountText ? (r.purchaseAmountText.simpleText || liveChatRunsText(r.purchaseAmountText.runs) || null) : null,
        timestamp: r.timestampUsec ? Math.round(Number(r.timestampUsec) / 1000) : Date.now(),
      });
    }
    return out;
  }
  function liveChatContinuation(lc) {
    const conts = (lc && lc.continuations) || [];
    for (const c of conts) {
      if (c.invalidationContinuationData && c.invalidationContinuationData.continuation) return c.invalidationContinuationData.continuation;
    }
    for (const c of conts) {
      if (c.reloadContinuationData && c.reloadContinuationData.continuation) return c.reloadContinuationData.continuation;
    }
    return null;
  }

  app.get('/api/v2/live-chat', async (req, res) => {
    const id = String(req.query.v || '');
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'invalid-video-id' });
    const continuation = String(req.query.continuation || '');
    try {
      const key = liveChatKeys.get(id);
      if (continuation && key) {
        // Poll: ask youtubei for what arrived since the last call.
        const body = JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20240111.09.00', ...(key.visitorData ? { visitorData: key.visitorData } : {}) } }, continuation });
        const { status, text } = await fetchTextUpstream('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=' + key.apiKey,
          { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }, body });
        if (status < 200 || status >= 300) throw new Error('youtubei HTTP ' + status);
        const doc = JSON.parse(text);
        const lc = (doc.continuationContents || {}).liveChatContinuation || null;
        if (!lc) throw new Error('no liveChatContinuation in youtubei response');
        const msgs = liveChatParseMessages(lc.actions).slice(-50);
        return res.json({ ok: true, chatEnabled: true, messages: msgs, nextContinuation: liveChatContinuation(lc) });
      }
      // Seed: load the live_chat page, parse ytInitialData. (Also
      // the fallback when a poll arrives with no cached key, e.g.
      // after a server restart — the client just gets the seed
      // again and keeps polling from the fresh continuation.)
      const { status, text: html } = await fetchTextUpstream('https://www.youtube.com/live_chat?v=' + id);
      if (status < 200 || status >= 300) throw new Error('live_chat page HTTP ' + status);
      const apiKey = (/\"INNERTUBE_API_KEY\"\s*:\s*\"([^\"]+)\"/.exec(html) || [])[1] || LIVE_CHAT_KEY;
      const visitorData = (/\"visitorData\"\s*:\s*\"([^\"]+)\"/.exec(html) || [])[1] || null;
      liveChatCachePut(id, { apiKey, visitorData });
      const idx = html.indexOf('ytInitialData');
      if (idx < 0) throw new Error('no ytInitialData on live_chat page');
      const raw = jsonObjectAt(html, html.indexOf('{', idx));
      if (!raw) throw new Error('unparsable ytInitialData');
      const init = JSON.parse(raw);
      const contents = init.contents || {};
      if (contents.messageRenderer) {
        // "Chat is disabled for this live stream." (and friends)
        const msg = liveChatRunsText((contents.messageRenderer.text || {}).runs);
        return res.json({ ok: true, chatEnabled: false, detail: msg || 'Chat is disabled for this live stream.', messages: [], nextContinuation: null });
      }
      const lc = contents.liveChatRenderer || null;
      if (!lc) return res.json({ ok: true, chatEnabled: false, detail: 'Live chat is not available for this stream.', messages: [], nextContinuation: null });
      const msgs = liveChatParseMessages(lc.actions).slice(-50);
      return res.json({ ok: true, chatEnabled: true, messages: msgs, nextContinuation: liveChatContinuation(lc) });
    } catch (e) {
      console.error('[v2] live-chat v=' + id + ' failed: ' + e.message);
      return res.status(502).json({ ok: false, error: 'chat-unavailable', detail: 'Live chat could not be loaded.' });
    }
  });

  // ---- YouTube home + search over InnerTube (youtubei) -------------
  // YouTube's internal web API, same transport as the live-chat
  // relay above (openUpstream / fetchTextUpstream, WEB client
  // 2.20240111.09.00, api key scraped from youtube.com HTML).
  // Signed-out, the home browse (FEwhat_to_watch) answers 200 with
  // an empty feed by design — a single feedNudgeRenderer "Try
  // searching to get started" and no videos, no chips, no
  // continuation — so home REQUIRES a signed-in request: the
  // Cookie header built from the same cookies.txt yt-dlp uses for
  // /api/feed. Cookie use stays in this one lane: recommendations
  // and search only, never video loading (Ian's 2026-11-13 split).
  // FEtrending is dead (400 INVALID_ARGUMENT) — trending stays on
  // the existing /api/trending (yt-dlp + Piped/Invidious) and is
  // the last fallback here, not dead code.
  const ytLimiter = createLimiter(4, 10000);
  let ytKeys = null; // {apiKey, visitorData} scraped once, refreshed on failure
  let ytKeysPromise = null;
  async function youtubeiKeys() {
    if (ytKeys) return ytKeys;
    if (!ytKeysPromise) {
      ytKeysPromise = (async () => {
        try {
          const { status, text: html } = await fetchTextUpstream('https://www.youtube.com/');
          if (status < 200 || status >= 300) throw new Error('youtube.com HTML HTTP ' + status);
          const apiKey = (/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/.exec(html) || [])[1] || LIVE_CHAT_KEY;
          const visitorData = (/"visitorData"\s*:\s*"([^"]+)"/.exec(html) || [])[1] || null;
          ytKeys = { apiKey, visitorData };
          return ytKeys;
        } catch (e) {
          // The scraped key is byte-identical to LIVE_CHAT_KEY in
          // practice, so this fallback is the same transport.
          console.error('[v2] youtubei key scrape failed, using fallback key: ' + e.message);
          ytKeys = { apiKey: LIVE_CHAT_KEY, visitorData: null };
          return ytKeys;
        }
      })();
    }
    return ytKeysPromise;
  }
  // Build a Cookie header from the same cookies.txt yt-dlp reads
  // (YT_DLP_COOKIES). Netscape format: domain, flag, path, secure,
  // expiry, name, value, tab-separated; lines starting with '#' are
  // comments except '#HttpOnly_' which prefixes a cookie line.
  // Cookie NAMES and values are never logged.
  const YT_COOKIES_FILE = process.env.YT_DLP_COOKIES || '';
  function youtubeCookieHeader() {
    if (!YT_COOKIES_FILE) return '';
    let text;
    try { text = fs.readFileSync(YT_COOKIES_FILE, 'utf8'); } catch (e) { return ''; }
    const pairs = [];
    for (let line of text.split('\n')) {
      line = line.trim();
      if (!line) continue;
      if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
      else if (line.startsWith('#')) continue;
      const f = line.split('\t');
      if (f.length < 7) continue;
      const domain = f[0].replace(/^\./, '');
      if (domain !== 'youtube.com' && !domain.endsWith('.youtube.com')) continue;
      const name = f[5].replace(/^#HttpOnly_/, '').trim();
      const value = f[6].trim();
      if (!name || !value) continue;
      pairs.push(name + '=' + value);
    }
    return pairs.join('; ');
  }
  // POST one youtubei call. Returns {doc, signedIn} — signedIn is
  // simply "a Cookie header was sent", not proof YouTube accepted
  // the session (stale cookies answer like signed-out: empty feed).
  async function youtubeiPost(endpoint, bodyObj) {
    const key = await youtubeiKeys();
    const body = JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: '2.20240111.09.00', ...(key.visitorData ? { visitorData: key.visitorData } : {}) } },
      ...bodyObj,
    });
    const headers = { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) };
    const cookie = youtubeCookieHeader();
    if (cookie) headers.Cookie = cookie;
    let status, text;
    try {
      ({ status, text } = await ytLimiter.run(() => fetchTextUpstream(
        'https://www.youtube.com/youtubei/v1/' + endpoint + '?key=' + key.apiKey,
        { method: 'POST', headers, body, timeoutMs: 20000 })));
    } catch (e) {
      ytKeys = null; ytKeysPromise = null; // re-scrape next time
      throw e;
    }
    if (status < 200 || status >= 300) {
      ytKeys = null; ytKeysPromise = null;
      const e = new Error('youtubei HTTP ' + status);
      e.status = status; e.body = text.slice(0, 200);
      throw e;
    }
    return { doc: JSON.parse(text), signedIn: !!cookie };
  }
  function ytRunsText(runs) {
    return (runs || []).map((r) => (typeof r.text === 'string' ? r.text : '')).join('');
  }
  function ytText(t) {
    if (!t) return '';
    if (typeof t.simpleText === 'string') return t.simpleText;
    return ytRunsText(t.runs);
  }
  function ytParseDuration(s) {
    if (!s) return null;
    const m = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(String(s).trim());
    if (!m) return null;
    return m[3] !== undefined
      ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])
      : (+m[1]) * 60 + (+m[2]);
  }
  function ytParseViews(s) {
    if (!s) return null;
    const m = /^([\d.]+)\s*([KM])?\s*views?$/i.exec(String(s).replace(/,/g, '').trim());
    if (!m) return null;
    let n = parseFloat(m[1]);
    if (/^[Kk]$/.test(m[2] || '')) n *= 1e3;
    if (/^[Mm]$/.test(m[2] || '')) n *= 1e6;
    return Math.round(n);
  }
  // videoRenderer -> the client's grid item shape (same as
  // server.js mapFlatEntry): {id, title, channel, channelId,
  // duration (seconds|null), viewCount (number|null)}.
  function ytMapVideoRenderer(vr) {
    const id = vr.videoId;
    if (!id || !VIDEO_ID_RE.test(id)) return null;
    const owner = ((vr.ownerText && vr.ownerText.runs) || [])[0] || null;
    const channelId = (owner && owner.navigationEndpoint && owner.navigationEndpoint.browseEndpoint &&
      owner.navigationEndpoint.browseEndpoint.browseId) || '';
    return {
      id,
      title: ytText(vr.title) || 'Untitled',
      channel: ytText(vr.ownerText) || '',
      channelId,
      duration: ytParseDuration(vr.lengthText && vr.lengthText.simpleText),
      viewCount: ytParseViews(vr.viewCountText && vr.viewCountText.simpleText),
    };
  }
  // Count text with an optional magnitude suffix, e.g. "2.4M",
  // "2.4 million views", "1,234 views". The lockup views part
  // carries a bare "2.4M" as its text and "2.4 million views" as
  // its accessibility label, so neither alone matches the
  // videoRenderer view parser.
  function ytParseCountText(s) {
    if (!s) return null;
    const t = String(s).replace(/,/g, '').trim();
    const m = /^([\d.]+)\s*(thousand|million|billion|k|m|b)?\s*(views?)?$/i.exec(t);
    if (!m) return null;
    let n = parseFloat(m[1]);
    const u = (m[2] || '').toLowerCase();
    if (u === 'k' || u === 'thousand') n *= 1e3;
    else if (u === 'm' || u === 'million') n *= 1e6;
    else if (u === 'b' || u === 'billion') n *= 1e9;
    return Math.round(n);
  }
  // lockupViewModel -> the client's grid item shape. This is the
  // item shape the signed-in home feed is served in (verified
  // against 179 real items captured from a channel /videos tab,
  // Dec 2026): richItemRenderer.content.lockupViewModel inside a
  // richGridRenderer. Ads carry metadata.feedAdMetadataViewModel
  // instead of lockupMetadataViewModel and are skipped; playlists
  // and other content types are skipped via contentType.
  function ytMapLockupViewModel(lvm) {
    if (!lvm || typeof lvm !== 'object') return null;
    if (lvm.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null;
    const md = lvm.metadata && lvm.metadata.lockupMetadataViewModel;
    if (!md) return null;
    const id = lvm.contentId;
    if (!id || !VIDEO_ID_RE.test(id)) return null;
    const title = (md.title && typeof md.title.content === 'string' && md.title.content) ||
      ytText(md.title) || 'Untitled';
    // Duration is a thumbnail overlay badge, not a field.
    let duration = null;
    let live = false;
    const overlays = ((lvm.contentImage && lvm.contentImage.thumbnailViewModel) || {}).overlays || [];
    for (const o of overlays) {
      if (live || duration != null) break;
      const badges = ((o.thumbnailBottomOverlayViewModel || {}).badges || [])
        .concat((o.thumbnailOverlayBadgeViewModel || {}).thumbnailBadges || []);
      for (const b of badges) {
        const tb = b.thumbnailBadgeViewModel || b;
        const text = tb && tb.text;
        if (!text) continue;
        if (tb.badgeStyle === 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE') { live = true; break; }
        const d = ytParseDuration(text);
        if (d != null) { duration = d; break; }
      }
    }
    if (live) duration = null;
    // Metadata parts, in order: [channel?, collaborator?, views,
    // time]. The channel part is absent on rows that are just
    // [views, time] (channel implicit, e.g. a channel's own tab),
    // and its commandRuns (channel id) are usually absent too.
    const parts = [];
    const rows = ((md.metadata && md.metadata.contentMetadataViewModel) || {}).metadataRows || [];
    for (const row of rows) for (const p of (row.metadataParts || [])) parts.push(p);
    let viewsIdx = -1;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] || {};
      const text = (p.text && p.text.content) || '';
      const acc = p.accessibilityLabel || '';
      const icon = (p.leadingIcon && p.leadingIcon.name) || '';
      if (/views$/i.test(acc) || icon === 'PLAY_ARROW_OUTLINED' || /views?$/i.test(text)) { viewsIdx = i; break; }
    }
    let viewCount = null;
    if (viewsIdx >= 0) {
      const p = parts[viewsIdx];
      viewCount = ytParseCountText(p.text && p.text.content) || ytParseCountText(p.accessibilityLabel);
    }
    let channel = '';
    let channelId = '';
    if (parts.length && viewsIdx !== 0) {
      const p = parts[0] || {};
      channel = (p.text && p.text.content) || '';
      const cmd = p.text && p.text.commandRuns && p.text.commandRuns[0];
      const bid = cmd && cmd.onTap && cmd.onTap.innertubeCommand &&
        cmd.onTap.innertubeCommand.browseEndpoint && cmd.onTap.innertubeCommand.browseEndpoint.browseId;
      if (typeof bid === 'string' && /^UC[\w-]{22}$/.test(bid)) channelId = bid;
    }
    return { id, title, channel, channelId, duration, viewCount };
  }
  // One recursive walk handles BOTH response shapes: the initial
  // page (contents.twoColumnBrowseResultsRenderer / richGridRenderer
  // / sectionListRenderer) and continuations
  // (onResponseReceivedCommands[].appendContinuationItemsAction
  // .continuationItems[]). videoRenderer nodes are collected
  // wherever they sit (direct, or wrapped in richItemRenderer /
  // itemSectionRenderer); lockupViewModel nodes (the shape the
  // signed-in home feed is served in) are collected the same way.
  // Everything else — ads, shelves, channelRenderer, playlist
  // lockups and other *ViewModel items — is skipped without
  // crashing. Chips come from any feedFilterChipBarRenderer
  // (legacy params) or chipBarViewModel (modern continuation
  // token) in the doc. The continuation token is the LAST
  // continuationItemRenderer seen: the page-level one trails any
  // shelf-level ones.
  function ytParseBrowseDoc(doc) {
    const items = [];
    const seen = new Set();
    let continuation = null;
    const chips = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      if (node.videoRenderer) {
        const it = ytMapVideoRenderer(node.videoRenderer);
        if (it && !seen.has(it.id)) { seen.add(it.id); items.push(it); }
      }
      if (node.lockupViewModel) {
        const it = ytMapLockupViewModel(node.lockupViewModel);
        if (it && !seen.has(it.id)) { seen.add(it.id); items.push(it); }
      }
      if (node.continuationItemRenderer) {
        const ep = node.continuationItemRenderer.continuationEndpoint;
        const tok = ep && ep.continuationCommand && ep.continuationCommand.token;
        if (tok) continuation = tok;
      }
      if (node.feedFilterChipBarRenderer && Array.isArray(node.feedFilterChipBarRenderer.contents)) {
        for (const c of node.feedFilterChipBarRenderer.contents) {
          const chip = c.feedFilterChipBarRenderer || c;
          const label = ytText(chip.text);
          const params = chip.navigationEndpoint && chip.navigationEndpoint.browseEndpoint &&
            chip.navigationEndpoint.browseEndpoint.params;
          if (label && params && !chips.some((x) => x.params === params)) chips.push({ label, params });
        }
      }
      if (node.chipBarViewModel && Array.isArray(node.chipBarViewModel.chips)) {
        for (const c of node.chipBarViewModel.chips) {
          const cv = c.chipViewModel || c;
          const label = (typeof cv.text === 'string' && cv.text) || ytText(cv.text);
          const tap = cv.tapCommand || cv.onTap || null;
          const cmd = tap && (tap.innertubeCommand || tap);
          const tok = cmd && ((cmd.continuationCommand && cmd.continuationCommand.token) ||
            (cmd.navigationEndpoint && cmd.navigationEndpoint.continuationCommand &&
              cmd.navigationEndpoint.continuationCommand.token));
          if (label && tok && !chips.some((x) => x.token === tok)) chips.push({ label, token: tok });
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'videoRenderer' || k === 'lockupViewModel' || k === 'continuationItemRenderer' ||
          k === 'feedFilterChipBarRenderer' || k === 'chipBarViewModel') continue;
        walk(node[k]);
      }
    };
    walk(doc);
    return { items, chips, continuation };
  }
  // Structure-only description of a browse doc, for diagnosing
  // empty parses: renderer/view-model type names with counts, plus
  // booleans for continuation, chip bar, and the signed-out nudge.
  // Logs NO content — no titles, ids, cookies, tokens, or text —
  // only schema names and counts, so it is safe to run on Tower.
  function ytDescribeBrowseDoc(doc) {
    const counts = new Map();
    let continuation = false;
    let chips = false;
    let nudge = false;
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const x of node) walk(x); return; }
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (v && typeof v === 'object' && (/Renderer$/.test(k) || /ViewModel$/.test(k))) {
          counts.set(k, (counts.get(k) || 0) + 1);
          if (k === 'continuationItemRenderer') continuation = true;
          if (k === 'feedFilterChipBarRenderer') chips = true;
          if (k === 'feedNudgeRenderer') nudge = true;
        }
        walk(v);
      }
    };
    walk(doc);
    const topKeys = (doc && typeof doc === 'object' && !Array.isArray(doc)) ? Object.keys(doc) : [];
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
      .map(([k, n]) => k + ':' + n).join(',');
    return 'renderers={' + top + '} topKeys=[' + topKeys.join(',') + '] cont=' + (continuation ? 'y' : 'n') +
      ' chips=' + (chips ? 'y' : 'n') + ' nudge=' + (nudge ? 'y' : 'n');
  }
  // GET /api/v2/home?continuation=<token>&chip=<params>
  // First page: signed-in home browse (FEwhat_to_watch). A chip
  // param re-browses the same feed with that chip's params.
  // Chips contract: `chips` is an authoritative list ONLY on the
  // plain first page (no chip/continuation) — [] there means "no
  // server chips, use the keyword fallback". Chip and continuation
  // pages return chips:null (omitted): the client keeps the bar it
  // already has instead of rebuilding it from an empty list, which
  // used to destroy YouTube's real topic chips on the first tap.
  // Fallback chain, first page only: youtubei home -> For You
  // (shared fetchFeed, same yt-dlp logic as /api/feed?kind=foryou)
  // -> trending (the client loads /api/trending; the response says
  // so via source:'fallback', fallback:'trending'). Never an empty
  // success without a reason: every path carries a detail string.
  app.get('/api/v2/home', async (req, res) => {
    const continuation = String(req.query.continuation || '');
    const chip = String(req.query.chip || '');
    const chipToken = String(req.query.chipToken || '');
    const t0 = Date.now();
    try {
      if (continuation) {
        const { doc } = await youtubeiPost('browse', { continuation });
        const parsed = ytParseBrowseDoc(doc);
        console.log('[v2] home doc ' + ytDescribeBrowseDoc(doc));
        console.log('[v2] home continuation items=' + parsed.items.length + ' next=' + (parsed.continuation ? 'y' : 'n') + ' in ' + (Date.now() - t0) + 'ms');
        return res.json({
          ok: true, results: parsed.items, chips: null, continuation: parsed.continuation || null,
          source: 'youtubei',
          detail: parsed.items.length ? undefined : 'No more videos in this feed.',
        });
      }
      if (chipToken) {
        // A modern chip (chipBarViewModel) carries a browse
        // continuation token, not params: tapping it is a
        // continuation POST, and the page it returns paginates
        // through the same ?continuation= path as any other page.
        const { doc } = await youtubeiPost('browse', { continuation: chipToken });
        const parsed = ytParseBrowseDoc(doc);
        console.log('[v2] home doc ' + ytDescribeBrowseDoc(doc));
        console.log('[v2] home chipToken items=' + parsed.items.length + ' next=' + (parsed.continuation ? 'y' : 'n') + ' in ' + (Date.now() - t0) + 'ms');
        return res.json({
          ok: true, results: parsed.items, chips: null, continuation: parsed.continuation || null,
          source: 'youtubei',
          detail: parsed.items.length ? undefined : 'YouTube returned no videos for this topic right now.',
        });
      }
      const body = { browseId: 'FEwhat_to_watch' };
      if (chip) body.params = chip;
      const { doc, signedIn } = await youtubeiPost('browse', body);
      const parsed = ytParseBrowseDoc(doc);
      console.log('[v2] home doc ' + ytDescribeBrowseDoc(doc));
      console.log('[v2] home chip=' + (chip ? 'y' : 'n') + ' items=' + parsed.items.length +
        ' chips=' + parsed.chips.length + ' signedIn=' + signedIn + ' in ' + (Date.now() - t0) + 'ms');
      if (parsed.items.length) {
        return res.json({
          ok: true, results: parsed.items, chips: chip ? null : parsed.chips,
          continuation: parsed.continuation || null, source: 'youtubei',
        });
      }
      if (chip) {
        // A chip only exists because the signed-in feed served one;
        // an empty chip page is a real empty result, not a fallback.
        return res.json({
          ok: true, results: [], chips: null, continuation: null, source: 'youtubei',
          detail: 'YouTube returned no videos for this topic right now.',
        });
      }
      if (fetchFeed) {
        try {
          const results = await fetchFeed('foryou');
          if (results && results.length) {
            console.log('[v2] home youtubei empty -> foryou items=' + results.length);
            return res.json({
              ok: true, results, chips: [], continuation: null, source: 'foryou',
              detail: 'Your signed-in home feed came back empty, so this is your For You recommendations instead.',
            });
          }
        } catch (e) {
          console.log('[v2] home foryou fallback failed: ' + (e.error || e.message));
        }
      }
      return res.json({
        ok: true, results: [], chips: [], continuation: null, source: 'fallback', fallback: 'trending',
        detail: signedIn
          ? 'Your signed-in home feed came back empty and For You had nothing either — showing Trending instead.'
          : 'YouTube only serves a home feed to a signed-in session, and this server has no YouTube cookies — showing Trending instead.',
      });
    } catch (e) {
      console.error('[v2] home failed: ' + e.message);
      return res.json({
        ok: true, results: [], chips: [], continuation: null, source: 'fallback', fallback: 'trending',
        detail: 'The YouTube home feed could not be loaded — showing Trending instead.',
      });
    }
  });

  // GET /api/v2/search?q=<query>&continuation=<token>
  // youtubei search with pagination. On failure, falls back to the
  // existing yt-dlp search (single batch, continuation null) and
  // says so; a failed continuation has no yt-dlp equivalent, so it
  // just ends the list honestly.
  app.get('/api/v2/search', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 100);
    const continuation = String(req.query.continuation || '');
    const t0 = Date.now();
    if (!q && !continuation) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      const { doc } = continuation
        ? await youtubeiPost('search', { continuation })
        : await youtubeiPost('search', { query: q });
      const parsed = ytParseBrowseDoc(doc);
      console.log('[v2] search q=' + (q || '(continuation)') + ' items=' + parsed.items.length +
        ' next=' + (parsed.continuation ? 'y' : 'n') + ' in ' + (Date.now() - t0) + 'ms');
      return res.json({ ok: true, results: parsed.items, continuation: parsed.continuation || null, source: 'youtubei' });
    } catch (e) {
      console.error('[v2] search youtubei failed: ' + e.message);
      if (continuation) {
        return res.json({ ok: true, results: [], continuation: null, source: 'youtubei',
          detail: 'Could not load the next page of results.' });
      }
      try {
        const out = await ytDlp(['--flat-playlist', '--no-warnings', '-J', 'ytsearch20:' + q], 45000);
        const data = JSON.parse(out);
        const results = (data.entries || []).map(mapFlatEntry).filter(Boolean);
        console.log('[v2] search fallback yt-dlp items=' + results.length);
        return res.json({ ok: true, results, continuation: null, source: 'yt-dlp',
          detail: 'YouTube search was unavailable — showing a single batch of results.' });
      } catch (e2) {
        return res.status(502).json({ ok: false, error: e2.type || 'search-failed',
          detail: e2.type === 'busy' ? 'Server is busy — try again in a moment.' : '' });
      }
    }
  });

  // ---- Jellyfin provider -------------------------------------------
  // The client connects from its own form — the server performs
  // AuthenticateByName once and keeps a session; the password is
  // used for that one call and never stored or logged.

  function jfAuthHeader(deviceId, token) {
    let h = 'MediaBrowser Client="TeslaDrive", Device="Tesla Browser", DeviceId="' + deviceId + '", Version="2.1"';
    if (token) h += ', Token="' + token + '"';
    return h;
  }
  // Fallback DeviceId per server+user, for clients that don't send
  // their own. NOTE: this is identical for every browser, and the
  // server (Remux, like Jellyfin) ends a device's earlier tokens on
  // its next sign-in — so two browsers sharing this ID log each
  // other out. The web client therefore generates a per-browser ID
  // (localStorage) and sends it at sign-in; see jfClientDeviceId.
  function jfDeviceId(baseUrl, username) {
    return 'td-' + crypto.createHash('sha256').update(baseUrl + '|' + username).digest('hex').slice(0, 24);
  }
  // The browser's own DeviceId, if it sent a sane one. It lands in
  // an Authorization header, so keep it to a tight charset/length;
  // anything else falls back to the shared deterministic ID.
  function jfClientDeviceId(body, baseUrl, username) {
    const id = String((body && body.deviceId) || '');
    if (/^[A-Za-z0-9._-]{8,128}$/.test(id)) return id;
    return jfDeviceId(baseUrl, username);
  }

  // A jf client: { baseUrl, token, userId, keyForUrl } — keyForUrl is
  // appended as api_key to stream/image URLs (players can't always
  // set headers; Jellyfin accepts the query form).
  const jfSessions = new Map(); // sid -> { client, userName, serverName, lastSeen }
  const JF_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const JF_LASTSEEN_SAVE_MS = 60 * 60 * 1000; // persist lastSeen at most hourly per sid
  // Sessions persist to disk so a container restart (which update.sh
  // does on every deploy) does not log the car out. The file holds
  // Jellyfin access tokens — same sensitivity as cookies.txt: mode
  // 600, never logged, never committed (see .gitignore). It lives
  // next to cookies.txt when that path is configured, else /config,
  // else the repo's config/ dir.
  const jfSessionsFile = (() => {
    const cookies = process.env.YT_DLP_COOKIES || '';
    if (cookies) return path.join(path.dirname(cookies), 'jellyfin-sessions.json');
    try { if (fs.existsSync('/config')) return '/config/jellyfin-sessions.json'; } catch (e) {}
    return path.join(__dirname, '..', 'config', 'jellyfin-sessions.json');
  })();
  function jfSaveSessions() {
    try {
      const obj = {};
      for (const [sid, s] of jfSessions) {
        obj[sid] = { client: s.client, userName: s.userName || '', serverName: s.serverName || '', lastSeen: s.lastSeen };
      }
      fs.mkdirSync(path.dirname(jfSessionsFile), { recursive: true });
      fs.writeFileSync(jfSessionsFile, JSON.stringify(obj), { mode: 0o600 });
    } catch (e) { console.error('[v2] jellyfin sessions save failed: ' + e.message); }
  }
  function jfLoadSessions() {
    try {
      if (!fs.existsSync(jfSessionsFile)) return;
      const obj = JSON.parse(fs.readFileSync(jfSessionsFile, 'utf8'));
      const now = Date.now();
      for (const [sid, s] of Object.entries(obj || {})) {
        if (!s || !s.client || !s.client.baseUrl || !s.client.token || !s.client.userId) continue;
        if (now - (s.lastSeen || 0) > JF_SESSION_TTL_MS) continue;
        jfSessions.set(sid, { client: s.client, userName: s.userName || '', serverName: s.serverName || '', lastSeen: s.lastSeen || now });
      }
      if (jfSessions.size) console.log('[v2] jellyfin restored ' + jfSessions.size + ' session(s) from disk');
    } catch (e) { /* missing or corrupt file: start empty */ }
  }
  jfLoadSessions();
  function jfSessionClient(sid) {
    if (!sid) return null;
    const s = jfSessions.get(String(sid));
    if (!s) return null;
    if (Date.now() - s.lastSeen > JF_SESSION_TTL_MS) { jfSessions.delete(String(sid)); jfSaveSessions(); return null; }
    const now = Date.now();
    const stale = now - s.lastSeen > JF_LASTSEEN_SAVE_MS;
    s.lastSeen = now;
    if (stale) jfSaveSessions();
    return s.client;
  }
  // Form sessions only: the session id from the request (?jf= or
  // body.jf) resolves through the jfSessions map; no other
  // connection path exists.
  async function getJfClient(req) {
    const sid = (req.query && req.query.jf) || (req.body && req.body.jf) || '';
    return jfSessionClient(sid);
  }
  // No client for a request: a session id was presented but is
  // unknown/expired here (dead session — the client shows its
  // one re-auth state), versus no session at all (signed out).
  function jfNoClient(req, res) {
    const sid = (req.query && req.query.jf) || (req.body && req.body.jf) || '';
    if (sid) return res.status(401).json({ ok: false, error: 'jellyfin-session-expired' });
    return res.status(503).json({ ok: false, error: 'jellyfin-not-configured' });
  }
  // Upstream failure: a Jellyfin 401 means the stored token is
  // dead (revoked/expired on the server), which is a re-auth
  // state, not "unreachable". Everything else stays 502.
  function jfFail(res, e) {
    if (e && e.status === 401) {
      return res.status(401).json({ ok: false, error: 'jellyfin-session-expired' });
    }
    return res.status(502).json({ ok: false, error: 'jellyfin-unreachable' });
  }
  // Full MediaBrowser auth header with the same stable DeviceId
  // used at login. The server keys per-device state off it (e.g.
  // which release PlaybackInfo selected, which the subtitle
  // endpoint then resolves) — token-only requests land on a
  // different device identity and subtitle fetches 404.
  function jfHeaders(client) {
    const deviceId = client.deviceId || jfDeviceId(client.baseUrl, client.userId || 'env');
    return { Authorization: jfAuthHeader(deviceId, client.token), 'X-Emby-Token': client.token };
  }
  function jfGet(client, pathname) {
    return fetchJson(client.baseUrl + pathname, { headers: jfHeaders(client) });
  }
  function mapJfItem(it) {
    const ud = it.UserData || {};
    return {
      id: it.Id, title: it.Name, type: it.Type,
      series: it.SeriesName || null,
      seriesId: it.SeriesId || null,
      seasonId: it.SeasonId || null,
      season: it.ParentIndexNumber != null ? it.ParentIndexNumber : null,
      episode: it.IndexNumber != null ? it.IndexNumber : null,
      year: it.ProductionYear || null,
      duration: it.RunTimeTicks ? Math.round(it.RunTimeTicks / 1e7) : null,
      imageTag: (it.ImageTags && it.ImageTags.Primary) || null,
      thumbTag: (it.ImageTags && it.ImageTags.Thumb) || null,
      backdropTag: (it.BackdropImageTags && it.BackdropImageTags[0]) || null,
      // Episodes rarely carry their own backdrop; it lives on the
      // series. Continue Watching / Next Up are episode shelves,
      // so without the parent fallback their cards have no art.
      parentBackdropTag: (it.ParentBackdropImageTags && it.ParentBackdropImageTags[0]) || null,
      parentBackdropId: it.ParentBackdropItemId || null,
      played: !!ud.Played,
      // Favourite rides every shelf/library/search/similar item
      // (not just detail) so poster cards can show the heart
      // wherever the data carries it — same UserData source as
      // played above.
      favourite: !!ud.IsFavorite,
      playedPct: typeof ud.PlayedPercentage === 'number' ? Math.round(ud.PlayedPercentage) : null,
      resumeSec: ud.PlaybackPositionTicks ? Math.round(ud.PlaybackPositionTicks / 1e7) : null,
    };
  }

  app.post('/api/v2/jellyfin/connect', async (req, res) => {
    const body = req.body || {};
    const baseUrl = String(body.url || '').trim().replace(/\/+$/, '');
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!/^https?:\/\//i.test(baseUrl)) {
      return res.status(400).json({ ok: false, error: 'bad-request', detail: 'Server address must start with http:// or https://.' });
    }
    if (!username) {
      return res.status(400).json({ ok: false, error: 'bad-request', detail: 'Enter your Jellyfin username.' });
    }
    // SSRF guard (audit 2026-12-14): the address is user-supplied
    // and the server will POST credentials to it and pipe responses
    // back, so it must be a public host — never loopback, LAN or
    // link-local. Set JELLYFIN_ALLOW_PRIVATE=1 to point at a LAN
    // server.
    if (process.env.JELLYFIN_ALLOW_PRIVATE !== '1') {
      const checked = await validatePublicUrl(baseUrl);
      if (!checked.ok) {
        return res.status(400).json({ ok: false, error: checked.error,
          detail: checked.error === 'private-host'
            ? 'That address is a private or local network host — TeslaDrive only connects to public Jellyfin servers.'
            : 'That server address is not a valid public http(s) URL.' });
      }
    }
    const deviceId = jfClientDeviceId(body, baseUrl, username);
    try {
      const r = await fetchJson(baseUrl + '/Users/AuthenticateByName', {
        method: 'POST',
        headers: { Authorization: jfAuthHeader(deviceId, null), 'Content-Type': 'application/json' },
        body: JSON.stringify({ Username: username, Pw: password }),
      });
      if (!r || !r.AccessToken || !r.User) throw new Error('unexpected auth response');
      const client = { baseUrl, token: r.AccessToken, userId: r.User.Id, keyForUrl: r.AccessToken, deviceId };
      const sid = crypto.randomBytes(18).toString('base64url');
      let serverName = '';
      try {
        const pub = await fetchJson(baseUrl + '/System/Info/Public', {});
        serverName = (pub && pub.ServerName) || '';
      } catch (e) { /* name is cosmetic */ }
      jfSessions.set(sid, { client, userName: r.User.Name, serverName, lastSeen: Date.now() });
      if (jfSessions.size > 50) jfSessions.delete(jfSessions.keys().next().value);
      jfSaveSessions();
      console.log('[v2] jellyfin connect ok user=' + r.User.Name + ' server=' + baseUrl);
      res.json({ ok: true, session: sid, user: { id: r.User.Id, name: r.User.Name }, server: { name: serverName, url: baseUrl } });
    } catch (e) {
      console.error('[v2] jellyfin connect failed: ' + e.message);
      res.status(401).json({ ok: false, error: 'connect-failed', detail: 'Could not sign in — check the address, username and password.' });
    }
  });

  app.post('/api/v2/jellyfin/disconnect', (req, res) => {
    const sid = (req.body && req.body.jf) || '';
    if (sid) { jfSessions.delete(String(sid)); jfSaveSessions(); }
    res.json({ ok: true });
  });

  app.get('/api/v2/jellyfin/libraries', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    try {
      const views = await jfGet(client, '/Users/' + client.userId + '/Views');
      res.json({
        ok: true,
        libraries: (views.Items || []).map((v) => ({ id: v.Id, name: v.Name, type: v.CollectionType || 'mixed' })),
      });
    } catch (e) {
      console.error('[v2] jellyfin libraries failed: ' + e.message);
      jfFail(res, e);
    }
  });

  app.get('/api/v2/jellyfin/resume', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    try {
      const q = new URLSearchParams({
        Limit: '12', Recursive: 'true', MediaTypes: 'Video',
        Fields: 'RunTimeTicks,SeriesName,IndexNumber,ParentIndexNumber',
      });
      const r = await jfGet(client, '/Users/' + client.userId + '/Items/Resume?' + q.toString());
      console.log('[v2] jellyfin resume items=' + ((r.Items || []).length) +
        ' [' + (r.Items || []).map((i) => String(i.Name || i.Id).slice(0, 24)).join(' | ') + ']');
      res.json({ ok: true, items: (r.Items || []).map(mapJfItem) });
    } catch (e) {
      console.error('[v2] jellyfin resume failed: ' + e.message);
      jfFail(res, e);
    }
  });

  app.get('/api/v2/jellyfin/items', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const library = String(req.query.library || '');
    if (!library) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      // kind picks the browse shape: a TV library browses as series,
      // a movie library as movies; the home grid keeps the mixed
      // latest-added view it has always used.
      const kind = String(req.query.kind || '');
      const types = kind === 'series' ? 'Series' : kind === 'movies' ? 'Movie' : 'Movie,Episode,Video';
      const sort = String(req.query.sort || 'added');
      const sortBy = sort === 'name' ? ['SortName', 'Ascending'] : sort === 'year' ? ['ProductionYear', 'Descending'] : ['DateCreated', 'Descending'];
      const start = Math.max(0, Math.min(100000, parseInt(req.query.start, 10) || 0));
      const q = new URLSearchParams({
        ParentId: library, Recursive: 'true',
        IncludeItemTypes: types,
        Fields: 'RunTimeTicks,ProductionYear,SeriesName,IndexNumber,ParentIndexNumber,ChildCount,RecursiveChildCount',
        SortBy: sortBy[0], SortOrder: sortBy[1], Limit: '100', StartIndex: String(start),
      });
      const r = await jfGet(client, '/Users/' + client.userId + '/Items?' + q.toString());
      res.json({
        ok: true,
        items: (r.Items || []).map(mapJfItem),
        total: (typeof r.TotalRecordCount === 'number') ? r.TotalRecordCount : null,
        start,
      });
    } catch (e) {
      console.error('[v2] jellyfin items failed: ' + e.message);
      jfFail(res, e);
    }
  });

  app.get('/api/v2/jellyfin/image', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    const type = String(req.query.type || 'Primary');
    if (!id || !/^(Primary|Backdrop|Thumb)$/.test(type)) return res.status(400).json({ ok: false, error: 'bad-request' });
    const maxW = Math.min(800, Math.max(80, parseInt(req.query.maxWidth, 10) || 400));
    const url = client.baseUrl + '/Items/' + encodeURIComponent(id) + '/Images/' + type +
      '?maxWidth=' + maxW + '&api_key=' + encodeURIComponent(client.keyForUrl || client.token);
    try {
      const { up } = await openUpstream(url, { method: 'GET', headers: {} });
      if (up.statusCode === 401) {
        up.resume();
        return res.status(401).json({ ok: false, error: 'jellyfin-session-expired' });
      }
      res.status(up.statusCode);
      if (up.headers['content-type']) res.setHeader('Content-Type', up.headers['content-type']);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      up.pipe(res);
    } catch (e) {
      if (!res.headersSent) res.status(502).json({ ok: false, error: 'jellyfin-unreachable' });
    }
  });

  app.get('/api/v2/jellyfin/stream-info', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    const audioIdx = parseInt(req.query.audio, 10);
    const startSec = Math.max(0, Number(req.query.start) || 0);
    // Version (MediaSource) choice from the detail page. Ids are
    // Jellyfin UUIDs (dashed or not); anything else is rejected
    // before it reaches the PlaybackInfo body.
    const sourceId = String(req.query.source || '');
    if (sourceId && !/^[A-Za-z0-9_-]{1,64}$/.test(sourceId)) {
      return res.status(400).json({ ok: false, error: 'bad-request' });
    }
    try {
      const body = {
        UserId: client.userId, StartTimeTicks: Math.round(startSec * 1e7), IsPlayback: true, AutoOpenLiveStream: true,
        // Audio track choice is a PlaybackInfo parameter; subtitles
        // are delivered separately as WebVTT (see the subtitle
        // endpoint) so they never force a burn-in transcode.
        ...(Number.isInteger(audioIdx) ? { AudioStreamIndex: audioIdx } : {}),
        // Ask for the chosen version explicitly; without this the
        // server offers its own first choice (the 720p surprise).
        ...(sourceId ? { MediaSourceId: sourceId } : {}),
        DeviceProfile: {
          Name: 'TeslaDrive WebCodecs', MaxStreamingBitrate: 40000000,
          DirectPlayProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video' }],
          // HLS with fMP4 segments is the transcoding shape we ask
          // for — and the ONLY one: Remux prefers HTTP progressive
          // when both are offered, and its progressive endpoint
          // promotes copy-video MP4 output to Matroska (verified in
          // its source), which is how an MKV library kept serving
          // Matroska bytes under an MP4 label. HLS fMP4 segments are
          // stream-copied by the server and flattened back into one
          // fragmented MP4 by the media endpoint.
          TranscodingProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video', Protocol: 'hls', Context: 'Streaming', MaxAudioChannels: '2' }],
          CodecProfiles: [], ContainerProfiles: [],
          // Declare external subtitle delivery: an empty
          // SubtitleProfiles list tells the server we cannot
          // take subtitles at all, and it may omit them from
          // the offer (seen live: a title with subtitles
          // offered no subtitle choices). We fetch them as
          // WebVTT through the subtitle endpoint.
          // Embed entries matter most: for a remote (debrid)
          // source the server cannot extract embedded subtitles
          // on demand, so it drops embedded subtitle streams
          // from the offer unless the profile declares Embed
          // support for the codec — which is why phone clients
          // (mpv-based, embed everything) see subtitles the web
          // UI doesn't. We render cues ourselves from the
          // subtitle endpoint either way.
          SubtitleProfiles: [
            { Format: 'ass', Method: 'Embed' },
            { Format: 'srt', Method: 'Embed' },
            { Format: 'vtt', Method: 'Embed' },
            { Format: 'tx3g', Method: 'Embed' },
            { Format: 'vtt', Method: 'External' },
            { Format: 'srt', Method: 'External' },
            { Format: 'ass', Method: 'External' },
          ],
        },
      };
      const askPlaybackInfo = (extra) => fetchJson(client.baseUrl + '/Items/' + encodeURIComponent(id) + '/PlaybackInfo', {
        method: 'POST',
        headers: { ...jfHeaders(client), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...(extra || {}) }),
      });
      // The player demuxes MP4 only, and Jellyfin's offers cannot
      // be trusted on paper: seen live 2026-12-10, three attempts
      // in a row, PlaybackInfo metadata AND the stream URL both
      // said mp4 while the served bytes were Matroska (an MKV
      // library remuxed into its source container), and the player
      // buffered forever on bytes it cannot parse. So every offer
      // is verified against the actual first bytes before it is
      // handed to the player, escalating until the bytes really
      // are MP4:
      //   1. normal ask
      //   2. re-ask with direct play/stream disabled (forces a
      //      true transcode instead of a stream-copy remux)
      //   3. remux pipe: ffmpeg here stream-copies the first
      //      offer's URL into fragmented MP4 ourselves (HEVC
      //      re-encoded to H.264) when neither offer's bytes are
      //      playable MP4/HLS
      const streamContainer = (m) => String((m && (m.TranscodingContainer || m.Container)) || '').toLowerCase();
      // no-playable-source / no-stream-url used to return silently,
      // so a live "Playback error — no-stream-url" left nothing in
      // the logs to diagnose from. Log what the offer carried —
      // container, codecs, support flags; never URLs or keys.
      const describeSource = (m) => {
        if (!m) return 'no MediaSources';
        const ss = m.MediaStreams || [];
        const v = ss.find((s) => s.Type === 'Video') || {};
        const a = ss.find((s) => s.Type === 'Audio') || {};
        const flag = (x) => x == null ? '?' : x ? 'y' : 'n';
        return 'container=' + (m.Container || '?') +
          ' transcodingContainer=' + (m.TranscodingContainer || '?') +
          ' src=' + (v.Codec || '?') + '/' + (a.Codec || '?') +
          ' directPlay=' + flag(m.SupportsDirectPlay) +
          ' directStream=' + flag(m.SupportsDirectStream) +
          ' transcoding=' + flag(m.SupportsTranscoding);
      };
      const urlExt = (u) => {
        try {
          const m = /\.([a-z0-9]+)$/i.exec(new URL(u, 'http://x').pathname);
          return m ? m[1].toLowerCase() : '';
        } catch (e) { return ''; }
      };
      const absolute = (rel) => {
        const abs = rel.startsWith('http') ? rel : client.baseUrl + rel;
        const sep = abs.includes('?') ? '&' : '?';
        return client.keyForUrl && !/api_key=/i.test(abs) ? abs + sep + 'api_key=' + encodeURIComponent(client.keyForUrl) : abs;
      };
      // Read just enough of the stream to identify the container
      // from its magic bytes, then hang up. For a transcode URL
      // this briefly starts ffmpeg; Jellyfin stops it when the
      // connection drops, and the real playback request starts
      // its own.
      const sniffContainer = async (url) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 20000);
        try {
          const r = await fetch(url, { headers: { Range: 'bytes=0-65535' }, signal: ctl.signal, redirect: 'follow' });
          if (!r.ok && r.status !== 206) return 'http-' + r.status;
          const reader = r.body.getReader();
          let buf = Buffer.alloc(0);
          while (buf.length < 16) {
            const { done, value } = await reader.read();
            if (done) break;
            buf = Buffer.concat([buf, Buffer.from(value)]);
            if (buf.length > 262144) break;
          }
          ctl.abort();
          if (buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') return 'mp4';
          if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'matroska';
          if (buf.toString('latin1', 0, 7) === '#EXTM3U') return 'hls';
          return 'unknown:' + buf.toString('hex', 0, Math.min(8, buf.length));
        } catch (e) {
          return 'error:' + e.message.slice(0, 60);
        } finally {
          clearTimeout(timer);
        }
      };
      // Evaluate an offer by what it actually serves, never by its
      // labels (see the container saga above): an HLS offer is
      // verified down to its init segment, a progressive offer by
      // its first bytes. Returns 'hls' | 'mp4' | <what was found>.
      let hlsContentStart = null;
      const evaluateOffer = async (offerRel) => {
        if (/\.m3u8($|\?)/.test(offerRel)) {
          const v = await verifyHlsFmp4(absolute(offerRel), client.token, startSec);
          if (v.verdict === 'fmp4') { hlsContentStart = v.contentStart; return 'hls'; }
          return 'hls-' + v.verdict;
        }
        return sniffContainer(absolute(offerRel));
      };
      // The offer for the chosen version: PlaybackInfo may return
      // only that source or all of them — match by id (dash/case
      // insensitive, servers differ) instead of trusting [0]. A
      // requested id the server no longer returns (stale memory)
      // falls back to the first offer and says so in the log
      // rather than failing playback outright.
      const normId = (v) => String(v || '').replace(/-/g, '').toLowerCase();
      const pickSource = (sources) => {
        const list = sources || [];
        if (!sourceId) return list[0];
        const hit = list.find((m) => normId(m.Id) === normId(sourceId));
        if (hit) return hit;
        if (list.length) {
          console.log('[v2] jellyfin stream-info id=' + id.slice(0, 8) +
            ' requested source ' + sourceId.slice(0, 8) + ' not offered (' +
            list.length + ' source(s)); playing first offer');
        }
        return list[0];
      };
      let info = await askPlaybackInfo();
      let ms = pickSource(info.MediaSources);
      if (!ms) {
        console.error('[v2] jellyfin stream-info id=' + id.slice(0, 8) + ' offer1 no-playable-source: ' + describeSource(ms));
        return res.status(422).json({ ok: false, error: 'no-playable-source' });
      }
      let rel = ms.DirectStreamUrl || ms.TranscodingUrl;
      if (!rel) {
        console.error('[v2] jellyfin stream-info id=' + id.slice(0, 8) + ' offer1 no-stream-url: ' + describeSource(ms));
        return res.status(422).json({ ok: false, error: 'no-stream-url' });
      }
      const firstRel = rel;
      let mode = await evaluateOffer(rel);
      const diagStreams = ms.MediaStreams || [];
      const diagV = diagStreams.find((s) => s.Type === 'Video') || {};
      const diagA = diagStreams.find((s) => s.Type === 'Audio') || {};
      const diagParams = (() => {
        try {
          const u = new URL(rel, 'http://x');
          const keep = [];
          u.searchParams.forEach((v, k) => { if (!SECRET_PARAM_RE.test(k)) keep.push(k + '=' + v); });
          return keep.join('&').slice(0, 300);
        } catch (e) { return '?'; }
      })();
      console.log('[v2] jellyfin stream-info id=' + id + ' offer1 container=' + (streamContainer(ms) || '?') +
        ' ext=' + (urlExt(rel) || '?') + ' mode=' + mode +
        ' src=' + (ms.Container || '?') + '/' + (diagV.Codec || '?') + '/' + (diagA.Codec || '?') +
        ' params=' + diagParams);
      if (mode !== 'hls' && mode !== 'mp4') {
        info = await askPlaybackInfo({ EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true });
        ms = pickSource(info.MediaSources);
        if (!ms) {
          console.error('[v2] jellyfin stream-info id=' + id.slice(0, 8) + ' offer2(forced) no-playable-source: ' + describeSource(ms));
          return res.status(422).json({ ok: false, error: 'no-playable-source' });
        }
        rel = ms.DirectStreamUrl || ms.TranscodingUrl;
        if (!rel) {
          console.error('[v2] jellyfin stream-info id=' + id.slice(0, 8) + ' offer2(forced) no-stream-url: ' + describeSource(ms));
          return res.status(422).json({ ok: false, error: 'no-stream-url' });
        }
        mode = await evaluateOffer(rel);
        console.log('[v2] jellyfin stream-info id=' + id + ' offer2(forced) container=' + (streamContainer(ms) || '?') +
          ' ext=' + (urlExt(rel) || '?') + ' mode=' + mode);
      }
      // Last resort: remux it ourselves (ffmpeg stream-copy pipe).
      // The input is the first offer's URL — the plainest access to
      // the file, and ffmpeg reads HLS inputs too. Access failures
      // (HTTP/auth) are not container problems and fail readably.
      let remux = false;
      if (mode !== 'hls' && mode !== 'mp4') {
        if (/^(http-|error:|hls-error:)/.test(mode)) {
          console.error('[v2] jellyfin stream-info id=' + id + ' stream unreachable (mode=' + mode + ')');
          return res.status(422).json({
            ok: false, error: 'stream-unreachable',
            detail: "This title's stream couldn't be reached — it may be unavailable right now.",
          });
        }
        remux = true;
        rel = firstRel;
        console.log('[v2] jellyfin stream-info id=' + id + ' engaging remux pipe (mode=' + mode + ' start=' + startSec + 's)');
      }
      const hls = mode === 'hls' && !remux;
      const withKey = absolute(rel);
      const msStreams = ms.MediaStreams || [];
      const tok = remux
        ? putMediaToken({
            kind: 'remux', url: withKey, mime: 'video/mp4', refresh: null,
            startSec,
            audioIndex: Number.isInteger(audioIdx) ? audioIdx : null,
            videoCodec: String((msStreams.find((s) => s.Type === 'Video') || {}).Codec || '').toLowerCase(),
            audioCodec: String((msStreams.find((s) => s.Type === 'Audio') || {}).Codec || '').toLowerCase(),
          })
        : hls
          ? putMediaToken({
              kind: 'hls', url: withKey, mime: 'video/mp4', refresh: null,
              token: client.token, // segment fetches stay server-side
              startSec,
            })
          : putMediaToken({
              url: withKey, mime: 'video/mp4',
              refresh: null, // PlaybackInfo URLs are session-scoped; a 403 surfaces to the client, which re-asks for stream-info.
            });
      const vStream = (ms.MediaStreams || []).find((s) => s.Type === 'Video') || {};
      const aStream = (ms.MediaStreams || []).find((s) => s.Type === 'Audio') || {};
      console.log('[v2] jellyfin streams id=' + id.slice(0, 8) +
        ' source=' + String(ms.Id || '?').slice(0, 8) +
        (sourceId ? ' (requested ' + sourceId.slice(0, 8) + ')' : '') + ' [' +
        msStreams.map((st) => st.Type + ':' + st.Index + '/' + (st.Codec || '?') + '/' + (st.Language || '-')).join(' ') + ']');
      console.log('[v2] jellyfin stream-info id=' + id + ' direct=' + !!ms.DirectStreamUrl + ' transcode=' + !!ms.TranscodingUrl +
        ' container=' + (streamContainer(ms) || '?') +
        ' path=' + (() => { try { return new URL(withKey).pathname; } catch (e) { return '?'; } })());
      res.json({
        ok: true, provider: 'jellyfin', id,
        title: ms.Name || '', duration: ms.RunTimeTicks ? Math.round(ms.RunTimeTicks / 1e7) : null, live: false,
        playSessionId: info.PlaySessionId || null,
        // HLS-flattened and remuxed streams cannot byte-seek; the
        // client restarts playback at the target time (stream-info
        // &start=), and chunk timestamps shift by timeOffset.
        remux, hls, seekMode: (remux || hls) ? 'restart' : 'byte',
        // HLS segments carry absolute tfdt, so the player should
        // trust chunk timestamps raw; the remux pipe's output
        // starts at ~0 and needs the timeOffset shift instead.
        absoluteTs: !!hls,
        timeOffset: remux ? startSec : hls ? (hlsContentStart != null ? hlsContentStart : startSec) : 0,
        // Jellyfin serves one combined (muxed) stream: a single track
        // entry carries both codecs; the client demuxes both from it.
        tracks: [{
          kind: 'av', codec: vStream.Codec === 'h264' ? 'avc1.640028' : (vStream.Codec || ''),
          audioCodec: aStream.Codec || 'aac', width: vStream.Width || null, height: vStream.Height || null,
          url: '/api/v2/media/' + tok,
        }],
        heights: vStream.Height ? [vStream.Height] : [],
        streams: mapJfStreams(ms),
      });
    } catch (e) {
      console.error('[v2] jellyfin stream-info failed: ' + e.message);
      jfFail(res, e);
    }
  });

  // Playback progress, the way real Jellyfin clients report it: this
  // is what drives Continue Watching / watched state on the server.
  app.post('/api/v2/jellyfin/progress', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const b = req.body || {};
    const itemId = String(b.itemId || '');
    const event = String(b.event || 'progress');
    if (!itemId || !/^(start|progress|stop)$/.test(event)) return res.status(400).json({ ok: false, error: 'bad-request' });
    const path = event === 'start' ? '/Sessions/Playing' : event === 'stop' ? '/Sessions/Playing/Stopped' : '/Sessions/Playing/Progress';
    try {
      const up = await fetchJson(client.baseUrl + path, {
        method: 'POST',
        headers: { 'X-Emby-Token': client.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ItemId: itemId,
          PlaySessionId: b.playSessionId || undefined,
          PositionTicks: Math.round((Number(b.positionSec) || 0) * 1e7),
          IsPaused: !!b.paused,
          CanSeek: true,
        }),
      });
      console.log('[v2] jellyfin progress ' + event + ' item=' + itemId.slice(0, 8) +
        ' pos=' + Math.round(Number(b.positionSec) || 0) + 's upstream=' + JSON.stringify(up).slice(0, 80));
      res.json({ ok: true });
    } catch (e) {
      console.log('[v2] jellyfin progress ' + event + ' item=' + itemId.slice(0, 8) + ' FAILED: ' + e.message.slice(0, 120));
      jfFail(res, e);
    }
  });

  // ---- Jellyfin: detail, series, discovery, user data ---------------
  // The endpoints a full client needs beyond the home shelves:
  // item detail (bio/cast/streams), seasons + episodes, Next Up,
  // library-wide search, similar titles, watched/favourite marking,
  // and external subtitle delivery for the player's CC overlay.
  async function jfCall(client, method, pathname) {
    const { up } = await openUpstream(client.baseUrl + pathname, {
      method, headers: { 'X-Emby-Token': client.token },
    });
    await new Promise((resolve, reject) => { up.on('data', () => {}); up.on('end', resolve); up.on('error', reject); });
    if (up.statusCode < 200 || up.statusCode >= 300) {
      const e = new Error('jellyfin ' + method + ' ' + pathname.split('?')[0] + ' -> ' + up.statusCode);
      e.status = up.statusCode;
      throw e;
    }
  }
  function mapJfStreams(ms) {
    const streams = (ms && ms.MediaStreams) || [];
    return {
      mediaSourceId: ms ? ms.Id : null,
      audio: streams.filter((s) => s.Type === 'Audio').map((s) => ({
        index: s.Index,
        title: s.DisplayTitle || s.Language || ('Audio ' + s.Index), isDefault: !!s.IsDefault,
      })),
      subtitles: streams.filter((s) => s.Type === 'Subtitle').map((s) => ({
        index: s.Index, lang: s.Language || '',
        title: s.DisplayTitle || s.Language || ('Subtitle ' + s.Index),
      })),
    };
  }
  // One playable version of an item. Everything the version
  // selector labels itself with, plus that version's own
  // audio/subtitle tracks (indices are per-source, so the
  // pickers must rebuild from these when the version changes).
  // No URLs, no keys; name falls back to the file basename.
  function mapJfSource(ms) {
    const streams = (ms && ms.MediaStreams) || [];
    const v = streams.find((st) => st.Type === 'Video') || {};
    const base = String(ms.Path || '').split(/[\/]/).pop();
    return {
      id: ms.Id || null,
      name: ms.Name || base || '',
      container: ms.Container || '',
      width: v.Width || null,
      height: v.Height || null,
      videoCodec: v.Codec || '',
      audioCodecs: [...new Set(streams.filter((st) => st.Type === 'Audio').map((st) => st.Codec).filter(Boolean))],
      bitrate: ms.Bitrate || v.Bitrate || null,
      size: ms.Size || null,
      runtimeSec: ms.RunTimeTicks ? Math.round(ms.RunTimeTicks / 1e7) : null,
      streams: mapJfStreams(ms),
    };
  }
  function mapJfDetail(it) {
    const ud = it.UserData || {};
    const base = mapJfItem(it);
    base.overview = it.Overview || '';
    base.genres = it.Genres || [];
    base.rating = it.CommunityRating || null;
    base.officialRating = it.OfficialRating || null;
    base.favourite = !!ud.IsFavorite;
    base.cast = (it.People || []).filter((p) => p.Type === 'Actor').slice(0, 12)
      .map((p) => ({ name: p.Name, role: p.Role || '' }));
    base.seriesId = it.SeriesId || null;
    base.seasonId = it.SeasonId || null;
    base.childCount = it.ChildCount != null ? it.ChildCount : null;
    base.recursiveChildCount = it.RecursiveChildCount != null ? it.RecursiveChildCount : null;
    base.streams = mapJfStreams((it.MediaSources || [])[0]);
    // Always present (possibly empty/single): the client shows
    // the version selector only when there is a real choice.
    base.mediaSources = (it.MediaSources || []).map(mapJfSource);
    return base;
  }
  const jfErr = (res) => (e) => {
    console.error('[v2] jellyfin failed: ' + e.message);
    jfFail(res, e);
  };

  app.get('/api/v2/jellyfin/item', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      const t0 = Date.now();
      const it = await jfGet(client, '/Users/' + client.userId + '/Items/' + encodeURIComponent(id));
      const detStreams = ((it.MediaSources || [])[0] || {}).MediaStreams || [];
      console.log('[v2] jellyfin detail id=' + id.slice(0, 8) + ' in ' + (Date.now() - t0) + 'ms sources=' +
        (it.MediaSources || []).length + ' streams=[' +
        detStreams.map((st) => st.Type + ':' + st.Index + '/' + (st.Codec || '?') + '/' + (st.Language || '-')).join(' ') + ']');
      res.json({ ok: true, item: mapJfDetail(it) });
    } catch (e) { jfErr(res)(e); }
  });

  app.get('/api/v2/jellyfin/seasons', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      const t0 = Date.now();
      const r = await jfGet(client, '/Shows/' + encodeURIComponent(id) + '/Seasons?UserId=' + client.userId);
      console.log('[v2] jellyfin seasons id=' + id.slice(0, 8) + ' in ' + (Date.now() - t0) + 'ms count=' + (r.Items || []).length);
      res.json({
        ok: true,
        seasons: (r.Items || []).map((s) => ({
          id: s.Id, title: s.Name, index: s.IndexNumber != null ? s.IndexNumber : null,
          childCount: s.ChildCount != null ? s.ChildCount : null,
          imageTag: (s.ImageTags && s.ImageTags.Primary) || null,
        })),
      });
    } catch (e) { jfErr(res)(e); }
  });

  app.get('/api/v2/jellyfin/episodes', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    const season = String(req.query.season || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      const q = new URLSearchParams({ UserId: client.userId, Fields: 'Overview,RunTimeTicks', Limit: '300' });
      if (season) q.set('SeasonId', season);
      const t0 = Date.now();
      const r = await jfGet(client, '/Shows/' + encodeURIComponent(id) + '/Episodes?' + q.toString());
      console.log('[v2] jellyfin episodes id=' + id.slice(0, 8) + ' in ' + (Date.now() - t0) + 'ms count=' + (r.Items || []).length);
      res.json({
        ok: true,
        episodes: (r.Items || []).map((ep) => {
          const m = mapJfItem(ep);
          m.overview = ep.Overview || '';
          m.seasonId = ep.SeasonId || null;
          return m;
        }),
      });
    } catch (e) { jfErr(res)(e); }
  });

  app.get('/api/v2/jellyfin/nextup', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    try {
      const q = new URLSearchParams({
        UserId: client.userId, Limit: '12',
        Fields: 'RunTimeTicks,SeriesName,IndexNumber,ParentIndexNumber',
      });
      const r = await jfGet(client, '/Shows/NextUp?' + q.toString());
      res.json({ ok: true, items: (r.Items || []).map(mapJfItem) });
    } catch (e) { jfErr(res)(e); }
  });

  app.get('/api/v2/jellyfin/search', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const term = String(req.query.q || '').trim();
    if (!term) return res.json({ ok: true, items: [], total: 0, start: 0 });
    try {
      const start = Math.max(0, Math.min(100000, parseInt(req.query.start, 10) || 0));
      const q = new URLSearchParams({
        SearchTerm: term, Recursive: 'true',
        IncludeItemTypes: 'Movie,Series,Episode',
        Fields: 'RunTimeTicks,ProductionYear,SeriesName,IndexNumber,ParentIndexNumber',
        Limit: '48', StartIndex: String(start),
      });
      const r = await jfGet(client, '/Users/' + client.userId + '/Items?' + q.toString());
      res.json({
        ok: true,
        items: (r.Items || []).map(mapJfItem),
        total: (typeof r.TotalRecordCount === 'number') ? r.TotalRecordCount : null,
        start,
      });
    } catch (e) { jfErr(res)(e); }
  });

  app.get('/api/v2/jellyfin/similar', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      const q = new URLSearchParams({
        UserId: client.userId, Limit: '12',
        Fields: 'RunTimeTicks,ProductionYear,SeriesName,IndexNumber,ParentIndexNumber',
      });
      const t0 = Date.now();
      const r = await jfGet(client, '/Items/' + encodeURIComponent(id) + '/Similar?' + q.toString());
      console.log('[v2] jellyfin similar id=' + id.slice(0, 8) + ' in ' + (Date.now() - t0) + 'ms count=' + (r.Items || []).length);
      res.json({ ok: true, items: (r.Items || []).map(mapJfItem) });
    } catch (e) { jfErr(res)(e); }
  });

  app.post('/api/v2/jellyfin/played', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String((req.body && req.body.id) || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      await jfCall(client, req.body.played ? 'POST' : 'DELETE',
        '/Users/' + client.userId + '/PlayedItems/' + encodeURIComponent(id));
      res.json({ ok: true, played: !!req.body.played });
    } catch (e) { jfErr(res)(e); }
  });

  app.post('/api/v2/jellyfin/favourite', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String((req.body && req.body.id) || '');
    if (!id) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      await jfCall(client, req.body.favourite ? 'POST' : 'DELETE',
        '/Users/' + client.userId + '/FavoriteItems/' + encodeURIComponent(id));
      res.json({ ok: true, favourite: !!req.body.favourite });
    } catch (e) { jfErr(res)(e); }
  });

  // Subtitle delivery for the player's CC overlay, normalized to
  // the same cue JSON the YouTube captions endpoint returns.
  // External tracks come from Jellyfin's subtitle route as WebVTT;
  // embedded tracks on a remote (debrid) source are never extracted
  // by the server (its subtitle endpoint 404s by design), so those
  // are self-extracted here with ffmpeg — see the subtitle endpoint
  // below.
  function parseVttCues(text) {
    const cues = [];
    const blocks = String(text).replace(/\r\n/g, '\n').split(/\n\n+/);
    const ts = (s) => {
      const m = /(\d+):(\d{2}):(\d{2})[.,](\d{3})/.exec(s) || /(\d+):(\d{2})[.,](\d{3})/.exec(s);
      if (!m) return null;
      return m.length === 5
        ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000
        : (+m[1]) * 60 + (+m[2]) + (+m[3]) / 1000;
    };
    for (const b of blocks) {
      const arrow = b.indexOf('-->');
      if (arrow < 0) continue;
      const lineStart = b.lastIndexOf('\n', arrow) + 1;
      const lineEnd = b.indexOf('\n', arrow);
      const timing = b.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
      const parts = timing.split('-->');
      const start = ts(parts[0].trim());
      const end = ts((parts[1] || '').trim().split(/\s+/)[0]);
      if (start == null || end == null) continue;
      const body = b.slice(lineEnd < 0 ? b.length : lineEnd + 1)
        .replace(/<[^>]+>/g, '').trim();
      if (body) cues.push({ start, dur: Math.max(0.1, end - start), text: body });
    }
    return cues;
  }
  const jfCueCache = new Map();
  const jfCueInflight = new Map(); // cacheKey -> Promise<cues>
  // Extracting embedded subtitles from a remote source takes ~a
  // minute of reading the file, and update.sh restarts the
  // container on every deploy — an in-memory cache would repay
  // that minute after every redeploy. Persist cues next to the
  // Jellyfin sessions file (same directory logic).
  const jfCueCacheFile = path.join(path.dirname(jfSessionsFile), 'jellyfin-subtitle-cache.json');
  function jfSaveCueCache() {
    try {
      const obj = {};
      for (const [k, cues] of jfCueCache) obj[k] = cues;
      fs.mkdirSync(path.dirname(jfCueCacheFile), { recursive: true });
      fs.writeFileSync(jfCueCacheFile, JSON.stringify(obj), { mode: 0o600 });
    } catch (e) { console.error('[v2] jellyfin subtitle cache save failed: ' + e.message); }
  }
  (function jfLoadCueCache() {
    try {
      if (!fs.existsSync(jfCueCacheFile)) return;
      const obj = JSON.parse(fs.readFileSync(jfCueCacheFile, 'utf8'));
      for (const [k, cues] of Object.entries(obj || {})) {
        if (!Array.isArray(cues) || !cues.length) continue;
        if (!cues.every((c) => c && Number.isFinite(c.start) && Number.isFinite(c.dur) && typeof c.text === 'string')) continue;
        jfCueCache.set(k, cues);
      }
      while (jfCueCache.size > 24) jfCueCache.delete(jfCueCache.keys().next().value);
      if (jfCueCache.size) console.log('[v2] jellyfin restored ' + jfCueCache.size + ' subtitle track(s) from disk');
    } catch (e) { /* missing or corrupt file: start empty */ }
  })();
  // Minimal ASS/SSA Dialogue parser: enough for cue timing and
  // plain text (styling tags stripped, \\N -> newline).
  function parseAssCues(text) {
    const cues = [];
    let fields = null;
    const ts = (v) => {
      const m = /(\d+):(\d{2}):(\d{2})[.,](\d{2,3})/.exec(String(v).trim());
      if (!m) return null;
      return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4].padEnd(3, '0')) / 1000;
    };
    for (const line of String(text).split(/\r?\n/)) {
      if (/^Format:/i.test(line) && !fields) {
        fields = line.slice(7).split(',').map((f) => f.trim().toLowerCase());
        continue;
      }
      if (!/^Dialogue:/i.test(line)) continue;
      const parts = line.slice(9).split(',');
      const f = fields || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
      const get = (name) => parts[f.indexOf(name)];
      const start = ts(get('start'));
      const end = ts(get('end'));
      if (start == null || end == null) continue;
      const body = parts.slice(f.indexOf('text')).join(',')
        .replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\h/g, ' ').trim();
      if (body) cues.push({ start, dur: Math.max(0.1, end - start), text: body });
    }
    return cues.sort((a, b) => a.start - b.start);
  }

  async function extractEmbeddedSubtitles(client, id, index, sourceId) {
    const body = {
      UserId: client.userId, IsPlayback: true, AutoOpenLiveStream: true,
      // Track indices are per-version: extract from the version
      // being played, not whichever the server offers first.
      ...(sourceId && /^[A-Za-z0-9_-]{1,64}$/.test(sourceId) ? { MediaSourceId: sourceId } : {}),
      DeviceProfile: {
        Name: 'TeslaDrive WebCodecs', MaxStreamingBitrate: 40000000,
        // Ask for direct play of the original container: the
        // transcoding offer strips subtitle tracks, the original
        // file carries them all.
        DirectPlayProfiles: [
          { Container: 'mkv', Type: 'Video' },
          { Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video' },
        ],
        TranscodingProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video', Protocol: 'http', Context: 'Streaming', MaxAudioChannels: '2' }],
        CodecProfiles: [], ContainerProfiles: [], SubtitleProfiles: [],
      },
    };
    const info = await fetchJson(client.baseUrl + '/Items/' + encodeURIComponent(id) + '/PlaybackInfo', {
      method: 'POST',
      headers: { ...jfHeaders(client), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const normId = (v) => String(v || '').replace(/-/g, '').toLowerCase();
    const ms = (info.MediaSources || []).find((m) => sourceId && normId(m.Id) === normId(sourceId)) ||
      (info.MediaSources || [])[0] || {};
    let rel = ms.DirectStreamUrl || ms.TranscodingUrl;
    if (!rel) {
      // Direct-play offers often carry no URL: the client
      // constructs the static stream URL itself.
      const container = String(ms.Container || 'mkv').toLowerCase();
      const dash = (v) => /^[0-9a-f]{32}$/i.test(v)
        ? v.slice(0, 8) + '-' + v.slice(8, 12) + '-' + v.slice(12, 16) + '-' + v.slice(16, 20) + '-' + v.slice(20)
        : v;
      rel = '/Videos/' + dash(id) + '/stream.' + container + '?Static=true' +
        '&MediaSourceId=' + encodeURIComponent(dash(ms.Id || id)) +
        '&ApiKey=' + encodeURIComponent(client.keyForUrl || client.token);
      console.log('[v2] jellyfin subtitle extract constructed static URL container=' + container +
        ' supportsDirectPlay=' + !!ms.SupportsDirectPlay + ' supportsDirectStream=' + !!ms.SupportsDirectStream +
        ' supportsTranscoding=' + !!ms.SupportsTranscoding);
    }
    const url = new URL(rel, client.baseUrl).toString();
    console.log('[v2] jellyfin subtitle extract id=' + id.slice(0, 8) + ' index=' + index +
      ' via ffmpeg direct=' + !!ms.DirectStreamUrl + ' path=' + new URL(url).pathname);
    const started = Date.now();
    // ffmpeg slot (max 2 concurrent remux/extraction jobs): an
    // extraction reads much of the file for up to 180s, so parallel
    // selections must queue instead of spawning parallel reads
    // (audit 2026-12-14).
    let releaseFfmpeg = null;
    try {
      releaseFfmpeg = await ffLimit.acquire();
    } catch (e) {
      throw new Error('subtitle extract busy — try again in a moment');
    }
    let text;
    try {
      text = await new Promise((resolve, reject) => {
      const ff = spawn(process.env.FFMPEG || 'ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-i', url,
        '-map', '0:' + index + '?',
        '-f', 'webvtt', 'pipe:1',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      let size = 0;
      let errTail = '';
      const killer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, 180000);
      ff.stdout.on('data', (c) => { size += c.length; if (size <= 8 * 1024 * 1024) chunks.push(c); });
      ff.stderr.on('data', (c) => { errTail = (errTail + c.toString()).slice(-1200); });
      ff.on('error', (e) => { clearTimeout(killer); reject(e); });
      ff.on('close', (code) => {
        clearTimeout(killer);
        if (code === 0 || chunks.length) resolve(Buffer.concat(chunks).toString('utf8'));
        else reject(new Error('ffmpeg subtitle extract exit ' + code + ': ' + redactSecrets(errTail.trim()).slice(-600)));
      });
      });
    } finally {
      releaseFfmpeg();
    }
    const cues = parseVttCues(text);
    console.log('[v2] jellyfin subtitle extract id=' + id.slice(0, 8) + ' index=' + index +
      ' cues=' + cues.length + ' in ' + Math.round((Date.now() - started) / 1000) + 's');
    return cues;
  }

  app.get('/api/v2/jellyfin/subtitle', async (req, res) => {
    const client = await getJfClient(req).catch(() => null);
    if (!client) return jfNoClient(req, res);
    const id = String(req.query.id || '');
    const ms = String(req.query.ms || '');
    const index = String(req.query.index || '');
    if (!id || !ms || !/^\d+$/.test(index)) return res.status(400).json({ ok: false, error: 'bad-request' });
    const cacheKey = id + '|' + ms + '|' + index;
    try {
      if (!jfCueCache.has(cacheKey) && !jfCueInflight.has(cacheKey)) {
        // One load per track at a time: extraction reads much of
        // the file, so repeated selections while it runs must
        // share the same promise, not spawn parallel ffmpeg reads.
        jfCueInflight.set(cacheKey, (async () => {
        // Route shapes differ across servers/versions: canonical
        // Jellyfin carries a start-position segment
        // (.../Subtitles/{index}/0/Stream.vtt), some builds only
        // accept that form, and ASS tracks may only serve native
        // .ass. Try in order, log each attempt.
        // The subtitle handler parses both ids as UUIDs; the
        // undashed form the client carries 404s there even
        // though other routes accept it. Re-dash 32-hex ids.
        const dashUuid = (v) => /^[0-9a-f]{32}$/i.test(v)
          ? v.slice(0, 8) + '-' + v.slice(8, 12) + '-' + v.slice(12, 16) + '-' + v.slice(16, 20) + '-' + v.slice(20)
          : v;
        const base = client.baseUrl + '/Videos/' + encodeURIComponent(dashUuid(id)) + '/' + encodeURIComponent(dashUuid(ms)) +
          '/Subtitles/' + index;
        const attempts = [
          { url: base + '/0/Stream.vtt', parse: parseVttCues },
          { url: base + '/Stream.vtt', parse: parseVttCues },
          { url: base + '/0/Stream.ass', parse: parseAssCues },
          { url: base + '/Stream.ass', parse: parseAssCues },
        ];
        let cues = null;
        let lastErr = null;
        for (const a of attempts) {
          try {
            const { text } = await fetchTextHeaders(a.url, jfHeaders(client));
            cues = a.parse(text);
            console.log('[v2] jellyfin subtitle id=' + id.slice(0, 8) + ' index=' + index +
              ' via ' + new URL(a.url).pathname.split('/').slice(-2).join('/') + ' cues=' + cues.length);
            if (cues.length) break;
          } catch (e) {
            lastErr = e;
            console.log('[v2] jellyfin subtitle id=' + id.slice(0, 8) + ' index=' + index +
              ' via ' + new URL(a.url).pathname.split('/').slice(-2).join('/') + ' FAILED ' + e.message.slice(0, 80));
          }
        }
        if (!cues || !cues.length) {
          // Embedded subtitles on a remote (debrid) source are
          // never extracted by the server — its subtitle endpoint
          // 404s by design, and phone clients only see them
          // because mpv demuxes the embedded track itself. Our
          // equivalent: pull the progressive stream (Matroska
          // bytes carrying every track) and extract the subtitle
          // track with ffmpeg here. Reads much of the file, so
          // cues are cached; first selection may take a while.
          cues = await extractEmbeddedSubtitles(client, id, parseInt(index, 10), ms);
        }
        if (!cues || !cues.length) throw lastErr || new Error('no cues parsed');
        jfCueCache.set(cacheKey, cues);
        if (jfCueCache.size > 24) jfCueCache.delete(jfCueCache.keys().next().value);
        jfSaveCueCache();
        return cues;
        })().finally(() => jfCueInflight.delete(cacheKey)));
      }
      const cues = jfCueCache.get(cacheKey) || await jfCueInflight.get(cacheKey);
      res.json({ ok: true, cues });
    } catch (e) { jfErr(res)(e); }
  });

  // ---- YouTube sign-in (OAuth device flow) --------------------------
  // The car shows a short code; the user approves on their phone at
  // the verification URL; the browser polls here until Google issues
  // tokens, which are returned to the car browser and stored there —
  // the server never keeps a user's Google tokens. Needs Ian's own
  // Google Cloud OAuth client (type: TVs and Limited Input devices)
  // in YT_OAUTH_CLIENT_ID / YT_OAUTH_CLIENT_SECRET.
  const YT_OAUTH_ID = process.env.YT_OAUTH_CLIENT_ID || '';
  const YT_OAUTH_SECRET = process.env.YT_OAUTH_CLIENT_SECRET || '';
  const YT_OAUTH_BASE = (process.env.YT_OAUTH_BASE || 'https://oauth2.googleapis.com').replace(/\/+$/, '');
  const ytFlows = new Map(); // flowId -> { deviceCode, interval, expiresAt }

  function postForm(url, params) {
    return new Promise((resolve, reject) => {
      const data = new URLSearchParams(params).toString();
      const u = new URL(url);
      const lib = u.protocol === 'http:' ? require('http') : require('https');
      const rq = lib.request({
        method: 'POST', hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) },
      }, (rs) => {
        let buf = '';
        rs.on('data', (c) => { buf += c; });
        rs.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (e) { /* leave null */ }
          resolve({ status: rs.statusCode, json });
        });
      });
      rq.on('error', reject);
      rq.end(data);
    });
  }

  app.get('/api/v2/youtube/oauth-status', (req, res) => {
    res.json({ ok: true, configured: !!(YT_OAUTH_ID && YT_OAUTH_SECRET) });
  });

  app.post('/api/v2/youtube/device/start', async (req, res) => {
    if (!YT_OAUTH_ID || !YT_OAUTH_SECRET) {
      return res.status(501).json({ ok: false, error: 'oauth-not-configured', detail: 'Set YT_OAUTH_CLIENT_ID and YT_OAUTH_CLIENT_SECRET on the server.' });
    }
    try {
      const r = await postForm(YT_OAUTH_BASE + '/device/code', {
        client_id: YT_OAUTH_ID,
        // Device flow (TVs / limited-input) supports only a
        // specific set of scopes — youtube.force-ssl is NOT one of
        // them (Google returns 'Invalid device flow scope'). The
        // plain youtube scope is allowed and covers everything we
        // use (subscriptions, liked videos, playlists, like /
        // subscribe writes).
        scope: 'https://www.googleapis.com/auth/youtube',
      });
      if (!r.json || !r.json.device_code) {
        const gErr = r.json && (r.json.error_description || r.json.error);
        throw new Error('device code request failed (' + r.status + (gErr ? ': ' + gErr : '') + ')');
      }
      const flow = crypto.randomBytes(12).toString('base64url');
      ytFlows.set(flow, {
        deviceCode: r.json.device_code,
        interval: r.json.interval || 5,
        expiresAt: Date.now() + (r.json.expires_in || 1800) * 1000,
      });
      if (ytFlows.size > 20) ytFlows.delete(ytFlows.keys().next().value);
      res.json({
        ok: true, flow,
        user_code: r.json.user_code,
        verification_url: r.json.verification_url || 'https://www.google.com/device',
        expires_in: r.json.expires_in || 1800,
        interval: r.json.interval || 5,
      });
    } catch (e) {
      console.error('[v2] youtube device start failed: ' + e.message);
      res.status(502).json({ ok: false, error: 'device-start-failed', detail: e.message.slice(0, 140) });
    }
  });

  app.post('/api/v2/youtube/device/poll', async (req, res) => {
    const flow = String((req.body && req.body.flow) || '');
    const f = ytFlows.get(flow);
    if (!f) return res.status(404).json({ ok: false, status: 'unknown-flow' });
    if (Date.now() > f.expiresAt) { ytFlows.delete(flow); return res.json({ ok: false, status: 'expired' }); }
    try {
      const r = await postForm(YT_OAUTH_BASE + '/token', {
        client_id: YT_OAUTH_ID, client_secret: YT_OAUTH_SECRET,
        device_code: f.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (r.json && r.json.access_token) {
        ytFlows.delete(flow);
        return res.json({
          ok: true, status: 'authorized',
          access_token: r.json.access_token,
          refresh_token: r.json.refresh_token || null,
          expires_in: r.json.expires_in || 3600,
        });
      }
      const err = (r.json && r.json.error) || '';
      if (err === 'authorization_pending') return res.json({ ok: true, status: 'pending' });
      if (err === 'slow_down') { f.interval += 5; return res.json({ ok: true, status: 'pending', interval: f.interval }); }
      ytFlows.delete(flow);
      return res.json({ ok: false, status: err === 'access_denied' ? 'denied' : (err || 'failed') });
    } catch (e) {
      res.status(502).json({ ok: false, status: 'poll-failed', detail: e.message.slice(0, 120) });
    }
  });

  app.post('/api/v2/youtube/refresh', async (req, res) => {
    const rt = String((req.body && req.body.refresh_token) || '');
    if (!rt || !YT_OAUTH_ID || !YT_OAUTH_SECRET) return res.status(400).json({ ok: false, error: 'bad-request' });
    try {
      const r = await postForm(YT_OAUTH_BASE + '/token', {
        client_id: YT_OAUTH_ID, client_secret: YT_OAUTH_SECRET,
        refresh_token: rt, grant_type: 'refresh_token',
      });
      if (!r.json || !r.json.access_token) throw new Error('refresh failed (' + r.status + ')');
      res.json({ ok: true, access_token: r.json.access_token, expires_in: r.json.expires_in || 3600 });
    } catch (e) {
      res.status(502).json({ ok: false, error: 'refresh-failed', detail: e.message.slice(0, 120) });
    }
  });
}

module.exports = { registerV2 };
