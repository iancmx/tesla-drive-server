# TeslaDrive security audit — 2026-12-14

Read the server and client code as it stands on `main` (commit
`3987d63`). No live probing, no token values examined. The question
was: the gate keeps the public out, but are the APIs secure, and can
a threat actor abuse the server?

Short answer: an unauthenticated attacker on the internet gets
nothing but the locked page and `/healthz`. The gate does its job.
Everything below assumes the attacker either has the gate token or
can get it — and two findings are about how the token can leak or be
stolen, which is why they rank highest.

## Threat model

- The server is public on the internet (Cloudflare → Nginx Proxy
  Manager → Tower `:8742`). The only authentication is one shared
  secret, the gate token.
- The server runs as the unprivileged `node` user inside its
  container (Dockerfile `USER node`). It can reach YouTube, Google,
  the Jellyfin server, and Ian's LAN (it sits on Tower).
- The server holds, at runtime: the gate token, Ian's YouTube
  cookies (`cookies.txt`, feeds only), his Google OAuth client
  secret, Jellyfin API key or user/password, Jellyfin session
  tokens (mode-600 file), and YouTube OAuth refresh tokens in the
  car browser's localStorage.

## What is already good (verified in code)

- **Gate placement.** The gate middleware runs before static files
  and before every API route, including all `/api/v2/*`, media
  streams and `/api/probe-report`. The only exemption is `/healthz`,
  which returns only `{ok, boot}`.
- **Gate comparison.** `tokenEquals` is a constant-time compare.
  The cookie is `HttpOnly`, `SameSite=Lax`, `Secure` when the
  request is HTTPS, 400-day expiry.
- **No shell injection.** `yt-dlp` runs through `execFile` with
  argument arrays; `ffmpeg` through `spawn` with argument arrays.
  No user input is ever interpolated into a shell string.
- **Input validation where it matters.** Video IDs
  `/^[A-Za-z0-9_-]{11}$/`, channel IDs `/^UC[A-Za-z0-9_-]{22}$/`,
  feed kinds from a whitelist, Jellyfin image `id` via
  `encodeURIComponent`, subtitle `index` numeric-only.
- **No XSS in the main rendering paths.** Comments, card titles,
  channel names, descriptions and the Jellyfin overview are all
  rendered with `textContent`, not `innerHTML`.
- **No CORS.** The server sets no CORS headers, so no other origin
  can call its APIs from a browser.
- **Media tokens.** 144-bit random (`crypto.randomBytes(18)`),
  30-minute TTL, max 500, single-purpose, refresh-once on 403/410.
- **Bounded writes.** `/api/probe-report` caps at 50 files × 1 MB.
  Jellyfin sessions cap at 50, OAuth flows at 20, subtitle cue
  cache at 24 entries.
- **Secrets stay out of the repo.** `.env`, `config/cookies.txt`,
  `.env.integrations` are gitignored; logs redact `api_key`.

## Findings

### 1. High — No rate limiting anywhere; the expensive endpoints are a denial-of-service button

**FIXED 2026-12-14.** The gate now locks an IP out after 10
failed attempts in 10 minutes (15-minute lockout, 429
`too-many-attempts`; a correct key resets the counter). `yt-dlp`
resolves are capped at 4 concurrent and `ffmpeg` jobs (remux pipe
+ subtitle extraction) at 2 concurrent, each with a 10 s queue,
then a fast `busy` failure instead of piling up processes.
Verified live: 9× 401 then 429 on the 10th attempt, correct token
also 429 while locked; `server/limit.js` unit tests pass.

Nothing limits request rate or concurrency: not the gate, not
`/api/comments` (spawns `yt-dlp`, up to 60 s), not stream-info
(`yt-dlp` + fragment fetches), not subtitle extraction (`ffmpeg`,
up to 180 s, reads much of the file), not the remux pipe (can
CPU re-encode HEVC with `libx264`). Anyone holding the gate token
can fire dozens of these in parallel and pin Tower's CPU and
memory. Worse, the gate itself has no attempt limit: the shared
secret can be guessed at without throttling, so its strength is
the only defence and it was never verified.

Fix: rate-limit gate attempts per IP (e.g. 10/minute, then a
lockout), and cap concurrent `yt-dlp`/`ffmpeg` work with a small
semaphore (e.g. 2 ffmpeg jobs, 4 yt-dlp resolves) plus a
per-IP request limit on the expensive endpoints.

### 2. High — The gate token travels in the URL on every request

**FIXED 2026-12-14.** The client no longer appends `?token=` to
any request. The token travels as an `x-access-token` header on
same-origin fetches (a `window.fetch` wrapper, scoped so the
YouTube Data API calls to googleapis.com never receive it), with
the HttpOnly cookie as the second mechanism; the diagnostic
beacon sends no token at all. The server still accepts `?token=`
for old cached pages and direct links. Verified in a real browser
2026-12-14 ~22:46 PST: the gated test app loaded, the Jellyfin
library rendered, and the 10-minute test video played 75 s at
~30 FPS with no 401 anywhere — header auth works for media fetches.

