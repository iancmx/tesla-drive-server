# Client research — Jellyfin clients & YouTube device login

Gathered Dec 2026 from Jellyfin client implementations (jellyfin-web
API analyses, third-party client notes) and Google's official OAuth
docs. Patterns only; all code in this repo remains clean-room.

## How real Jellyfin clients work

- **Auth:** `POST /Users/AuthenticateByName` `{Username, Pw}` with an
  `Authorization: MediaBrowser Client="…", Device="…", DeviceId="…",
  Version="…"` header (the `X-Emby-Authorization` form is the legacy
  twin; send the standard `Authorization` header, both accepted).
  Response carries `AccessToken` + `User.Id` + `ServerId`.
- **DeviceId must be stable and unique per install** — Jellyfin keys
  sessions off it; a changing one litters dead sessions, a colliding
  one makes clients fight. Generate once, persist.
- **After auth:** send the token as `Token="…"` in the same header,
  or `X-Emby-Token: <token>`; media/image URLs take `?api_key=<token>`
  because players can't always set headers. Tokens don't expire on a
  timer — they die on password change/user deletion. Persist the
  token, never the password.
- **Quick Connect** is the phone-approval alternative:
  `POST /QuickConnect/Initiate` → show the code, user approves in
  their Jellyfin app/web, poll `GET /QuickConnect/Connect?Secret=…`.
- **Browse:** `GET /Users/{id}/Views` (libraries),
  `GET /Users/{id}/Items` (ParentId, Recursive, IncludeItemTypes,
  Fields), plus the shelves real clients lead with:
  `/Users/{id}/Items/Resume` (continue watching), `/Shows/NextUp`,
  `/Users/{id}/Items/Latest`.
- **Images:** `GET /Items/{id}/Images/{Primary|Backdrop|Thumb}?tag=…&api_key=…`
  — posters make the grid; the item's `ImageTags` map gives the tag.
- **Playback:** `POST /Items/{id}/PlaybackInfo` with a DeviceProfile →
  DirectStreamUrl / TranscodingUrl (what v2 already does).
- **Progress sync (the part that makes it feel like a real client):**
  `POST /Sessions/Playing` on start, `/Sessions/Playing/Progress`
  every ~10 s with `PositionTicks`, `/Sessions/Playing/Stopped` on
  exit; mark watched via `POST /Users/{id}/PlayedItems/{itemId}`.
  This drives Continue Watching / Next Up on every other client.

## YouTube login by phone (device flow)

Google's OAuth 2.0 for TVs and Limited-Input Devices
(developers.google.com/youtube/v3/guides/auth/devices):

1. Requires an OAuth client of type **TVs and Limited Input devices**
   from a Google Cloud project with the YouTube Data API v3 enabled.
   Client ID + secret are needed; distributed TV clients are assumed
   unable to keep secrets, so the pair lives in our server env
   (`YT_OAUTH_CLIENT_ID` / `YT_OAUTH_CLIENT_SECRET`) — Ian creates
   the project once; there is no way around this step.
2. `POST https://oauth2.googleapis.com/device/code`
   `{client_id, scope}` → `{device_code, user_code, verification_url,
   expires_in, interval}`. The car shows the user code + URL
   (google.com/device); a QR of the URL helps.
3. Poll `POST https://oauth2.googleapis.com/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` at the
   given interval; handle `authorization_pending` / `slow_down` /
   `access_denied` / `expired_token`. Success → access token +
   **refresh token**; store both in the car browser (localStorage),
   refresh via the same token endpoint.
4. Scopes: `https://www.googleapis.com/auth/youtube.readonly` for
   feeds; `…/auth/youtube.force-ssl` if we also rate/subscribe.
5. What the token unlocks via the **Data API**: subscriptions list +
   their uploads, liked videos (playlist `LL` via channels?list
   mine → relatedPlaylists.likes), playlists, channel info. What it
   does **not** unlock: the algorithmic home feed and watch-history
   reads/writes (not in the Data API — TV apps use the separate
   Innertube surface; that's a later phase if wanted).

## UI shape this implies

- Two tabs: **YouTube** / **Jellyfin**.
- YouTube tab: existing browse/search/trending; a sign-in card that
  runs the device flow (code + QR + polling state); when signed in,
  chips gain Subscriptions / Liked / Playlists from the Data API and
  a Like button in the player rates the real video.
- Jellyfin tab: connect form (server address, username, password) →
  our server performs AuthenticateByName and keeps the session;
  shelves: Continue Watching, Latest, libraries; posters in the
  grid; progress reporting wired into the player so resume points
  and watched state sync with his other clients.
