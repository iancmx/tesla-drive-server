/*
 * TeslaDrive — server
 *
 * Architecture adapted from tesla-video-drive by madpowah (MIT License)
 * https://github.com/madpowah/tesla-video-drive
 *
 * Modern pass-through design (docs/ARCHITECTURE-V2.md): H.264/AAC is
 * never transcoded on the main paths. The server resolves streams
 * with yt-dlp, brokers the YouTube device-flow sign-in and Jellyfin
 * sessions, and relays media bytes with Range support through
 * /api/v2/media/:token — including an HLS fMP4 feeder, a live ffmpeg
 * remux pipe (stream-copy), subtitle extraction, and a Jellyfin
 * remux pipe that re-encodes non-H.264 (e.g. HEVC) video to H.264.
 * The car browser demuxes and decodes H.264/AAC itself with
 * WebCodecs and renders to <canvas> (a <video> element would be
 * paused by the car in Drive).
 *
 * Security notes:
 *  - All yt-dlp invocations use execFile with argument ARRAYS. No user
 *    input is ever interpolated into a shell string.
 *  - Video IDs are validated against /^[A-Za-z0-9_-]{11}$/.
 *  - Binds to 127.0.0.1 by default (HOST env can change it).
 */
const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { registerV2 } = require('./v2');
const { URL } = require('url');
const { createLimiter, clientIp } = require('./limit');

// ---- tiny .env loader (no extra dependency) -------------------------------
(function loadEnv() {
  try {
    const envPath = path.join(__dirname, '..', '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  } catch (e) { /* .env is optional */ }
})();

const PORT = parseInt(process.env.PORT, 10) || 8742;
const HOST = process.env.HOST || '127.0.0.1';
// Optional shared-secret access gate (see the gate section below). Set
// TESLA_ACCESS_TOKEN to a long random string to require it on every
// page, API call and stream; unset = no gate (trusted LAN use).
const ACCESS_TOKEN = process.env.TESLA_ACCESS_TOKEN || '';
const ACCESS_COOKIE = 'tesla_access';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const YT_DLP = process.env.YT_DLP || 'yt-dlp';
const YT_DLP_COOKIES = process.env.YT_DLP_COOKIES || '';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const WATCH_URL = (id) => 'https://www.youtube.com/watch?v=' + id;

// Cookies are used ONLY for the personalized surfaces — the
// /api/feed chips (yt-dlp --cookies below) and the youtubei home
// feed/search in v2.js, which builds a Cookie header from the same
// cookies.txt. Never for playback resolves, info, trending or
// channel listings. Deliberate split (Ian, 2026-11-13): his exported
// cookies.txt broke every stream resolve (videos looped Buffering ->
// Reconnecting with zero data and no ffmpeg error) while feed reads
// were unaffected. Keeping cookies out of the loading path means a
// stale or malformed file can only ever cost the personalized
// chips/home feed, never playback.
function feedCookieArgs() {
  // Only pass --cookies when the file actually exists: yt-dlp hard-fails on
  // a missing cookies file, and Docker/compose set YT_DLP_COOKIES by default
  // (the file itself is optional).
  if (!YT_DLP_COOKIES) return [];
  try {
    if (!fs.existsSync(YT_DLP_COOKIES)) return [];
  } catch (e) { return []; }
  return ['--cookies', YT_DLP_COOKIES];
}

function classifyError(stderr) {
  const s = String(stderr || '');
  if (/Sign in to confirm|LOGIN_REQUIRED|not a bot/i.test(s)) return 'bot-blocked';
  if (/Private video|Video unavailable|removed/i.test(s)) return 'unavailable';
  if (/age|Sign in to verify your age/i.test(s)) return 'age-restricted';
  return 'resolve-failed';
}

// Run yt-dlp with an argument array; resolve to trimmed stdout.
// Concurrency-capped: every resolve/search/feed/trending call spawns
// a process that can run for tens of seconds, so at most 4 run at
// once and the rest wait up to 10s, then fail fast with `busy`
// instead of piling up processes on Tower (security audit 2026-12-14).
const ytdlpLimit = createLimiter(4, 10000);
function ytDlp(args, timeoutMs = 30000, maxBuffer = 16 * 1024 * 1024) {
  return ytdlpLimit.run(() => new Promise((resolve, reject) => {
    execFile(YT_DLP, args, { timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error('yt-dlp failed');
        e.type = classifyError(stderr);
        e.stderr = String(stderr || err.message || '').slice(0, 500);
        reject(e);
      } else {
        resolve(String(stdout || ''));
      }
    });
  }));
}

function mapFlatEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const id = e.id || (e.url && String(e.url).match(/[?&]v=([A-Za-z0-9_-]{11})/)?.[1]);
  if (!id || !VIDEO_ID_RE.test(id)) return null;
  return {
    id,
    title: String(e.title || 'Untitled'),
    channel: String(e.channel || e.uploader || e.channel_name || ''),
    channelId: String(e.channel_id || e.uploader_id || ''),
    duration: (typeof e.duration === 'number' && isFinite(e.duration)) ? Math.round(e.duration) : null,
    viewCount: (typeof e.view_count === 'number') ? e.view_count
      : (typeof e.views === 'number' ? e.views : null),
  };
}