`withKey()` appends `?token=<gate token>` to every API call, media
stream and diagnostic beacon. URLs land in browser history, Nginx
Proxy Manager access logs, and any proxy log along the path.
Anyone who can read Tower's NPM logs — or the car's browser
history — holds the key, and the key is the whole security model.
The `HttpOnly` cookie already exists and carries auth without
putting the secret in the URL; the query param is redundant.

Fix: stop sending `?token=` from the client and rely on the cookie
(planted once via `?key=`). Keep the query-param path server-side
only as a fallback for the first load, or remove it.

### 3. Medium — SSRF through the Jellyfin connect URL

**FIXED 2026-12-14.** `/api/v2/jellyfin/connect` now validates
the address with `validatePublicUrl` (`server/limit.js`): only
public `http(s)` hosts, no embedded credentials, no loopback /
RFC1918 / link-local / metadata hosts (DNS failures fail closed).
`JELLYFIN_ALLOW_PRIVATE=1` opts out for a LAN server. Redirects
followed by `fetchUpstream` pass the same host check. The two
unencoded `id` interpolations (stream-info PlaybackInfo, subtitle
extraction) now use `encodeURIComponent`. Verified live:
192.168.1.158, 127.0.0.1 and 169.254.169.254 all return 400
`private-host`; a public host passes the guard (401
`connect-failed`, upstream unreachable from the test VM).

`/api/v2/jellyfin/connect` accepts any `http(s)` URL, and the
server then POSTs credentials to it, GETs from it, and pipes
responses back to the caller (the image endpoint returns the full
upstream body; subtitle extraction feeds the URL to `ffmpeg`). With
the gate token, an attacker can probe Ian's LAN — Unraid admin,
router, other services — and read responses through the image
endpoint's fixed path. Two spots also interpolate an `id` into a
Jellyfin path without encoding (`stream-info` PlaybackInfo,
`server/v2.js` line ~1104; subtitle extraction, line ~1591),
allowing path manipulation against the Jellyfin server.

Fix: validate the Jellyfin base URL — reject loopback, RFC1918,
link-local and cloud-metadata hosts unless explicitly allowed —
and `encodeURIComponent` the two unencoded `id` interpolations.
(The server's own Jellyfin is a public host, so a private-IP
block does not break Ian's setup.)

### 4. Medium — Stored XSS via Jellyfin cast names and roles

**FIXED 2026-12-14.** Cast rows are built with `textContent`.
The same pass fixed two more metadata-into-`innerHTML` spots the
audit missed on the detail page — `officialRating` and `genres`
in the meta line — which now also render as text. Verified with a
payload test: a cast name of `<img src=x onerror=…>` renders as
inert text and creates no `img` element.

The Jellyfin detail page builds the cast list with `innerHTML`
from `c.name` / `c.role`, which come from library metadata
(media files, NFO files, TMDB). A crafted file with a cast name
like `<img src=x onerror=…>` would execute JavaScript in the
TeslaDrive origin — and that origin's localStorage holds the gate
token, the YouTube OAuth tokens and the Jellyfin session. This is
the one rendering path that does not use `textContent`; comments,
titles, descriptions and overviews are all safe.

Fix: build cast rows with `textContent`, the same pattern the
comments code already uses.

### 5. Low — Google OAuth error text inserted as HTML

**FIXED 2026-12-14.** The error detail, and the waiting card's
verification URL and user code, are set with `textContent`.

The device-flow error card builds `innerHTML` from the `detail`
string returned by Google's token endpoint. Google-controlled, so
low risk, but the same class of bug as finding 4.

Fix: set the error text with `textContent`.

### 6. Low — No security headers

The app sets no Content-Security-Policy, HSTS or
`X-Content-Type-Options` (Cloudflare may add some at the edge;
the app itself does not). A CSP would blunt finding 4, but the
client is a single HTML file with inline scripts, so a strict
policy needs hash-based allowances rather than a one-line header.

Fix: add `X-Content-Type-Options: nosniff` and HSTS at the app
(or confirm Cloudflare sets them); treat CSP as a follow-up, not
a quick header.

### 7. Low — Token strength unverified, no rotation story

The gate token's entropy was never checked, and the cookie lives
400 days. If the token is short or human-memorable, finding 1
makes brute force practical. Rotation breaks the car until the
key is re-entered, so it needs a deliberate moment, not a
background job.

Fix: confirm the token is a long random string (32+ characters
from a generator). Rotate it deliberately if it ever was short,
shared, or pasted anywhere besides the server and the car.

## Smaller notes

- `openUpstream` / `fetchJson` (Jellyfin calls) have no request
  timeout; a hung upstream holds the request until Node's default
  300 s. The HLS segment fetch has its own 25 s timeout — the
  Jellyfin paths should get one too.
- `/api/v2/youtube/refresh` exchanges any refresh token presented
  to it. An attacker needs a token to exchange, so this is only a
  concern alongside a Google-token leak.
- Media token URLs are bearer credentials in the URL, same logging
  caveat as finding 2, but short-lived (30 min).
- `update.sh` runs `git pull` + `docker build` on Tower. The
  supply chain is Ian's own public GitHub repo: the code is
  visible to anyone, the secrets are not in it. Fine as-is.
