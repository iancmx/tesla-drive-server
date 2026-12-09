# Tesla YouTube Drive

YouTube in the Tesla browser **while the car is in Drive** — search, trending,
and playback with a custom player — using the architecture of
[tesla-video-drive](https://github.com/madpowah/tesla-video-drive) by madpowah
(MIT License), retargeted from Twitch live streams to YouTube videos.

> **Safety warning:** Watching or operating video while **driving** is
> dangerous and illegal in most jurisdictions. This is for **passengers
> only** while the car is moving. The driver must never watch or interact
> with it. You are responsible for complying with your local laws.

## Why a normal YouTube page does not work in Drive

Tesla's browser is QtWebEngine (embedded Chromium), and Tesla hooks the
`<video>` element **at the OS/browser level**: in Drive, every `<video>`
element is immediately paused (the last frame freezes; `drawImage(video)`
to a canvas yields black). No page JavaScript can override that — it is
not a website policy, it is the car's browser build.

TeslaPlay and similar services get around the parked-only Theater apps by
keeping playback inside the ordinary browser, but a plain embedded
YouTube player still uses a `<video>` element underneath, so it is still
subject to that pause. This project uses a different render path entirely.

## Architecture (the bypass)

```
 YouTube ──► yt-dlp (resolve stream URL, server-side)
                 │
                 ├─ video ─► ffmpeg ─► MPEG1-TS ─► WebSocket ─► JSMpeg
                 │           (mpeg1video, 30 fps,    (binary)     (JS/WebGL
                 │            scaled 360/480/720/1080p)                 decoder)
                 │                                                    │
                 │                                                 <canvas>
                 └─ audio ─► ffmpeg ─► MP3 ─► HTTP ─► <audio> element
                              (libmp3lame, 48k,
                               22050 Hz, mono)
```

- **No `<video>` element is ever used for playback.** Video frames arrive
  as an MPEG-1 transport stream over a WebSocket and are decoded in
  JavaScript/WebGL by [JSMpeg](https://github.com/cycjimmy/jsmpeg-player)
  (bundled, MIT License) and painted onto a `<canvas>`. Canvas and
  WebSocket are not restricted in Drive, so nothing gets paused.
- **Audio is a separate, parallel pipe** because JSMpeg's own audio path
  is not used for this stream (video is sent with `-an`): a second ffmpeg
  transcodes the best-audio track to low-bitrate MP3 and serves it over
  plain HTTP to a native `<audio>` element, which Tesla does *not* block.
  The client starts audio first and only launches the video stream once
  audio is playing (with a 10-second forced-start timeout), then nudges
  audio forward to compensate for the audio endpoint's ~5 s buffer delay;
  a **Sync +2s** button corrects residual drift.
- **Search and trending are server-side** (`yt-dlp ytsearch20:` and the
  trending feed, with public Piped/Invidious trending as fallback), so the
  Tesla browser never has to talk to a third-party resolver directly, and
  thumbnails come straight from YouTube's image CDN
  (`i.ytimg.com/vi/<id>/hqdefault.jpg`) in the client.
- The server kills its ffmpeg child as soon as a WebSocket closes or an
  audio request disconnects — no orphan transcodes.

## One repo, one container: frontend + backend together

**Yes — the home server runs both.** There is a single Node/Express
process, and a single Docker container built from this repo, serving
everything on **one port (8742)**:

```
                    ┌────────────── tesla-drive container ──────────────┐
  Tesla browser ───►│  Express (one process, port 8742)                 │
                    │   GET  /                  → YouTube-style front   │
                    │                             page (static files) │
                    │   GET  /api/search|trending|info → yt-dlp       │
                    │   GET  /api/audio         → ffmpeg → MP3 stream │
                    │   WS   /ws/mpeg1          → ffmpeg → MPEG1-TS   │
                    └─────────────────────────────────────────────────────┘
```

Because the front page and the APIs/WebSocket are **same-origin**, there
is no CORS to configure, and a single reverse-proxy rule (or none, on a
plain LAN) covers the page, the APIs and the `wss://` upgrade at once.

## Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| WS | `/ws/mpeg1?v=VIDEOID&quality=360\|480\|720\|1080` | MPEG1-TS video over WebSocket. Text frames are JSON `{type:"status"\|"error", ...}`. Also accepts `?url=<direct media URL>` (validated) for testing/other sources. |
| GET | `/api/audio?v=VIDEOID` | MP3 audio stream (`audio/mpeg`) for the same video. Also accepts `?url=`. |
| GET | `/api/search?q=QUERY` | JSON `{ok, results:[{id,title,channel,channelId,duration,viewCount}]}` (yt-dlp `ytsearch20:`) |
| GET | `/api/trending?region=US` | Same JSON shape; yt-dlp trending feed first, Piped/Invidious fallback; the `source` field says which path answered |
| GET | `/api/info?v=VIDEOID` | `{ok, title, channel, channelId, duration, viewCount, isLive}` |
| GET | `/api/channel?id=UC…` | `{ok, channel:{id,name}, results:[…]}` — a channel's latest ~30 videos; yt-dlp channel Videos tab first, Piped/Invidious fallback. The client uses it for the channel page behind every channel name/avatar |
| GET | `/` | Redirects to the YouTube client below |
| GET | `/youtube-client/` | The YouTube-style front page (trending grid, search, category chips) + watch view with the canvas player |
| GET | `/probe/` | Tesla browser capability probe (adapted from the original repo, MIT) |
| POST | `/api/probe-report` | Probe report receiver (as in the original repo) |

## Quick start (Docker)

The image bundles Node, ffmpeg and yt-dlp — nothing else to install:

```bash
git clone <this-repo> tesla-drive-server   # or copy the folder over
cd tesla-drive-server
docker compose up -d --build
# open http://<your-server>:8742/
```

`docker-compose.yml` runs one service (`tesla-drive`), publishes
`8742:8742`, sets `HOST=0.0.0.0` **inside the container only** (the code's
bare-metal default stays `127.0.0.1`), and mounts `./config` to `/config`
for the optional yt-dlp `cookies.txt`.

## Unraid

**Path 1 — Compose Manager plugin (recommended, no registry needed):**
install the *Compose Manager* plugin from Community Apps, create a new
stack, and point it at this repo (clone it onto the server, e.g. under
`/mnt/user/appdata/tesla-drive-src`, or paste the compose contents). It
builds the image locally from the `Dockerfile`. Before starting, edit the
volume line in `docker-compose.yml` to
`/mnt/user/appdata/tesla-drive:/config`.

**Path 2 — Docker tab template:** Unraid's Docker tab can only *pull*
images, so first build and push one:

```bash
docker build -t ghcr.io/YOUR-USERNAME/tesla-drive:latest .
docker push ghcr.io/YOUR-USERNAME/tesla-drive:latest
```

Then add `unraid/tesla-drive.xml` from this repo to
`/boot/config/plugins/dockerMan/templates-user/`, replace the
`YOUR-USERNAME` placeholder in its `<Repository>`, and add the container
from the Docker tab. The template maps port 8742, `/config` →
`/mnt/user/appdata/tesla-drive`, and the `PORT` / `HOST` /
`YT_DLP_COOKIES` variables.

**Cookies (optional):** export a Netscape `cookies.txt` from a signed-in
browser and drop it in the appdata folder as `cookies.txt` (see
`config/cookies.txt.example`) to unlock the personalized feeds: when
cookies are present, the client shows For You, Subscriptions, Watch
Later, Liked and History chips, read through yt-dlp with your session.
Cookies are used **only** for those feed reads — playback resolves,
info, search, trending and channel listings all run anonymously, by
design: a stale or malformed cookies file once broke every stream
resolve (2026-11-13), and keeping it out of the loading path means it
can never do that again. Sessions expire — when a feed starts
reporting "session-expired", re-export the file.

**Remote access / reverse proxy:** because everything is same-origin on
one port, Nginx Proxy Manager, SWAG, or any single proxy host rule covers
the page, APIs and WebSocket — just enable WebSocket support (the
`wss://` upgrade) on that host. **Do not expose this to the public
internet without authentication**: anyone who can reach it can make your
server fetch and transcode video. Prefer LAN-only, or reach it remotely
over Tailscale / a VPN.

## Install (bare metal, no Docker)

Requirements: **Node.js 18+**, **ffmpeg** with `mpeg1video` and
`libmp3lame` encoders (stock ffmpeg builds have both), and **yt-dlp**.

```bash
# Debian/Ubuntu
sudo apt install ffmpeg nodejs
pip install yt-dlp        # or: python3 -m venv .venv && .venv/bin/pip install yt-dlp

cd tesla-drive-server
npm install
cp .env.example .env      # optional; defaults are fine locally
npm start                 # http://127.0.0.1:8742/
```

Verify your tools: `node -v`, `ffmpeg -version | head -1`, `yt-dlp --version`.
If yt-dlp lives somewhere unusual, set `YT_DLP=/path/to/yt-dlp` in `.env`.

## Running it for a car

The server binds to **127.0.0.1 by default** (same as the original repo) —
it is meant to run on a home machine / home server and be exposed through
an HTTPS reverse proxy:

- **Tesla needs WSS if the page is HTTPS.** Browsers block plain `ws://`
  from an `https://` page, so if you serve the client over HTTPS your
  proxy must also upgrade `/ws/mpeg1` to `wss://`. Apache example (from
  the original repo):

```
ProxyPass / http://127.0.0.1:8742/
RewriteCond %{HTTP:Upgrade} =websocket [NC]
RewriteCond %{HTTP:Connection} =upgrade [NC]
RewriteRule /(.*) ws://127.0.0.1:8742/$1 [P,L]
ProxyTimeout 300
```

- A tunnel (Cloudflare Tunnel, Tailscale Funnel, ngrok, …) works the same
  way, as long as it passes WebSocket upgrades through.
- **Built-in HTTPS (alternative to a proxy):** set both `TLS_CERT` and
  `TLS_KEY` to PEM file paths and the server itself serves HTTPS + WSS
  on the same port (in Docker, drop `cert.pem`/`key.pem` into the
  mounted `config/` folder and use `/config/cert.pem`,
  `/config/key.pem`). A self-signed cert is fine for LAN testing —

  ```
  openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes
  ```

  — but the Tesla browser may refuse self-signed certificates, which is
  why a proxy/tunnel with a publicly trusted cert remains the
  recommended route for the car. The client picks `wss://`
  automatically whenever the page itself is loaded over `https://`.
- Serving it from a **residential/home connection is strongly
  recommended** — see the bot-block note below.

## Quality presets

| `quality` | Scale | Canvas | Video bitrate |
|-----------|-------|--------|---------------|
| 360 | 640×360 | 640×360 | 700k |
| 480 (default) | 854×480 | 854×480 | 1100k |
| 720 | 1280×720 | 1280×720 | 1800k |
| 1080 | 1920×1080 | 1920×1080 | 3500k |

All at 30 fps, MPEG-1 (`-bf 0`, `-q:v 5`). 1080p is opt-in and heavy:
it roughly triples the 720p bitrate and is the most demanding preset
for both the server's encoder and the car's JS decoder — expect it to
be the first preset to stutter on weak hardware or a slow uplink.
MPEG-1 is old but that is the
point: JSMpeg can decode it in JS/WebGL at 30 fps in the Tesla browser,
which modern codecs (needing MSE/WebCodecs — limited/absent in
QtWebEngine) cannot do here.

## Known limits

- **Audio sync:** the client defaults to *Compat audio* mode — the
  original two-pipe design (separate MP3 pipe into a native `<audio>`
  element). Two free-running pipes drift, so the client actively keeps
  them locked: the video stream restarts once at the audio's position
  as soon as its first frame lands (absorbing the video pipeline's
  startup latency), a keeper then measures both positions every 250 ms
  and trims drift beyond ~0.35 s (briefly holding whichever pipe is
  ahead; a restart-resync beyond ~2.5 s), and whenever the video goes
  back into buffering/pre-roll — a stall, a resync restart, or a
  reconnect — the audio is held at the same position and released only
  when the picture is ready, instead of playing on underneath the
  Buffering overlay into a permanent offset. The Sync +2s button
  remains as a manual nudge. *Sync audio*
  (combined) mode muxes MP2 audio into the same MPEG-TS as the video
  and JSMpeg decodes both from the same timestamps, which is exact by
  construction on desktop browsers — but in-car testing (Oct 2026)
  found the Tesla browser's JSMpeg/WebAudio path unreliable (audio
  racing ahead, stutter), while the native-element pipe is steady, so
  Compat is the default and Sync remains one dropdown away. Also note
  **Stop is a restart-pause**: it remembers the position and **Resume**
  restarts the stream at that position; resuming takes a few seconds,
  like a seek.
- **YouTube bot-blocks datacenter IPs.** From a cloud VM, yt-dlp often
  gets *"Sign in to confirm you're not a bot"* (LOGIN_REQUIRED) and no
  stream can be resolved — search/info/audio all fail the same way. The
  server classifies this and returns `bot-blocked` so the client can say
  so. Remedy: run the server from a home/residential IP. (Cookies do not
  help here — by design they are only ever passed to the personalized
  feed reads, never to resolves; see "Cookies" above. And keep that
  file private — it is a login credential.)
- **Buffering (VOD):** on-demand videos are encoded at a capped 2×
  realtime (`-readrate 2`; on ffmpeg ≥ 6.1 the first ~10 media-seconds
  also burst immediately), so the client steadily banks a buffer lead
  (live streams stay at 1× via `&live=1`). The server probes the
  installed ffmpeg's options at startup and only uses what exists —
  `-readrate_initial_burst` needs ffmpeg 6.1 while the bookworm-based
  Docker image ships 5.1, and passing it there once made every stream
  hang at Buffering. The rate is capped on purpose: a fully unpaced
  encode floods JSMpeg's realtime-oriented sync loop and the audio
  races ahead of the picture. The client estimates the banked seconds from bytes
  received vs decoded, holds a "Buffering…" gate until ~10 s is banked
  (with fallbacks so a realtime-only pipeline never traps the viewer),
  re-enters the buffering state when playback starves until ~8 s is
  re-banked, sizes JSMpeg's decoder buffers at 8 MB video / 1 MB audio,
  and auto-resumes at the current position (up to 3 attempts) when a
  socket drops mid-video instead of reporting "Ended".
- **VOD, not live-optimized:** this YouTube version resolves `bestvideo`
  for a video ID and transcodes as a forward stream. Seeking is
  *restart seeking*: both stream endpoints accept `?t=SECONDS`
  (`/ws/mpeg1?v=…&t=642`, `/api/audio?v=…&t=642`), which the server passes
  to ffmpeg as an input seek (`-ss` before `-i`), and the client tracks a
  virtual timeline (progress bar, ±10 s buttons) on top. A jump therefore
  takes a few seconds (new resolve + transcode start) and nothing is
  downloaded or cached in full. Seeking is disabled for live streams and
  when the duration is unknown. Live streams resolve too, but latency
  will be higher than the Twitch original.
- **ffmpeg CPU:** MPEG-1 transcoding is done in software; 720p needs a
  reasonably modern CPU core per concurrent viewer, and 1080p needs
  noticeably more — on both the server and the car's decoder.
- **Tesla can change things:** any Tesla software update can alter the
  browser's restrictions. The `/probe/` page exists to re-check what the
  car still allows.

## Two tabs: YouTube & Jellyfin

The client opens on a tab bar. **YouTube** is the original browse /
search / trending surface. **Jellyfin** connects to your own server:
enter its address, username and password in the tab — the password
is used once for the sign-in call and never stored; TeslaDrive keeps
a session and reports playback progress back, so Continue Watching,
resume points and watched state stay true on your Jellyfin server.
(Env config — `JELLYFIN_URL` + `JELLYFIN_API_KEY` — still works as a
standing connection.) Design context: `PRODUCT.md` / `DESIGN.md`;
client research notes: `docs/CLIENT-RESEARCH.md`.

**YouTube sign-in (optional):** with a Google Cloud OAuth client the
YouTube tab gains a "Sign in with your phone" card — the car shows a
short code, you approve at google.com/device, and the tab gains your
Subscriptions, Liked videos and Playlists (via the YouTube Data API,
with tokens stored only in the car browser). One-time setup:

1. In Google Cloud Console, create a project and enable the
   **YouTube Data API v3**.
2. Create an OAuth client of type **TVs and Limited Input devices**;
   note its client ID and secret.
3. Add both to `.env` next to `update.sh`:
   `YT_OAUTH_CLIENT_ID=…` and `YT_OAUTH_CLIENT_SECRET=…`, then re-run
   `./update.sh`. Until then the card simply doesn't appear; the
   cookie-based personal feeds are unaffected.

## v2: WebCodecs pass-through engine

The watch page has an **Engine** selector (Auto / WebCodecs / MPEG-1).
In WebCodecs mode the server never transcodes: it resolves the
source's own H.264/AAC fragmented-MP4 streams and relays byte ranges
through `/api/v2/media/<token>` (media hosts send no CORS headers a
browser can use, so a same-origin relay is required; expired upstream
signatures are re-resolved transparently). The client demuxes with
mp4box.js (BSD-3-Clause, vendored) and decodes with WebCodecs —
hardware H.264 at native quality (starts at the Quality menu's
setting, up to 1080p), a real pause that keeps buffering, in-player
seeks, and no sync keeper, because audio and video share one clock.
Auto mode tries WebCodecs first and falls back to the MPEG-1 engine
at the same position if it fails before the first frame; live streams
stay on MPEG-1 for now. Design notes: `docs/ARCHITECTURE-V2.md`.
The `/probe/` page now reports real WebCodecs config support — that
check gates the engine in the car.

**Jellyfin** works through the same player: set `JELLYFIN_URL` and
`JELLYFIN_API_KEY` (or `JELLYFIN_USER` / `JELLYFIN_PASSWORD`) in the
server environment, and a Jellyfin chip appears in the client's chip
row for library browsing. Jellyfin direct-plays or transcodes to
H.264 MP4 on its side; this server only proxies. Items whose files
aren't H.264-in-MP4 may not play in the WebCodecs engine yet.

## Reading the stream logs (CPU or bandwidth?)

Every stream writes structured lines to the server log
(`docker logs tesla-drive`), designed to answer "is the bottleneck CPU
or bandwidth — and if bandwidth, which side?":

- `[stream #N video] start v=… q=480p mode=separate live=0 resolve=1234ms`
  — a stream began; `resolve=` is how long yt-dlp took to hand back a
  stream URL (slow here = YouTube-side latency).
- `[stream #N] t+15s sent=2.4MB (1.15x) ffmpeg-cpu=42% speed=2.21x queue=2734KB load=1.20`
  every ~15 s — `sent … (Nx)` is the achieved delivery rate vs the
  stream's nominal rate (~1.0x is healthy); `ffmpeg-cpu=` is the
  transcoder's CPU; `speed=` is ffmpeg's own processing rate (VOD aims
  for 2x, live/audio for 1x); `queue=` is produced-but-unsent media.
- `[stream #N] end reason=… after=… sent=… avg=… ffmpeg-cpu-avg=… speed-avg=… exit=… hint=…`
  — the summary, with a computed `hint`:
  - `cpu-bound` — ffmpeg pinned near a full core and falling behind:
    the transcode is the limit. Drop a quality level.
  - `input-bound (YouTube->server)` — ffmpeg's speed sags while its
    CPU idles: the fetch from YouTube is throttled or slow.
  - `delivery-bound (server->car)` — production is healthy but the
    sent rate can't hold realtime: the proxy/cellular path to the car.
  - `no-bottleneck` — the stream kept up; a stall with this hint
    points at the client side (see the `[client]` lines: decoded fps,
    arrival rate, buffer stage depth, A/V drift, beaconed every ~15 s
    during playback).
  - Non-zero exits also carry `err="…"`, the most relevant line from
    ffmpeg's own output (e.g. a 403 from the CDN).
- `[resolve] ws v=… failed: bot-blocked — …` — resolve failures (also
  `info` / `audio`) are logged with yt-dlp's error class and message,
  so a client that says "check docker logs" doesn't send you to an
  empty log.

## Security

Clean-room server code (the original repo's Twitch server was **not**
copied; it uses shell-string `exec` in places — this one does not):

- yt-dlp and ffmpeg are always invoked with **argument arrays**
  (`spawn`/`execFile`), never shell string interpolation.
- Video IDs are validated against `/^[A-Za-z0-9_-]{11}$/`; search text is
  length-capped and passed as a single argument.
- Direct `?url=` inputs must be http(s), parse as a URL, and must not
  point at loopback/private/link-local hosts.
- Binds to 127.0.0.1 by default. Anyone who can reach this server can
  make it fetch and transcode video — do not expose it unauthenticated to
  the open internet without understanding that.

### Access gate (optional, recommended when publicly hosted)

Set the `TESLA_ACCESS_TOKEN` environment variable to a long random
string and the server requires it on every page, API call and stream:

- Open the site **once** with `?key=<token>` (e.g.
  `https://your-host/?key=<token>`). The server plants a long-lived
  `tesla_access` cookie and redirects to the clean URL; the client
  also saves the token in localStorage and attaches it to its
  requests, so the two mechanisms back each other up.
- After that, bookmark and use the site normally — the gate is
  invisible. Unauthenticated visitors get a small locked page.
- Rotate by changing the variable, restarting, and opening the new
  key link once. Leave the variable unset to disable the gate.
  `GET /healthz` stays outside the gate for the Docker healthcheck.

## Pushing this local repo to GitHub

This repo is a plain local git repository (no remote configured). To
publish it under your own account:

```bash
# Option A — GitHub CLI
gh repo create tesla-drive-server --private --source=. --push

# Option B — manual: create an empty repo on github.com first, then
git remote add origin git@github.com:YOUR-USERNAME/tesla-drive-server.git
git push -u origin main
```

Once it is on GitHub you can also build the image in GitHub Actions and
push it to GHCR (`ghcr.io/YOUR-USERNAME/tesla-drive:latest`), which is
the image name the Unraid template in `unraid/tesla-drive.xml` expects.

## Credits / License

Architecture, the client player pattern, the probe page, and
`jsmpeg.min.js` come from
[tesla-video-drive](https://github.com/madpowah/tesla-video-drive) by
madpowah, used under the **MIT License** (see that repository for its full
license text). JSMpeg player by cycjimmy / upstream JSMpeg contributors,
MIT License, license header retained in the bundled file. This YouTube
adaptation is likewise MIT.
