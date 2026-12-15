# TeslaDrive — Design Overhaul

Date: 2026-12-14 (second overhaul; follows the 2026-12-14 redesign in `eea486f`/`2150853`, the auth-card/toggle fixes in `5fb1969`, and the Stop/Resume removal in `4d921e1`).
Skills used: **Impeccable 4.13.2** (context launcher, craft floor, Operate guidance) and **Design with Intent 1.7.6** (`intent` router plus `investigate`, `journey`, `strategize`, `blueprint`, `wireframe`, `include`, `evaluate`, `fortify`, `articulate`, `specify`, `measure`).
Scope: `public/youtube-client/index.html` only, plus this document. No server, player-engine, `/probe/`, or access-gate changes. No `DESIGN.md` token change — see §6.

## 1. Project context as understood

**What it is.** TeslaDrive is a self-hosted web app that plays streaming video in a Tesla browser — YouTube plus Jellyfin (via Remux) — including while the car is in Drive. There is deliberately no `<video>` element: Tesla pauses native video in Drive, so the client demuxes and decodes with WebCodecs and renders to a canvas. One Node server on Ian's Unraid box resolves streams and relays bytes; the car never talks to media hosts directly (except Google's Data API with Ian's own token).

**Who it's for.** One household. The driver sets media up while parked; the **passenger** browses and watches in motion. The screen is a 15-inch landscape touchscreen at arm's length, in daylight glare or a dark cabin. Touch only, no hover, no keyboard. The user (Ian, the owner) is terse and direct, verifies everything against what he sees, and has already flagged two real UX smells in one evening: a redundant second search bar and redundant Stop/Resume buttons. Both were removed. Every control must earn its place.

**Jobs the UI exists to do.**
1. Find something to watch fast: search, trending, personal feeds (For You / Subscriptions / Watch Later / Liked / History), Continue Watching, Next Up.
2. Resume what was on: progress bars on thumbnails, resume points, server-side Jellyfin resume.
3. Watch without fighting the player: start fast, stay smooth, pause and seek like a real player; switch audio/subtitles mid-playback; see that playback is healthy (FPS, download speed).
4. Sign in once: YouTube by phone (device flow, QR + code), Jellyfin by server form; sessions persist.