function mapPipedItem(it) {
  const m = String(it.url || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (!m) return null;
  const cm = String(it.uploaderUrl || '').match(/\/channel\/([A-Za-z0-9_-]+)/);
  return {
    id: m[1], title: String(it.title || 'Untitled'),
    channel: String(it.uploaderName || ''),
    channelId: cm ? cm[1] : '',
    duration: (typeof it.duration === 'number' && it.duration >= 0) ? it.duration : null,
    viewCount: (typeof it.views === 'number') ? it.views : null,
  };
}

function mapInvidiousItem(it) {
  const r = {
    id: it.videoId, title: String(it.title || 'Untitled'),
    channel: String(it.author || ''),
    channelId: String(it.authorId || ''),
    duration: (typeof it.lengthSeconds === 'number') ? it.lengthSeconds : null,
    viewCount: (typeof it.viewCount === 'number') ? it.viewCount : null,
  };
  return VIDEO_ID_RE.test(r.id) ? r : null;
}

// ==========================================================================
// HTTP app
// ==========================================================================
const app = express();
app.disable('x-powered-by');

// ---- Access gate -----------------------------------------------------------
// When TESLA_ACCESS_TOKEN is set, everything behind this server needs
// the token. Three ways in, checked in this order per request: the
// ?token= query param (kept for old cached pages and direct links),
// the x-access-token header (what the client sends since the 2026-12-14
// security fix — query strings land in proxy access logs, headers do
// not), or the tesla_access cookie. The cookie is
// planted by opening any page once with ?key=<token> — the response
// sets the cookie and redirects to the clean URL, so the key never
// lingers in the address bar. Unauthenticated page loads get a small
// locked page with a key form; API calls get a 401 JSON.
function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function requestToken(req) {
  try {
    const u = new URL(req.url, 'http://localhost');
    const q = u.searchParams.get('token') || u.searchParams.get('key');
    if (q) return q;
  } catch (e) {}
  if (req.headers['x-access-token']) return req.headers['x-access-token'];
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === ACCESS_COOKIE) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch (e) { return ''; }
    }
  }
  return '';
}
function isAuthed(req) {
  if (!ACCESS_TOKEN) return true;
  return tokenEquals(requestToken(req), ACCESS_TOKEN);
}
const LOCKED_PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Locked — TeslaDrive</title><style>' +
  'body{background:#0b0b0f;color:#eee;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}' +
  '.box{text-align:center;padding:24px;max-width:420px}h1{font-size:22px}p{color:#999;font-size:15px}' +
  'input{font-size:18px;padding:14px;border-radius:10px;border:1px solid #333;background:#17171d;color:#eee;width:100%;box-sizing:border-box;margin:14px 0}' +
  'button{font-size:18px;padding:14px 28px;border-radius:10px;border:0;background:#e50914;color:#fff;width:100%;cursor:pointer}' +
  '</style></head><body><div class="box"><h1>🔒 TeslaDrive</h1>' +
  '<p>This server is access-gated. Enter the access key once — this browser will remember it.</p>' +
  '<form method="GET" action="/"><input name="key" type="password" placeholder="Access key" autocomplete="off" autofocus>' +
  '<button type="submit">Unlock</button></form></div></body></html>';

