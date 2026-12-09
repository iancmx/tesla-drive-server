'use strict';
/*
 * v2 pass-through API — see docs/ARCHITECTURE-V2.md.
 *
 * The server never transcodes on this path: providers resolve the
 * source's own H.264/AAC stream URLs, the media endpoint relays byte
 * ranges between the source and the car (media hosts send no CORS
 * headers a browser could use, so a same-origin relay is required),
 * and the client demuxes + decodes with WebCodecs.
 *
 * Clean-room implementation; concepts are the standard web-player
 * approach. Providers: youtube (yt-dlp), jellyfin (its own API).
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const WATCH_URL = (id) => 'https://www.youtube.com/watch?v=' + id;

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
  return JSON.parse(text);
}

// ---------------------------------------------------------------------
// registerV2(app, { ytDlp })
//   ytDlp: server.js's wrapper — (args, timeoutMs, maxBuffer) =>
//          Promise<stdout>, rejecting with .type/.stderr on failure.
// ---------------------------------------------------------------------
function registerV2(app, { ytDlp }) {

  // ---- media range proxy -------------------------------------------
  async function proxyMedia(req, res) {
    const entry = getMediaToken(req.params.token);
    if (!entry) return res.status(404).json({ ok: false, error: 'media-token-expired' });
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
      up.pipe(res);
      req.on('close', () => { try { up.destroy(); } catch (e) {} });
      return;
    }
  }
  app.get('/api/v2/media/:token', proxyMedia);
  app.head('/api/v2/media/:token', proxyMedia);

  // ---- providers ----------------------------------------------------
  app.get('/api/v2/providers', (req, res) => {
    res.json({
      ok: true,
      providers: {
        youtube: { ready: true },
        jellyfin: { ready: jellyfinConfigured(), url: JELLYFIN_URL || null },
      },
    });
  });

  // ---- YouTube provider --------------------------------------------
  // Resolve the DASH format set once; the refresh closures re-run the
  // same selection to mint a fresh signed URL for the same itag.
  async function resolveYouTubeFormats(videoId) {
    const out = await ytDlp(['-J', '--no-playlist', '--no-warnings', WATCH_URL(videoId)],
      45000, 32 * 1024 * 1024);
    return JSON.parse(out);
  }

  function pickYouTubeTracks(info, quality) {
    const formats = (info.formats || []).filter((f) => f && f.url && /^https?:\/\//.test(f.url));
    const videos = formats
      .filter((f) => f.vcodec && f.vcodec.startsWith('avc1') && (!f.acodec || f.acodec === 'none') && f.height)
      .sort((a, b) => (b.height - a.height) || ((b.tbr || 0) - (a.tbr || 0)));
    const audios = formats
      .filter((f) => f.acodec && f.acodec.startsWith('mp4a') && (!f.vcodec || f.vcodec === 'none'))
      .sort((a, b) => ((b.abr || b.tbr || 0) - (a.abr || a.tbr || 0)));
    if (!videos.length || !audios.length) return null;
    const want = parseInt(quality, 10) || 720;
    const video = videos.find((f) => f.height <= want) || videos[videos.length - 1];
    return { video, audio: audios[0], heights: [...new Set(videos.map((f) => f.height))].sort((a, b) => b - a) };
  }

  app.get('/api/v2/stream-info', async (req, res) => {
    const provider = String(req.query.provider || 'youtube');
    if (provider !== 'youtube') {
      return res.status(400).json({ ok: false, error: 'use the provider-specific stream-info endpoint' });
    }
    const id = String(req.query.v || '');
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid video id' });
    const quality = req.query.quality;
    try {
      const t0 = Date.now();
      let info = await resolveYouTubeFormats(id);
      if (info.is_live) {
        return res.status(422).json({ ok: false, error: 'live-not-supported', detail: 'Live streams stay on the MPEG-1 engine for now.' });
      }
      let picked = pickYouTubeTracks(info, quality);
      if (!picked) {
        return res.status(422).json({ ok: false, error: 'no-h264-formats', detail: 'No H.264/AAC DASH formats for this video; use the MPEG-1 engine.' });
      }
      const mkRefresh = (itag) => async () => {
        const fresh = await resolveYouTubeFormats(id);
        const f = (fresh.formats || []).find((x) => String(x.format_id) === String(itag) && x.url);
        if (!f) throw new Error('format gone on re-resolve');
        return f.url;
      };
      const vTok = putMediaToken({ url: picked.video.url, mime: 'video/mp4', refresh: mkRefresh(picked.video.format_id) });
      const aTok = putMediaToken({ url: picked.audio.url, mime: 'audio/mp4', refresh: mkRefresh(picked.audio.format_id) });
      console.log('[v2] stream-info v=' + id + ' q=' + (picked.video.height) + 'p resolve=' + (Date.now() - t0) + 'ms');
      res.json({
        ok: true, provider: 'youtube', id,
        title: info.title || '', duration: info.duration || null, live: false,
        tracks: [
          { kind: 'video', codec: picked.video.vcodec, width: picked.video.width, height: picked.video.height,
            bitrate: Math.round((picked.video.tbr || 0) * 1000), url: '/api/v2/media/' + vTok },
          { kind: 'audio', codec: picked.audio.acodec, bitrate: Math.round((picked.audio.abr || picked.audio.tbr || 0) * 1000),
            sampleRate: picked.audio.asr || 44100, channels: 2, url: '/api/v2/media/' + aTok },
        ],
        heights: picked.heights,
      });
    } catch (e) {
      console.error('[v2] stream-info v=' + id + ' failed: ' + (e.type || 'error') +
        (e.stderr ? ' — ' + String(e.stderr).slice(0, 160) : ''));
      res.status(502).json({ ok: false, error: e.type || 'resolve-failed', detail: e.stderr || '' });
    }
  });

  // ---- Jellyfin provider -------------------------------------------
  const JELLYFIN_URL = (process.env.JELLYFIN_URL || '').replace(/\/+$/, '');
  const JELLYFIN_API_KEY = process.env.JELLYFIN_API_KEY || '';
  const JELLYFIN_USER = process.env.JELLYFIN_USER || '';
  const JELLYFIN_PASSWORD = process.env.JELLYFIN_PASSWORD || '';
  const jfAuth = { token: JELLYFIN_API_KEY || null, userId: null };

  function jellyfinConfigured() {
    return !!(JELLYFIN_URL && (JELLYFIN_API_KEY || JELLYFIN_USER));
  }

  const JF_CLIENT_HEADERS = {
    'X-Emby-Authorization': 'MediaBrowser Client="TeslaDrive", Device="Tesla", DeviceId="tesla-drive-server", Version="2.0"',
    'Content-Type': 'application/json',
  };

  async function jfLogin() {
    if (jfAuth.token && jfAuth.userId) return jfAuth;
    if (JELLYFIN_API_KEY) {
      jfAuth.token = JELLYFIN_API_KEY;
      const users = await fetchJson(JELLYFIN_URL + '/Users', { headers: { 'X-Emby-Token': jfAuth.token } });
      const u = (users || []).find((x) => !x.Policy || !x.Policy.IsHidden) || (users || [])[0];
      if (!u) throw new Error('Jellyfin: no user found for API key');
      jfAuth.userId = u.Id;
      return jfAuth;
    }
    const r = await fetchJson(JELLYFIN_URL + '/Users/AuthenticateByName', {
      method: 'POST', headers: JF_CLIENT_HEADERS,
      body: JSON.stringify({ Username: JELLYFIN_USER, Pw: JELLYFIN_PASSWORD }),
    });
    jfAuth.token = r.AccessToken;
    jfAuth.userId = r.User && r.User.Id;
    return jfAuth;
  }

  async function jfGet(pathname) {
    const { token } = await jfLogin();
    return fetchJson(JELLYFIN_URL + pathname, { headers: { 'X-Emby-Token': token } });
  }

  app.get('/api/v2/jellyfin/libraries', async (req, res) => {
    if (!jellyfinConfigured()) return res.status(503).json({ ok: false, error: 'jellyfin-not-configured' });
    try {
      const { userId } = await jfLogin();
      const views = await jfGet('/Users/' + userId + '/Views');
      res.json({
        ok: true,
        libraries: (views.Items || []).map((v) => ({ id: v.Id, name: v.Name, type: v.CollectionType || 'mixed' })),
      });
    } catch (e) {
      console.error('[v2] jellyfin libraries failed: ' + e.message);
      res.status(502).json({ ok: false, error: 'jellyfin-unreachable', detail: e.message.slice(0, 160) });
    }
  });

  app.get('/api/v2/jellyfin/items', async (req, res) => {
    if (!jellyfinConfigured()) return res.status(503).json({ ok: false, error: 'jellyfin-not-configured' });
    const library = String(req.query.library || '');
    if (!library) return res.status(400).json({ ok: false, error: 'library required' });
    try {
      const { userId } = await jfLogin();
      const q = new URLSearchParams({
        ParentId: library, Recursive: 'true',
        IncludeItemTypes: 'Movie,Episode,Video',
        Fields: 'RunTimeTicks,ProductionYear,SeriesName,IndexNumber,ParentIndexNumber',
        SortBy: 'DateCreated', SortOrder: 'Descending', Limit: '100',
      });
      if (req.query.q) q.set('SearchTerm', String(req.query.q));
      const r = await jfGet('/Users/' + userId + '/Items?' + q.toString());
      res.json({
        ok: true,
        items: (r.Items || []).map((it) => ({
          id: it.Id, title: it.Name, type: it.Type,
          series: it.SeriesName || null,
          season: it.ParentIndexNumber != null ? it.ParentIndexNumber : null,
          episode: it.IndexNumber != null ? it.IndexNumber : null,
          year: it.ProductionYear || null,
          duration: it.RunTimeTicks ? Math.round(it.RunTimeTicks / 1e7) : null,
        })),
      });
    } catch (e) {
      console.error('[v2] jellyfin items failed: ' + e.message);
      res.status(502).json({ ok: false, error: 'jellyfin-unreachable', detail: e.message.slice(0, 160) });
    }
  });

  app.get('/api/v2/jellyfin/stream-info', async (req, res) => {
    if (!jellyfinConfigured()) return res.status(503).json({ ok: false, error: 'jellyfin-not-configured' });
    const id = String(req.query.id || '');
    if (!id) return res.status(400).json({ ok: false, error: 'id required' });
    try {
      const { token, userId } = await jfLogin();
      const body = {
        UserId: userId, StartTimeTicks: 0, IsPlayback: true, AutoOpenLiveStream: true,
        DeviceProfile: {
          Name: 'TeslaDrive WebCodecs', MaxStreamingBitrate: 40000000,
          DirectPlayProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video' }],
          TranscodingProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video', Protocol: 'http', Context: 'Streaming', MaxAudioChannels: '2' }],
          CodecProfiles: [], ContainerProfiles: [], SubtitleProfiles: [],
        },
      };
      const info = await fetchJson(JELLYFIN_URL + '/Items/' + id + '/PlaybackInfo', {
        method: 'POST',
        headers: { 'X-Emby-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const ms = (info.MediaSources || [])[0];
      if (!ms) return res.status(422).json({ ok: false, error: 'no-playable-source' });
      const rel = ms.DirectStreamUrl || ms.TranscodingUrl;
      if (!rel) return res.status(422).json({ ok: false, error: 'no-stream-url' });
      const abs = rel.startsWith('http') ? rel : JELLYFIN_URL + rel;
      const sep = abs.includes('?') ? '&' : '?';
      const withKey = JELLYFIN_API_KEY && !/api_key=/.test(abs) ? abs + sep + 'api_key=' + encodeURIComponent(token) : abs;
      const tok = putMediaToken({
        url: withKey, mime: 'video/mp4',
        refresh: null, // PlaybackInfo URLs are session-scoped; a 403 surfaces to the client, which re-asks for stream-info.
      });
      const vStream = (ms.MediaStreams || []).find((s) => s.Type === 'Video') || {};
      const aStream = (ms.MediaStreams || []).find((s) => s.Type === 'Audio') || {};
      console.log('[v2] jellyfin stream-info id=' + id + ' direct=' + !!ms.DirectStreamUrl + ' transcode=' + !!ms.TranscodingUrl);
      res.json({
        ok: true, provider: 'jellyfin', id,
        title: ms.Name || '', duration: ms.RunTimeTicks ? Math.round(ms.RunTimeTicks / 1e7) : null, live: false,
        // Jellyfin serves one combined (muxed) stream: a single track
        // entry carries both codecs; the client demuxes both from it.
        tracks: [{
          kind: 'av', codec: vStream.Codec === 'h264' ? 'avc1.640028' : (vStream.Codec || ''),
          audioCodec: aStream.Codec || 'aac', width: vStream.Width || null, height: vStream.Height || null,
          url: '/api/v2/media/' + tok,
        }],
        heights: vStream.Height ? [vStream.Height] : [],
      });
    } catch (e) {
      console.error('[v2] jellyfin stream-info failed: ' + e.message);
      res.status(502).json({ ok: false, error: 'jellyfin-unreachable', detail: e.message.slice(0, 160) });
    }
  });
}

module.exports = { registerV2 };
