# Architecture v2 — pass-through WebCodecs player

Status: shipped Dec 2026, and since Dec 2026 the ONLY engine — the legacy
MPEG-1 pipeline (server transcoding, WebSocket delivery, JSMpeg) has been
removed. Clean-room design; the concepts (client-side demux + WebCodecs
decode, thin range proxy) are the standard approach used by modern web
players. No third-party player code is copied; the demuxer is the
open-source mp4box.js library (BSD-3-Clause).

## Why

The v1 pipeline transcodes everything to MPEG-1 on the server because the
2025-era Tesla browser probe suggested WebCodecs was unavailable. Current
Tesla firmware ships a Chromium with working WebCodecs H.264/AAC decoding.
Transcoding is the source of nearly every v1 problem: resolve + ffmpeg
startup latency, Ryzen CPU ceiling, 480p practical quality cap, the
delivery pacer (JSMpeg plays at arrival rate), the separate-audio sync
keeper, and startup calibration. Pass-through removes the whole class.

## Principles

1. **Never transcode H.264/AAC.** If the source offers it, proxy the bytes
   and let the car's hardware decoder work.
2. **The server is thin:** resolve stream URLs, proxy byte ranges (media
   hosts send no CORS headers a browser can use, so a same-origin relay is
   unavoidable), and serve provider APIs. No per-stream CPU work.
3. **One player, many sources.** Providers produce a common `StreamInfo`;
   the player engine consumes only that. Adding a source (YouTube,
   Jellyfin, a plain file URL, IPTV later) means writing a provider, not
   touching the player.
4. **One engine.** WebCodecs pass-through is the only playback path. If a
   browser or a stream can't use it, the client says so plainly (with the
   reason) instead of silently falling back to something worse.

## StreamInfo (provider output, player input)

```json
{
  "provider": "youtube",
  "id": "dQw4w9WgXcQ",
  "title": "...", "duration": 212.5, "live": false,
  "tracks": [
    { "kind": "video", "codec": "avc1.640028", "width": 1280, "height": 720,
      "bitrate": 2500000, "url": "/api/v2/media/<token>" },
    { "kind": "audio", "codec": "mp4a.40.2", "bitrate": 128000,
      "sampleRate": 44100, "channels": 2, "url": "/api/v2/media/<token>" }
  ]
}
```

Track URLs are short-lived proxy tokens. The media endpoint forwards
`Range` requests upstream, streams the response, and on an upstream 403
(expired signature) re-resolves the track once and retries.

## Server endpoints (v2)

- `GET  /api/v2/providers` — provider list + readiness (e.g. Jellyfin
  configured?).
- `GET  /api/v2/stream-info?provider=youtube&v=<id>[&quality=720]`
- `GET  /api/v2/media/:token` — range proxy (also HEAD).
- `GET  /api/v2/jellyfin/libraries`
- `GET  /api/v2/jellyfin/items?library=<id>[&q=search]`
- `GET  /api/v2/jellyfin/stream-info?id=<itemId>[&quality=1080]`

Jellyfin is configured by env: `JELLYFIN_URL`, `JELLYFIN_API_KEY`
(or `JELLYFIN_USER`/`JELLYFIN_PASSWORD`; the server logs in once and
keeps the access token in memory). Its provider asks Jellyfin for a
direct-play or H.264-transcoded **fragmented MP4** stream and proxies it
the same way; conversion, when needed, happens on the Jellyfin server —
which is what it's for.

## Client WebCodecs engine

- Fetches each track through the proxy with a streaming `fetch`,
  appending bytes to mp4box.js with correct `fileStart` offsets.
- mp4box emits samples; video samples become `EncodedVideoChunk`s for
  `VideoDecoder`, audio samples `EncodedAudioChunk`s for `AudioDecoder`.
- Video renders to `<canvas>` from a frame queue driven by the audio
  clock (WebAudio `AudioContext.currentTime` vs the stream start time);
  late frames are dropped, exactly like a real player. Pause halts the
  clock and the decoders' consumption while the fetch keeps buffering
  into the sample queues (bounded), so resume is instant.
- Seek: mp4box locates the segment for the target time from the parsed
  index; the fetch restarts at that byte offset through the proxy's
  Range support, decoders flush and reconfigure. Live streams are not
  seekable.
- Live streams are not supported yet: the engine is built for on-demand
  files with a parsed index. The client detects live and says so.

## Phasing

0. Probe: real WebCodecs capability checks (config support, not just
   API presence) — gates everything. ✅
1. YouTube pass-through: stream-info + proxy + WebCodecs engine for VOD. ✅
2. Watch-UI integration, quality menu from the actual format list. ✅
3. Jellyfin provider (connect in the UI, browse, Continue Watching,
   playback with progress sync). ✅
4. YouTube device-flow sign-in (subscriptions / liked / playlists in the
   car; tokens live in the car browser). ✅
5. Legacy MPEG-1 engine removed; server no longer transcodes (no ffmpeg,
   no WebSocket pipeline). ✅
6. Next: live streams on the WebCodecs engine.