// Liveness probe for the Docker healthcheck — deliberately outside the
// gate so an enabled gate doesn't read as a dead container.
const BOOT_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
app.get('/healthz', (req, res) => { res.json({ ok: true, boot: BOOT_ID }); });

if (ACCESS_TOKEN) {
  // Brute-force lockout for the gate (security audit 2026-12-14):
  // 10 failed attempts from one IP inside 10 minutes locks that IP
  // out for 15 minutes. In-memory only — a container restart
  // clears it. A correct key resets the counter immediately.
  const GATE_FAIL_WINDOW_MS = 10 * 60 * 1000;
  const GATE_FAIL_MAX = 10;
  const GATE_LOCK_MS = 15 * 60 * 1000;
  const gateFails = new Map(); // ip -> { count, firstAt, lockedUntil }
  const gateBlocked = (ip) => {
    const e = gateFails.get(ip);
    if (!e) return false;
    if (e.lockedUntil && Date.now() < e.lockedUntil) return true;
    if (Date.now() - e.firstAt > GATE_FAIL_WINDOW_MS) { gateFails.delete(ip); return false; }
    return false;
  };
  const gateFail = (ip) => {
    const now = Date.now();
    let e = gateFails.get(ip);
    if (!e || now - e.firstAt > GATE_FAIL_WINDOW_MS) e = { count: 0, firstAt: now, lockedUntil: 0 };
    e.count++;
    if (e.count >= GATE_FAIL_MAX) e.lockedUntil = now + GATE_LOCK_MS;
    gateFails.set(ip, e);
    return e.lockedUntil > now;
  };
  const gateOk = (ip) => { gateFails.delete(ip); };
  app.use((req, res, next) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch (e) { return next(); }
    const ip = clientIp(req);
    if (gateBlocked(ip)) {
      return res.status(429).json({ ok: false, error: 'too-many-attempts',
        detail: 'Too many failed access attempts — try again in 15 minutes.' });
    }
    const keyParam = u.searchParams.get('key');
    if (keyParam && tokenEquals(keyParam, ACCESS_TOKEN)) {
      gateOk(ip);
      const secure = !!(req.socket && req.socket.encrypted) || req.headers['x-forwarded-proto'] === 'https';
      res.setHeader('Set-Cookie', ACCESS_COOKIE + '=' + encodeURIComponent(ACCESS_TOKEN) +
        '; Path=/; Max-Age=' + (60 * 60 * 24 * 400) + '; SameSite=Lax; HttpOnly' + (secure ? '; Secure' : ''));
      u.searchParams.delete('key');
      const qs = u.searchParams.toString();
      return res.redirect(302, u.pathname + (qs ? '?' + qs : ''));
    }
    if (isAuthed(req)) { gateOk(ip); return next(); }
    if (gateFail(ip)) {
      return res.status(429).json({ ok: false, error: 'too-many-attempts',
        detail: 'Too many failed access attempts — try again in 15 minutes.' });
    }
    if (req.method === 'GET' && (req.headers.accept || '').includes('text/html')) {
      return res.status(401).send(LOCKED_PAGE);
    }
    return res.status(401).json({ ok: false, error: 'unauthorized', detail: 'Access token required.' });
  });
}

