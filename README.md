# TeslaDrive

A free, self-hosted YouTube + Jellyfin player for the Tesla browser —
built so video keeps playing for **passengers** while the car is in
Drive. No ads, no subscription, no account with any third-party service.

> **Passenger use only.** The driver must never watch or operate this
> while driving. Know and follow your local laws.

Playback architecture adapted from
[tesla-video-drive](https://github.com/madpowah/tesla-video-drive) by
madpowah (MIT License), retargeted and rebuilt around a modern
pass-through design (see `docs/ARCHITECTURE-V2.md`).

## How it works

Tesla's browser pauses every `<video>` element at the OS level in
Drive, so this player never uses one:

```
YouTube ──► yt-dlp (server) resolves the original H.264/AAC streams
Jellyfin ─► your Jellyfin server provides a direct-play stream
                     │
                     ▼
        server relays the bytes (Range proxy, same origin)
                     │
                     ▼
   car browser: mp4box.js demux ─► WebCodecs hardware decode
                ─► <canvas> picture + WebAudio sound
```

- **H.264/AAC is never transcoded on the main paths.** The car's own
  hardware decoder plays the original streams (up to 1080p), so
  playback starts almost instantly,
  seeking and pausing behave like a real player (pause keeps
  buffering; resume is instant), and the server does almost no CPU
  work per stream.
- **The server is thin on purpose:** it resolves stream URLs with
  yt-dlp, brokers sign-ins, serves the browse APIs, and relays media
  bytes — media hosts send no CORS headers a browser can use, so a
  same-origin relay is unavoidable. All demuxing, decoding, sync and
  rendering happens in the car.
- **Two tabs:** YouTube (search, trending, channels, optional
  personalized feeds, optional Google sign-in, closed captions —
  manual or auto-generated, rendered over the picture) and Jellyfin
  (connect with your server address + username + password; Continue
  Watching with resume points; playback progress syncs back to
  Jellyfin).

### Limitations

- **Live streams play** (YouTube live, with read-only live chat),
  running roughly 15–20 seconds behind the live edge; seeking is
  disabled while live.
- A Jellyfin item whose file isn't H.264/AAC is handled by the
  server's HLS feeder or, as a last resort, an ffmpeg remux pipe
  that re-encodes to H.264/AAC — CPU-heavy for 1080p HEVC.
- Playback depends on the car browser's WebCodecs support. Open
  `/probe/` in the car to check ("WebCodecs player possible: YES").

## Run it (Docker, recommended)

The image bundles Node and yt-dlp — nothing else to install:

```sh
git clone https://github.com/iancmx/tesla-drive-server
cd tesla-drive-server
docker build -t tesla-drive .
docker run -d --name tesla-drive -p 8742:8742 \
  -v "$PWD/config:/config" tesla-drive
```

On Unraid, `./update.sh` rebuilds and recreates the container in one
step (it reads `.env` beside the script for the settings below).

Then put it behind HTTPS (the car browser needs a secure context for
WebCodecs): any reverse proxy works — e.g. Nginx Proxy Manager
forwarding to the container's port 8742, with Let's Encrypt + Force
SSL. Plain HTTP proxying is enough; no WebSocket support is required
anymore. Cloudflare in front works too (SSL mode Full (Strict)).

Open `https://your-host/` in the car. (The original
`/youtube-client/` path still works as a legacy alias.)

## Configuration (environment / `.env`)

| Variable | Purpose |
| --- | --- |
| `TESLA_ACCESS_TOKEN` | Shared-secret gate for the whole server. Strongly recommended when publicly reachable. First visit: `https://your-host/?key=<token>` plants a cookie. |
| `YT_DLP_COOKIES` | Path to a Netscape `cookies.txt` (e.g. `/config/cookies.txt`). Used for the personalized home feed/search and feed chips (Subscriptions, Watch Later, Liked, History) — never for playback resolves. |
| `YT_OAUTH_CLIENT_ID` / `YT_OAUTH_CLIENT_SECRET` | Enable YouTube sign-in (below). |
| _(Jellyfin)_ | No env config: connect from the in-app form (server + username + password). The password is used once and never stored; the session token is kept server-side. |
| `PORT` / `HOST` | Listen port (default 8742) / bind address (default 127.0.0.1; Docker sets 0.0.0.0). |
| `TLS_CERT` / `TLS_KEY` | Optional built-in HTTPS (PEM paths). A reverse proxy is the usual setup. |

## YouTube sign-in (optional, one-time setup)

Sign-in uses Google's device flow for TVs: the car shows a short code,
you approve it on your phone. It unlocks Subscriptions, Liked videos
and Playlists in the car. The sign-in card also shows a QR code — scan
it with your phone to open the approval page, then type the code shown
on the car. No Firebase and no API key are involved —
but you do need your own Google Cloud OAuth client:

1. [Google Cloud Console](https://console.cloud.google.com/) → create
   a project → enable **YouTube Data API v3**.
2. Create an OAuth client of type **TVs and Limited Input devices**;
   copy its client ID and secret into `.env` as above.
3. Re-run `./update.sh` (or restart with the variables set). The
   sign-in card appears at the top of the YouTube tab.

Notes: tokens live only in the car browser; the server just brokers
the exchange. If the project's consent screen is left in **Testing**
mode, Google expires refresh tokens after 7 days (weekly re-sign-in);
publishing it makes sign-in long-lived. The official Data API does not
expose the algorithmic home feed or watch history — for a personalized
home rail, use the cookies.txt feeds above.

## Jellyfin

In the Jellyfin tab, enter your server address, username and password.
The password is used once to sign in and is **never stored** — the
server keeps the session on disk (`jellyfin-sessions.json` in the
config dir, mode 600), so it survives container restarts and deploys,
and the car keeps only an opaque session id. Continue Watching, library browsing and per-item resume
come from your Jellyfin server; while you watch, progress is reported
back, so other Jellyfin clients stay in sync.

YouTube videos you started show a red progress bar on their thumbnails
and resume where you left off (stored only in the car browser).

## Security notes

- All yt-dlp invocations use argument arrays — no shell interpolation
  of user input anywhere. Video IDs are strictly validated.
- Set `TESLA_ACCESS_TOKEN`: without it, anyone who finds your hostname
  can use your server (and your home IP) as a YouTube proxy.
- Your `cookies.txt` is a login session for your YouTube account.
  Keep it on your own server only; it is used solely for feed/home reads.
- The container runs as the non-root `node` user.

## API sketch

Browse: `GET /api/v2/search`, `/api/trending`, `/api/info`,
`/api/channel`, `/api/feed?kind=`, `/api/session`.
Playback (v2): `GET /api/v2/stream-info?provider=youtube&v=<id>[&quality=720]`,
`GET /api/v2/home`, `GET /api/v2/live-chat?v=<id>`,
`GET|HEAD /api/v2/media/:token`, `GET /api/v2/captions/:token`,
`GET /api/v2/jellyfin/{libraries,items,resume,image}`,
`GET /api/v2/jellyfin/stream-info?id=<itemId>`,
`POST /api/v2/jellyfin/{connect,disconnect,progress}`,
`POST /api/v2/youtube/device/{start,poll}`, `POST /api/v2/youtube/refresh`.
Diagnostics: `GET /healthz`, `POST /api/probe-report`, and the
self-check page at `/probe/`.

## Credits

- Architecture adapted from madpowah's tesla-video-drive (MIT).
- Demuxing in the browser: mp4box.js (BSD-3-Clause), vendored in
  `public/youtube-client/` with its license.
- Stream resolution: yt-dlp. Everything else is original code written
  for this project.