**Constraints that are not negotiable.**
- Passenger-only in motion. The driver must never watch or operate it while driving. There is a safety line in the UI; the design must not invite driver use.
- Always dark (night driving, glare). Operate mode: scanability, consistency, precision over expression.
- Touch targets ≥ 56 px; labels readable at a glance; one hand, possibly in a moving car.
- No hover-dependent UI. No dead controls, no duplicated controls, no empty states that look broken.
- One unified search bar that follows the active tab (kept from tonight's redesign).
- Pause is a toggle that becomes Resume when paused. No standalone Stop/Resume buttons (removed at Ian's word in `4d921e1` — do not bring them back).
- The hidden sign-in card must stay hidden (`.authcard[hidden]{display:none}` — the empty-banner bug fixed in `5fb1969`).

**Evidence vs assumption** (`investigate`). Evidence: the codebase itself (all measurements in §4 were read from the CSS, not guessed); Ian's reported symptoms and one-line corrections; two browser verifications on 2026-12-14 (freeze rig, redesign check); server logs. Assumption, stated as such: the passenger sits in the front-right seat and reaches with the right hand; the car is sometimes moving while browsing; glare and vibration are the normal condition, not the edge case. No direct observation of Ian using the app in the car exists yet — in-car behaviour is still unverified, and desktop-browser checks are never presented as proof of it.

## 2. Design intent statement

> **TeslaDrive is a passenger's remote control for video in a moving car: find something in seconds, start it with one tap, and then get out of the way.**
>
> Every screen earns its place by shortening the path to playback or by making playback itself unmistakable at arm's length, in glare, on a bumpy road. Browsing is a means to watching, not a destination. The player is the product; everything else is a corridor to it.

**What it is NOT for** (`strategize` non-goals):
- Not a desktop YouTube clone. No algorithmic rabbit holes, no autoplay chains, no engagement features.
- Not driver-operated. Nothing in the layout, copy, or defaults should make driving-and-watching feel normal or invited.
- Not a settings surface. Quality, audio, and captions exist because playback sometimes needs them, not because the app wants to show them off.
- Not a catalog browser. Depth of library matters less than the next thing to watch being one tap away.

**Guiding principles.**
1. The biggest tap target on any screen is the thing that starts playback.
2. Controls are grouped by the job they do, never piled by the order they were added.
3. Diagnostics are visible but subordinate — they inform, they never compete with controls.
4. The system already written in `DESIGN.md` is the world; the overhaul restores compliance with it, it does not redecorate it.

## 3. Journey map and friction found

(`journey`, `blueprint`. Every screen must justify its existence; apparent UI problems are often system problems — here the system is sound and the friction is mostly in sizing, grouping, and drift.)

### J1. Open → find → watch (YouTube)
Entry: app opens on the persisted tab. Steps: scan chips/trending → tap a card → watch. Branches: search (unified bar), personal chip (signed-in feeds), channel page. Recovery: failed trending/search renders an error state with the reason and a retry path (server-supplied detail). Re-entry: back returns to home, scroll position kept.
- **Friction F1 — targets below the floor.** Chips 48 px, region select 48 px, tab segments 52 px, logo 44 px. The first thing a passenger touches is smaller than the product's own 56 px rule. (Evidence: CSS.)
- **Friction F2 — type below the system's floor.** Card titles 15.5 px against a 17 px system floor; channel/view-count lines 13.5 px; status line 14 px. At arm's length in glare, the titles — the thing you read to choose — are the smallest text on the card. (Evidence: CSS vs `DESIGN.md`.)
- **Friction F3 — token drift.** `--border` and `--line` are the same value; the search placeholder is defined twice and the non-token `#888` wins; skeleton/thumbnail greys and the watch-button `#3d3d3d` are off-token. Drift like this is how the hidden-auth-card bug happened: a display rule overrode `hidden` and nobody noticed, because the CSS had stopped being one system. (Evidence: CSS.)

### J2. Resume something (both tabs)
Entry: Continue Watching shelf (Jellyfin) or a thumbnail progress bar (YouTube). Steps: see how far along → tap → playback resumes at the saved point. Recovery: progress is recorded continuously, so Back/stop never loses the place.
- **Friction: none found in the mechanism.** The shelf-refresh fix (`45751be`) and continuous progress recording already close this loop. The remaining friction is legibility (F2): resume metadata ("Resume 18:32", "76% watched") is set in 13–13.5 px secondary text.

### J3. Switch audio / subtitles mid-playback
Entry: watch view, row 2. Steps: find CC or audio control → tap → playback adjusts (CC instantly; audio restarts at the current position).
- **Friction F4 — one row doing three jobs.** Row 2 mixes captions (CC button, language select, ±0.5 s offset), stream choice (audio picker, quality), and diagnostics (state text, FPS, download speed) in a single wrapping flex row. On a narrower viewport it wraps into an unpredictable pile; the diagnostics compete for thumb space with controls. A passenger hunting for the subtitle offset while video plays must scan eight undifferentiated items.
- **Friction F5 — volume is a second-class citizen.** The volume slider is a 32 px-tall range with a default thumb and a vague "Sound" label, sitting opposite the transport row's 56 px Pause button. Volume is a primary in-playback control and looks like an afterthought.

### J4. Sign in once (YouTube QR, Jellyfin form)
Entry: sign-in card (YouTube) or connect panel (Jellyfin). Steps: scan QR / type code on phone, or type server + credentials once; sessions persist.
- **Friction: none found, and the failure mode is already fixed.** The hidden-card empty banner (browser test, 2026-12-14) is fixed and must not regress. The Jellyfin form's inputs are already 56 px; its labels and helper text were 14–14.5 px (see F2). The OAuth blocker (Google "Access blocked", no Advanced link) is an account-side step for Ian, not a UI defect.

### J5. Browse a series / detail page (Jellyfin)
Entry: any Jellyfin card → detail. Steps: read bio/cast → pick audio/subtitles → Play/Resume → episodes per season → More Like This.
- **Friction F6 — detail controls are the right shape, the wrong size.** The three-row grouping (play / options / toggles) from tonight's redesign is correct and is kept. But its buttons and selects are 52 px, labels 14 px, cast roles 13.5 px — the same floor violations as F1/F2, concentrated on the screen where the most decisions happen before playback.

### J6. Recover from failure
States inventoried (`fortify`): loading (skeletons), empty (no-results state with next action), error (named problem + detail), disabled (controls disabled until playback exists), offline/unreachable ("Jellyfin unreachable", "Could not reach the server"), first-use (sign-in card, connect panel), buffering (overlay), subtitle extraction ("Loading subtitles…").
- **Friction F7 — motion is not honoured.** The skeleton pulse and the 180 ms tab transition run regardless of `prefers-reduced-motion`. In a moving car, unneeded motion is not decoration, it is distraction. No reduced-motion handling existed anywhere in the CSS.

## 4. Evaluation of the current UI

(`evaluate`: heuristic evaluation + cognitive walkthrough of the code as shipped at `4d921e1`. Findings state what happens, why it matters, what it breaks, and the change. Positives are recorded so the rebuild protects them.)

**Protect — what is already right.**
- One app bar, one unified search, tab-accent system (`body[data-tab]`), focus ring and selection themed per tab.
- Two-row watch controls; grouped Jellyfin detail rows; drawn SVG icon set (no emoji stand-ins).
- Every state designed: skeletons, error text with cause, empty states with a next action, disabled controls, buffering overlay, "Loading subtitles…".
- `.authcard[hidden]{display:none}` — the empty-banner fix.
- Pause toggle, ±10 s skips, scrubber with buffered indicator, FPS + download speed.
- No hover-dependent interaction anywhere.

**Findings (severity-ordered).**

| # | Finding | Why it matters | Change |
|---|---------|---------------|--------|
| H1 | 9 control families below the 56 px target floor: chips 48, selects 48–52, tabs 52, back buttons 52, watch buttons 52, `btn-minor` 44, logo 44 | Missed taps in a moving car; the product's own rule, stated in `PRODUCT.md` and `DESIGN.md`, is violated on the first screen | Raise all to 56 px |
| H2 | Watch row 2 mixes captions, stream choice, and diagnostics in one wrapping row | Passenger must scan 8+ items mid-playback to find one adjustment; wrap order is viewport-dependent | Diagnostics move to their own status strip; row 2 becomes playback options only |
| H3 | Type below the system floor: card titles 15.5 px (floor 17), secondary text 13–14.5 px in 10+ places, safety line 13 px | Choice text is the hardest to read at arm's length; the safety line — the one sentence that must be read — is the smallest text in the app | Card titles 17 px; body 16 px; secondary metadata 14 px minimum; safety 14 px |
| M1 | CSS drift: `--border` duplicates `--line`; placeholder defined twice (`#888` overrides the token); `.jfpanel input:focus` and `.pcard` width defined twice; `#3d3d3d`, `#1c1c1c`, `#1f1f1f` off-token | Drift is how the hidden-card bug shipped; every duplicate is a future silent override | Consolidate to `--line`; delete duplicate rules; re-token the three off-token colours |
| M2 | No `prefers-reduced-motion` handling | Skeleton pulse + tab transition animate for users who asked for less motion; in a car, motion is distraction | Media query disables both |
| M3 | Volume slider 32 px tall, default thumb, labelled "Sound" | A primary in-playback control is harder to grab than the Pause button next to it; label names a noun, not the action | 40 px slider, label "Volume" |
| M4 | Seek row: 14 px times, 36 px range, tight padding | The scrubber is the most-used in-playback control and the thinnest target in the player | 48 px range, 15 px times, roomier padding |
| L1 | Back buttons use the unicode arrow `&#8592;` as an icon | Impeccable craft floor: no unicode glyphs standing in for icons; the icon set is otherwise drawn SVG | Drawn SVG chevron in all three back buttons |
| L2 | Search input has no accessible label (placeholder + button aria-label only) | Screen-reader and autofill context; cheap to fix, no visual change | `aria-label="Search"` on `#q` |

**Deliberately not changed.**
- The dark Operate world, tokens, radii, and the single 180 ms tab motion moment: they are the committed identity, and the overhaul restores compliance with them rather than redecorating.
- Layout structure (one app bar, toolbar + grid, two-row watch controls, three-row detail controls): the structure is right; the sizes and grouping inside it were not.
- Horizontal shelf scrolling (Continue Watching / Next Up / More Like This): standard for media apps, and the alternative (vertical lists) would push resume further down the page.
- The safety line's wording: it is a requirement, not copy to polish.

## 5. Decisions and reasons

Each decision names the skill that drove it. (`articulate` / `specify`: the reason sits beside the work, here and in code comments where the change is non-obvious.)

1. **Raise every interactive control to 56 px** — chips, selects, tab segments, back buttons, watch buttons, `btn-minor`, logo hit area. *Reason:* the product's own target floor exists because a passenger taps in a moving car; a 48 px chip is a missed tap, not a design choice. *Skills:* `include` (motor precision, situational impairment), `evaluate` H1, Impeccable Operate (precision as ambition).
2. **Restore the type scale to `DESIGN.md`'s floors** — card titles 17 px, body 16 px, secondary metadata 14 px minimum, safety line 14 px. *Reason:* the title is what a passenger reads to choose; making it the smallest text on the card inverts the hierarchy. 14 px is a documented exception for metadata only, kept legible by the 7:1 `--sub` contrast. *Skills:* `evaluate` H3, `include` (readability at distance), `wireframe` (hierarchy by size before styling).
3. **Split the watch controls into three rows by job: transport / playback options / status.** Diagnostics (state, FPS, download speed) leave row 2 for a dedicated status strip below the controls. *Reason:* one row per job means a passenger can find the subtitle offset without scanning diagnostics, and the wrap order stops depending on viewport width. Diagnostics stay visible — they diagnose real stalls — but subordinate, as text, not as controls. *Skills:* `journey` F4, `blueprint` (one job per zone), Impeccable Operate (scanability).
4. **Make the scrubber and volume unmissable** — seek range 48 px tall, times 15 px, roomier seek row; volume range 40 px, label "Volume". *Reason:* seek and volume are the two most-touched controls during playback; they were the thinnest targets in the player. "Volume" names the action; "Sound" names a noun. *Skills:* `journey` F5, `evaluate` M3/M4, `articulate` (specific action labels).
5. **Consolidate the CSS tokens and delete duplicate rules** — `--border` removed in favour of `--line`; placeholder keeps the token value; duplicate `:focus`/`.pcard` rules deleted; `#3d3d3d` → surface + full border, `#1c1c1c`/`#1f1f1f` → surface tokens. *Reason:* the hidden-auth-card bug was a duplicate-rule override; a single source of truth per value is what prevents the next one. *Skills:* `evaluate` M1, Impeccable craft floor (states, browser surfaces), `fortify` (failure prevention).
6. **No `DESIGN.md` change to tokens or mode.** *Reason:* the overhaul brings the code back into compliance with the system `DESIGN.md` already prescribes (56 px targets, 17 px card titles, always dark, one motion moment). There is no durable system evolution to record — except one addition: honour `prefers-reduced-motion` (skeleton pulse and tab transition off), added to `DESIGN.md` in the same commit as a one-line rules addition, because it is a standing rule for all future motion, not a one-off fix. *Skills:* Impeccable (inherit the established world; no `DESIGN.md` change unless a durable system change is approved), `include`.
7. **Honour `prefers-reduced-motion`.** *Reason:* in a moving car, unneeded motion is distraction, and the user has already asked the platform for less of it. *Skills:* `include`, `fortify`.
8. **Drawn chevron for all three Back buttons; `aria-label` on the search input.** *Reason:* the icon set is otherwise one drawn SVG style; a unicode arrow breaks it. The search label costs nothing and gives the input a name outside its placeholder. *Skills:* Impeccable craft floor (no unicode glyphs as icons), `include` (labels, state communication).
9. **Keep the safety line, its wording, and its position; keep the tab bar hidden during watch.** *Reason:* the line is a design requirement, not a disclaimer, and hiding the tab bar during playback removes a distraction and a driver-tempting affordance at exactly the moment attention should be on the road or the video — never on navigation. *Skills:* `fortify` (driver-distraction ethics), `strategize` (non-goal: not driver-operated).
10. **Keep every element ID and JS function.** The overhaul is CSS + markup structure only; no JS logic changes. The status strip move is markup-only (IDs `npState`/`npFps`/`npSpeed` unchanged, no JS references the row structure). *Reason:* the client is one large IIFE; a renamed ID breaks the app silently. *Skill:* `specify` (package the change so the next builder can follow it without re-deriving it).

## 6. What was deliberately left unchanged, and why

- **Server, player engine, `/probe/`, access gate:** out of scope; the UI overhaul must not risk playback.
- **Unified search, Pause toggle, removed Stop/Resume:** standing decisions from tonight, kept.
- **Dark Operate world, tokens, radii:** committed identity; the work was restoring compliance, not redecorating.
- **Screen structure and navigation:** app bar → toolbar → grid; watch → back; detail → back-to-detail. The journeys map cleanly onto it; the friction was inside the rows, not between the screens.
- **Shelf horizontal scrolling, card grid, hero/detail layout:** correct shapes, wrong sizes — sized, not restructured.
- **All copy except "Sound" → "Volume":** the product's language is already plain; only the one label misnamed its action.
- **The hidden-auth-card fix:** untouched and re-verified by the ID audit (`.authcard[hidden]{display:none}` still present, no rule overrides it).

## 7. How success would be measured

(`measure`: Goal–Signal–Metric chains. No engagement metrics — this product must not optimize for time spent browsing. Guardrails included.)

| Goal | Signal | Metric / check |
|---|---|---|
| Find something in seconds | Time from app open to playback start, in real use | Ian reports "tap → playing" feels instant; trending/search render without a second thought |
| Resume without thinking | Continue Watching shows the just-watched title; thumbnail progress matches memory | The 2026-12-10 shelf-refresh behaviour holds; no "where did my show go" reports |
| Adjust mid-playback without hunting | CC/audio/quality found on first look | Ian finds the subtitle offset or audio picker without asking where it went; no mis-taps reported |
| Glanceable at arm's length | Titles, times, and status readable without leaning in | No squint/lean complaints; titles readable in the browser screenshots at shipped width |
| No missed taps in motion | Touch targets hit first time | No "I tapped X and got Y" reports |
| No driver temptation | Tab bar stays hidden during watch; safety line visible on every browse screen | Verified in the browser check; no new navigation affordance appears during playback |
| No regressions | All pre-existing features still work | `node --check`, DOM-stub boot, ID audit, and browser check all pass (see Verification below) |

**Guardrails / counter-metrics:** browsing time should *fall*, not rise — if Ian spends longer choosing, the hierarchy failed. No new controls may appear without a named job. Any future motion must pass the reduced-motion check.

## Verification

- `node --check` on the extracted client `<script>`: PASS (see commit message / report).
- DOM-stub boot harness (script loads; tab switch updates placeholder; core views render): PASS.
- ID audit: every `$('…')` resolves; zero references to removed elements; `.authcard[hidden]` rule intact.
- Browser check (pending — parent-run; a generic subagent cannot launch browser tasks): served from the `~/workspace/jf10min/app` test copy via Pinggy tunnel. Checks: home renders on both tabs, unified search on both tabs, Jellyfin detail opens, playback starts, no overlap/cut-off/empty-banner defects. Test copy already updated from the repo and serving the new client (HTTP 200, new markup confirmed).
- Not pushed, not deployed. Local commits only.