// Client assets must never be served stale: a cached player script
// once survived three deploys (the HTML updated, the JS did not),
// which made a fixed player look broken. no-cache forces revalidation
// on every load; the ETag keeps that a cheap 304 when nothing changed.
const staticOpts = {
  setHeaders(res, filePath) {
    if (/\.(js|html)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  },
};
// The app lives at the root URL (it outgrew the YouTube-only name).
// Its original /youtube-client/ path — still in car bookmarks —
// keeps working via the public/ mount below, as does /probe/.
app.use(express.static(path.join(PUBLIC_DIR, 'youtube-client'), staticOpts));
app.use(express.static(PUBLIC_DIR, staticOpts));

// ---- Probe report receiver (as in the original repo) ----------------------
app.post('/api/probe-report', express.json({ limit: '1mb' }), (req, res) => {
  const reportsDir = path.join(__dirname, '..', 'probe-reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const filename = path.join(reportsDir,
    'probe-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  fs.writeFile(filename, JSON.stringify(req.body || {}, null, 2), (err) => {
    if (err) return res.status(500).json({ ok: false, error: 'could-not-save' });
    // Modern-player diagnostics: errors and stall snapshots from the
    // WebCodecs client, logged so they can be read alongside the [v2]
    // server lines after a failed play.
    if (req.body && (req.body.kind === 'wc-error' || req.body.kind === 'wc-progress') && req.body.data) {
      console.log('[client] ' + req.body.kind + ' ' + JSON.stringify(req.body.data).slice(0, 320));
    }
    // Retention: keep only the newest 50 reports (ISO names sort by age),
    // so this endpoint (registered after the access gate) can't fill
    // the disk.
    try {
      const files = fs.readdirSync(reportsDir).filter((f) => f.startsWith('probe-')).sort();
      while (files.length > 50) {
        try { fs.unlinkSync(path.join(reportsDir, files.shift())); } catch (e) {}
      }
    } catch (e) {}
    res.json({ ok: true });
  });
});

// ---- Info ------------------------------------------------------------------
app.get('/api/info', async (req, res) => {
  const id = String(req.query.v || '');
  if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'invalid-video-id' });
  try {
    const out = await ytDlp(['-J', '--no-playlist', '--skip-download', '--no-warnings',
      WATCH_URL(id)], 30000);
    const info = JSON.parse(out);
    res.json({
      ok: true,
      id,
      title: info.title || '',
      channel: info.channel || info.uploader || '',
      channelId: info.channel_id || '',
      duration: (typeof info.duration === 'number') ? Math.round(info.duration) : null,
      viewCount: (typeof info.view_count === 'number') ? info.view_count : null,
      likeCount: (typeof info.like_count === 'number') ? info.like_count : null,
      commentCount: (typeof info.comment_count === 'number') ? info.comment_count : null,
      timestamp: (typeof info.timestamp === 'number') ? info.timestamp : null,
      description: String(info.description || '').slice(0, 6000),
      chapters: (info.chapters || []).map((c) => ({
        start: Math.round(c.start_time || 0),
        end: (typeof c.end_time === 'number') ? Math.round(c.end_time) : null,
        title: c.title || '',
      })).filter((c) => c.title),
      isLive: !!info.is_live,
    });
  } catch (e) {
    console.error('[resolve] info v=' + id + ' failed: ' + (e.type || 'resolve-failed') +
      (e.stderr ? ' — ' + String(e.stderr).slice(0, 200) : ''));
    res.status(502).json({ ok: false, error: e.type || 'resolve-failed',
      detail: e.type === 'busy' ? 'Server is busy — try again in a moment.' : '' });
  }
});

// ---- Comments --------------------------------------------------------------
// Read-only top comments via yt-dlp's comment extraction (YouTube's
// internal API under the hood; anonymous, no cookies — the cookie
// split stays intact). Extraction is slow (10-20s), so results are
// cached and the client loads them lazily after the video starts.
const commentsCache = new Map(); // id|sort -> { at, comments }
app.get('/api/comments', async (req, res) => {
  const id = String(req.query.v || '');
  if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'invalid-video-id' });
  const sort = req.query.sort === 'new' ? 'new' : 'top';
  const key = id + '|' + sort;
  const hit = commentsCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return res.json({ ok: true, id, sort, comments: hit.comments, cached: true });
  try {
    const out = await ytDlp(['-J', '--no-playlist', '--skip-download', '--no-warnings',
      '--write-comments',
      '--extractor-args', 'youtube:comment_sort=' + sort + ';max_comments=40,40,0,0',
      WATCH_URL(id)], 60000, 32 * 1024 * 1024);
    const info = JSON.parse(out);
    const comments = (info.comments || []).map((c) => ({
      id: c.id || '',
      author: c.author || '',
      avatar: c.author_thumbnail || '',
      text: String(c.text || '').slice(0, 1200),
      likeCount: (typeof c.like_count === 'number') ? c.like_count : null,
      timeText: c.time_text || '',
      pinned: !!c.is_pinned,
      hearted: !!c.is_hearted,
    })).filter((c) => c.text);
    commentsCache.set(key, { at: Date.now(), comments });
    if (commentsCache.size > 50) commentsCache.delete(commentsCache.keys().next().value);
    res.json({ ok: true, id, sort, comments });
  } catch (e) {
    // Disabled comments are a fact about the video, not a fetch
    // failure: report them distinctly so the client doesn't offer
    // a Retry that can never succeed.
    if (/comments are turned off|comments.*disabled|disabled.*comments/i.test(String(e.stderr || ''))) {
      return res.json({ ok: true, id, sort, comments: [], disabled: true });
    }
    console.error('[comments] v=' + id + ' failed: ' + (e.type || 'error') + (e.stderr ? ' — ' + String(e.stderr).slice(0, 160) : ''));
    res.status(502).json({ ok: false, error: e.type || 'comments-failed',
      detail: e.type === 'busy' ? 'Server is busy — try again in a moment.' : '' });
  }
});

