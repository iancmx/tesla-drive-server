# TeslaDrive — design system

Mode: **Operate**. The visitor completes a task on a car touchscreen.
Scanability, consistency and precision outrank expression. Dark
always, chosen from the use scene (night cabin, daylight glare).

## Tokens

- `--bg` #0b0b0f — app background
- `--surface` #16161d — cards, panels
- `--surface-2` #1f1f28 — raised controls, inputs
- `--line` #2b2b36 — full borders and dividers only
- `--text` #f4f4f6 — primary text (≈15:1 on bg)
- `--sub` #b9b9c4 — secondary text (≈7:1 on bg; tinted neutral, never
  pure gray on colored surfaces)
- `--accent-yt` #ff4e45 — YouTube context accent
- `--accent-jf` #8b7ff0 — Jellyfin context accent (solid; no gradient
  text anywhere)
- Radius: 14 px cards, 12 px controls, full-round chips and tab pill.
- Shadows: offset + soft blur only (0 10px 30px rgba(0,0,0,.45)).

## Type

System sans stack (the car browser's own). Scale: 15 px body floor,
17 px card titles, 20 px section headings, 28 px screen titles.
Tabular numerals for times and positions. No display face; weight
and size carry emphasis.

## Layout

- App bar: wordmark left, account/sign-in state right.
- Tab bar directly under it: one pill control, two segments
  (YouTube / Jellyfin), each with a drawn SVG icon + label; the
  active segment carries its context accent.
- Content: max-width 1200 px, 20 px gutters; section headings with
  generous space above, tight below.
- Browse grids: poster cards 16:9 (YouTube) or 2:3 posters
  (Jellyfin), title under the art, one meta line, watched/progress
  bar on the art's bottom edge where the source provides it.
- Watch view: full-bleed black, controls in one bottom cluster,
  every target ≥ 56 px.

## Rules

- Icons are inline SVG in one stroke style; no emoji or glyph
  stand-ins for icons.
- Full borders, never a one-sided accent bar. No glass/blur
  decoration. No gradient text.
- Every state designed: hover (where it exists), disabled, loading
  (skeleton blocks in surface color), error (names the problem and
  the recovery), empty (says what to do next).
- Selection color, focus ring (2 px accent outline, offset 2 px),
  and scrollbars are themed from the tokens.
- Motion: one authored moment — the tab content cross-fade/slide,
  180 ms ease-out. Nothing else animates by default. All motion
  (including the skeleton pulse and the tab transition) is disabled
  under `prefers-reduced-motion` — in a moving car, unneeded motion
  is distraction.
