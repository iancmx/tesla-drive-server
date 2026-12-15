# Decision log — TeslaDrive client

Decisions someone might reopen, in Intent's format. The work itself
(`public/youtube-client/index.html`, `DESIGN.md`,
`docs/DESIGN-OVERHAUL.md`) states the values; this file states why.

## 2026-12-14 · The two sign-ins use one shared account card
- Decided by: Hatch (default)
- Why: Signing in to YouTube and signing in to Jellyfin are the same job — connect an account so personal content appears — but they were two different structures: a full-width horizontal card with a QR/device flow for YouTube, and a narrow centered form panel plus a separate plain-text account row for Jellyfin. A passenger who learns one has to relearn the other, and the product looks like two apps sharing a tab bar. One `.authcard` shell (same width, radius, padding, heading/body scale, primary and ghost buttons, signed-in shape) makes the second sign-in recognizable from the first. The mechanism still differs where it must — QR code for YouTube, server/username/password for Jellyfin — but the structure no longer does.
- Rejected: Leaving the two patterns as-is (keeps the inconsistency the evaluation found); making them pixel-identical (impossible without lying about the mechanism — YouTube cannot take a password in the car, Jellyfin cannot do a QR flow).
- Rests on: evaluation of the client, 2026-12-14 (consistency and standards; Inconsistent Patterns).

## 2026-12-14 · The exit action is labelled "Sign out" in both sign-ins
- Decided by: Hatch (default)
- Why: Jellyfin said "Disconnect" and YouTube said "Sign out" for the same action — ending the session. Same action, same label, or the user has to wonder whether they mean different things.
- Rejected: Keeping "Disconnect" for Jellyfin (it describes the transport, not what the user is doing).
- Rests on: evaluation of the client, 2026-12-14 (consistency and standards).

## 2026-12-14 · The account card takes its accent from the active tab
- Decided by: Hatch (default)
- Why: The card's primary button, avatar and links were hardcoded to YouTube red, so a shared card would have looked wrong on the Jellyfin tab. The page already scopes `--accent`/`--accent-fill` to `body[data-tab]`; the card now uses those tokens, so it reads red on YouTube and purple on Jellyfin with no per-card overrides.
- Rejected: Per-card accent classes (a second way to say the same thing; drifts the next time a tab is added).
- Rests on: `public/youtube-client/index.html` (`:root` tokens, `body[data-tab]` rule).

## 2026-12-14 · The Jellyfin signed-in state lives in the card, not a separate account row
- Decided by: Hatch (default)
- Why: The signed-in Jellyfin state was a plain text row (`.acctrow`) above the shelves — a third pattern for the same "you are signed in as X" information, and it sat outside the card that signed the user in. YouTube's signed-in state already lives inside its card (avatar, name, line, Sign out). Jellyfin now renders the same shape in its own card, so signing in and being signed in are visibly the same place.
- Rejected: Keeping the account row (a third pattern); merging the row into the shelves header (hides account state where the user will not look for it).
- Rests on: evaluation of the client, 2026-12-14 (consistency and standards).