// ---- Personalized feeds (the owner's YouTube session) -----------------------
// With a cookies.txt in place (YT_DLP_COOKIES), yt-dlp can read the
// surfaces YouTube only shows a signed-in user. This is the closest
// thing to "logging in" that exists for this app: Google's Data API
// does not expose the personalized home feed at all, and embedding
// the real site would use a <video> element (paused in Drive).
const PERSONAL_FEEDS = {
  foryou: 'https://www.youtube.com/feed/recommended',
  subscriptions: 'https://www.youtube.com/feed/subscriptions',
  watchlater: 'https://www.youtube.com/playlist?list=WL',
  liked: 'https://www.youtube.com/playlist?list=LL',
  history: 'https://www.youtube.com/feed/history',
};
function hasCookies() { return feedCookieArgs().length > 0; }

app.get('/api/session', (req, res) => {
  // Presence only — the client shows the personalized chips when a
  // cookies file exists. The file's contents never leave the server.
  res.json({ ok: true, cookies: hasCookies() });
});

// Shared by /api/feed and the /api/v2/home fallback (v2.js calls
// it via the fetchFeed passed to registerV2) so the yt-dlp feed
// call lives in exactly one place. Throws an Error carrying
// .status/.error/.detail; returns the mapped results otherwise.
async function fetchPersonalFeed(kind) {
  const url = PERSONAL_FEEDS[kind];
  if (!url) {
    const e = new Error('Unknown feed'); e.status = 400; e.error = 'unknown-feed'; throw e;
  }
  if (!hasCookies()) {
    const e = new Error('no-cookies'); e.status = 400; e.error = 'no-cookies';
    e.detail = 'add cookies.txt (your logged-in YouTube session) to the config folder to use personalized feeds';
    throw e;
  }
  try {
    const out = await ytDlp(['--flat-playlist', '--playlist-end', '30', '--no-warnings', '-J',
      ...feedCookieArgs(), url], 45000);
    const data = JSON.parse(out);
    const results = (data.entries || []).map(mapFlatEntry).filter(Boolean);
    if (!results.length) {
      const e = new Error('empty feed'); e.status = 502;
      if (kind === 'foryou') {
        // The recommended tab is personalization-only: signed out it
        // parses but yields nothing (verified). Empty on a request
        // WITH cookies means the session didn't take — or YouTube
        // stopped serving this surface this way; say so plainly
        // rather than blaming the cookies outright.
        e.error = 'feed-empty';
        e.detail = 'YouTube returned no recommendations — if this persists with freshly exported cookies, the For You surface may not be readable this way';
      } else {
        // A live session with subscriptions never returns an empty
        // feed; empty here means YouTube treated us as signed out.
        e.error = 'session-expired';
        e.detail = 'YouTube returned nothing for this feed — the saved cookies are likely stale; re-export cookies.txt';
      }
      throw e;
    }
    return results;
  } catch (e) {
    if (e.error) throw e;
    const authish = e.type === 'bot-blocked' || /sign in|login|cookies/i.test(String(e.stderr || ''));
    const err = new Error(e.message); err.status = 502;
    if (authish) {
      err.error = 'session-expired';
      err.detail = 'YouTube rejected the saved session — re-export cookies.txt from your logged-in browser';
    } else {
      err.error = e.type || 'feed-failed';
      err.detail = e.type === 'busy' ? 'Server is busy — try again in a moment.' : '';
    }
    throw err;
  }
}

