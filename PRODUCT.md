# TeslaDrive — product context

## What it is

A self-hosted web app that plays streaming video in a Tesla's browser,
including while the car is in Drive (passenger use). One Node server
on the owner's Unraid box; the car reaches it over HTTPS through a
reverse proxy. No accounts on our side, no ads, no tracking, no fees.

## Who uses it

One household. The driver sets up media while parked; a passenger
browses and watches in motion. The screen is a 15" landscape
touchscreen at arm's length, in daylight glare or a dark cabin.

## Jobs

- Find something to watch fast: search, trending, personal feeds.
- Resume what was on: continue-watching state matters more than
  catalog depth.
- Watch without fighting the player: start fast, stay smooth, pause
  and seek like a real player.
- Two sources today: YouTube (with the owner's own account signed in
  by phone) and his Jellyfin server (his library, his resume points).

## Constraints that shape design

- Tesla's browser pauses native <video> in Drive; playback is
  canvas-based (WebCodecs or the MPEG-1 fallback). The UI must never
  depend on native media elements for the picture.
- Touch only, no hover, no keyboard. Targets ≥ 56 px, labels readable
  at a glance, one hand, possibly a moving car.
- Dark UI always: night driving and glare.
- Safety: the interface must stay simple enough to never tempt a
  driver. Passenger-first is a design requirement, not a disclaimer.
- Everything must work with the server as the only backend; media
  hosts are never contacted by the car directly (CORS + token
  hygiene), except Google's Data API with the user's own token.

## Success

A video is playing within seconds of a tap, the right episode is one
tap from Continue Watching, and signing in feels like a TV app:
a short code on the car, approval on the phone.