app.get('/api/feed', async (req, res) => {
  const kind = String(req.query.kind || '');
  try {
    const results = await fetchPersonalFeed(kind);
    res.json({ ok: true, source: 'yt-dlp', kind, results });
  } catch (e) {
    res.status(e.status || 502).json({ ok: false, error: e.error || 'feed-failed', detail: e.detail || '' });
  }
});

// ---- Trending ---------------------------------------------------------------
const PIPED_TRENDING = [
  'https://pipedapi.kavin.rocks/trending',
  'https://api.piped.video/trending',
  'https://pipedapi.adminforge.de/trending',
  'https://api.piped.private.coffee/trending',
];
const INVIDIOUS_TRENDING = [
  'https://inv.nadeko.net/api/v1/trending',
  'https://yewtu.be/api/v1/trending',
  'https://invidious.materialio.us/api/v1/trending',
];

async function fetchJson(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'tesladrive/1.0' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

app.get('/api/trending', async (req, res) => {
  const region = /^[A-Za-z]{2}$/.test(String(req.query.region || ''))
    ? String(req.query.region).toUpperCase() : 'US';
  const attempts = [];

  // Path 1: yt-dlp on the YouTube trending feed.
  try {
    const out = await ytDlp(['--flat-playlist', '--no-warnings', '-J',
      'https://www.youtube.com/feed/trending'], 45000);
    const data = JSON.parse(out);
    const results = (data.entries || []).map(mapFlatEntry).filter(Boolean);
    if (results.length >= 5) {
      return res.json({ ok: true, source: 'yt-dlp', region, results });
    }
    attempts.push('yt-dlp: only ' + results.length + ' entries');
  } catch (e) {
    attempts.push('yt-dlp: ' + (e.type || 'failed'));
  }

  // Path 2: public Piped instances.
  for (const base of PIPED_TRENDING) {
    try {
      const items = await fetchJson(base + '?region=' + region);
      const results = (Array.isArray(items) ? items : []).map(mapPipedItem).filter(Boolean);
      if (results.length) return res.json({ ok: true, source: 'piped', region, results });
      attempts.push(base + ': empty');
    } catch (e) { attempts.push(base + ': ' + e.message); }
  }

  // Path 3: public Invidious instances.
  for (const base of INVIDIOUS_TRENDING) {
    try {
      const items = await fetchJson(base + '?region=' + region);
      const results = (Array.isArray(items) ? items : []).map(mapInvidiousItem).filter(Boolean);
      if (results.length) return res.json({ ok: true, source: 'invidious', region, results });
      attempts.push(base + ': empty');
    } catch (e) { attempts.push(base + ': ' + e.message); }
  }

  res.status(502).json({ ok: false, error: 'trending-unavailable', attempts });
});

// ---- Channel (latest videos from one channel) -------------------------------
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
app.get('/api/channel', async (req, res) => {
  const id = String(req.query.id || '');
  if (!CHANNEL_ID_RE.test(id)) return res.status(400).json({ ok: false, error: 'invalid-channel-id' });
  const attempts = [];

  // Path 1: yt-dlp on the channel's Videos tab (flat playlist, latest first).
  try {
    const out = await ytDlp(['--flat-playlist', '--playlist-end', '30', '--no-warnings', '-J',
      'https://www.youtube.com/channel/' + id + '/videos'], 45000);
    const data = JSON.parse(out);
    const results = (data.entries || []).map(mapFlatEntry).filter(Boolean);
    if (results.length) {
      return res.json({ ok: true, source: 'yt-dlp',
        channel: {
          id,
          name: String(data.channel || data.uploader || data.title || results[0].channel || ''),
          subscriberCount: (typeof data.channel_follower_count === 'number') ? data.channel_follower_count
            : (typeof data.subscriber_count === 'number') ? data.subscriber_count : null,
          description: String(data.description || '').slice(0, 600),
        }, results });
    }
    attempts.push('yt-dlp: empty');
  } catch (e) { attempts.push('yt-dlp: ' + (e.type || 'failed')); }

  // Path 2: public Piped instances' channel endpoint.
  for (const base of PIPED_TRENDING) {
    const api = base.replace(/\/trending$/, '');
    try {
      const d = await fetchJson(api + '/channel/' + id);
      const results = (Array.isArray(d.relatedStreams) ? d.relatedStreams : [])
        .map(mapPipedItem).filter(Boolean);
      if (results.length) {
        return res.json({ ok: true, source: 'piped',
          channel: {
            id,
            name: String(d.name || results[0].channel || ''),
            subscriberCount: (typeof d.subscriberCount === 'number' && d.subscriberCount >= 0)
              ? d.subscriberCount : null,
            description: String(d.description || '').slice(0, 600),
          }, results });
      }
      attempts.push(api + ': empty');
    } catch (e) { attempts.push(api + ': ' + e.message); }
  }

  // Path 3: public Invidious instances' channel-videos endpoint.
  for (const base of INVIDIOUS_TRENDING) {
    const api = base.replace(/\/trending$/, '');
    try {
      const items = await fetchJson(api + '/channels/' + id + '/videos');
      const results = (Array.isArray(items) ? items : []).map(mapInvidiousItem).filter(Boolean);
      if (results.length) {
        return res.json({ ok: true, source: 'invidious',
          channel: { id, name: results[0].channel || '' }, results });
      }
      attempts.push(api + ': empty');
    } catch (e) { attempts.push(api + ': ' + e.message); }
  }

  res.status(502).json({ ok: false, error: 'channel-unavailable', attempts });
});

// ---- v2 pass-through API (WebCodecs path; docs/ARCHITECTURE-V2.md) --
// Registered after the access gate, so every v2 endpoint inherits it.
// The ffmpeg limiter is shared with v2: at most 2 ffmpeg jobs
// (remux pipe + subtitle extraction) run at once, the rest wait up
// to 10s, then fail fast with `busy` (security audit 2026-12-14).
const ffmpegLimit = createLimiter(2, 10000);
registerV2(app, { ytDlp, ffmpegLimit, fetchFeed: fetchPersonalFeed, mapFlatEntry });

// ==========================================================================
// HTTP(S) server
// ==========================================================================
// Optional built-in HTTPS: set BOTH TLS_CERT and TLS_KEY to PEM file
// paths and the same port serves HTTPS instead of HTTP.
// (The more common setup is a reverse proxy / tunnel terminating TLS in
// front of the plain-HTTP server — see README "HTTPS". A self-signed
// cert works for LAN use, but the Tesla browser may refuse it.)
const TLS_CERT = process.env.TLS_CERT || '';
const TLS_KEY = process.env.TLS_KEY || '';
let server, SCHEME = 'http';
if (TLS_CERT && TLS_KEY) {
  server = https.createServer({
    cert: fs.readFileSync(TLS_CERT),
    key: fs.readFileSync(TLS_KEY),
  }, app);
  SCHEME = 'https';
} else {
  if (TLS_CERT || TLS_KEY) {
    console.warn('TLS_CERT/TLS_KEY: only one is set — serving plain HTTP. Set BOTH to enable built-in HTTPS.');
  }
  server = http.createServer(app);
}
server.listen(PORT, HOST, () => {
  console.log('TeslaDrive running on ' + SCHEME + '://' + HOST + ':' + PORT);
  console.log('  Client : ' + SCHEME + '://' + HOST + ':' + PORT + '/');
  console.log('  Probe  : ' + SCHEME + '://' + HOST + ':' + PORT + '/probe/');
  console.log('  Gate   : ' + (ACCESS_TOKEN ? 'ENABLED (TESLA_ACCESS_TOKEN set)' : 'off (set TESLA_ACCESS_TOKEN to enable)'));
  console.log('  yt-dlp : ' + YT_DLP + (YT_DLP_COOKIES ? ' (cookies file configured)' : ''));
});
