# The OpenTab brand

OpenTab is a bar tab for AI agents. The brand comes from that world, a hotel bar after dark: thermal
receipt paper, ink, the backbar at night, and one accent, the red of the rubber stamp that marks a
tab settled. Modern comes from restraint; timeless comes from the bar.

The web app is the reference implementation: tokens in `apps/web/src/styles/tokens.css` and the
marks in `apps/web/src/brand/Brand.tsx`. The app has no public brand page.

## Marks

- **The slip.** A tab slip with a three-tooth torn bottom, two printed lines, and the settle stamp, a
  ring with a tick, overlapping its lower right edge. Below 32 px the second line is dropped; the
  stamp stays. Files: `mark-on-paper.svg`, `mark-on-night.svg`, `mark-mono-ink.svg`,
  `mark-mono-paper.svg`.
- **The wordmark.** "Open*Tab*" in Bodoni Moda (optical size 96, weight 500), "Tab" in its italic,
  outlined. Never retype it; give it the height of its cap O as clear space. Files:
  `wordmark-ink.svg`, `wordmark-paper.svg`.
- **The lockup.** The slip and the wordmark side by side: `lockup-on-paper.svg` / `.png`,
  `lockup-on-night.svg` / `.png`.
- **Icons.** `favicon.svg` (the slip on a night tile), `favicon-32.png`, `apple-touch-icon.png`,
  `brand/icon-192.png`, `brand/icon-512.png`, and `manifest.webmanifest` (served).
- **Link preview.** `brand/og-image.png` (1200 × 630, served): a tab of twenty paid calls, stamped
  SETTLED · 1 TX, beside the line "A bar tab for AI agents."

The marks, wordmarks, lockups and source SVGs are in `docs/brand/assets/`, not served by the app.
The app serves only what it uses itself: `favicon.svg`, `favicon-32.png`, `apple-touch-icon.png`,
`brand/icon-192.png`, `brand/icon-512.png` and `brand/og-image.png` (under `apps/web/public/`).

## Palette

Near-monochrome, with one decisive accent. The light theme is paper; the dark theme is night.

| Name | Hex | Role | Contrast |
|---|---|---|---|
| Night | `#100E0C` | the backbar: the dark ground and the landing stage | — |
| Paper | `#F3EEE4` | thermal paper: the light ground and every receipt | 16.7:1 on Night |
| Ink | `#1B1815` | text on paper; primary buttons in the light theme | 15.3:1 on Paper |
| Smoke | `#9A9187` (night) / `#6A6259` (paper) | quiet text | 6.2:1 / 5.2:1 |
| Stamp | `#E8553B` (night) / `#B8321E` (paper) | the stamp, focus rings, link rules | 5.3:1 / 5.2:1 |

The stamp is never a primary button: in an app with consent and close-line actions, a red button
reads as destructive. Primary buttons are solid ink on paper, solid paper at night. Status colours
(ok, warn, bad) are warm and distinct from the stamp; "bad" is a deeper crimson and always comes with
a background and words.

## Type

All three faces are SIL Open Font License fonts, served by the app (`apps/web/public/fonts/`, Latin
subsets, licenses in `fonts/licenses/`).

- **Display: Bodoni Moda** (variable weight and optical size, with its italic), from the lineage of
  cocktail menus and hotel bar cards. Headlines and the wordmark only. The noun in a display line
  takes the italic: a bar *tab*, AI *agents*.
- **Body: Schibsted Grotesk** (variable weight): a warm news-and-ledger grotesk that stays clear in
  dense tables.
- **Utility: Departure Mono**, the thermal-printer face, for receipts, labels, amounts and counters.
  It is drawn on an 11 px grid: use 11 or 22 px. Long hashes and code stay in the system monospace.

Scale: hero `clamp(2.75rem, 7vw, 8rem)` at line height 0.93; page titles `clamp(2rem, 4vw, 3.25rem)`;
section titles `clamp(1.5rem, 2.4vw, 2.1rem)`; body `clamp(1rem, …, 1.125rem)` at 1.6; labels 11 px,
upper case, +0.08em.

## Layout

A 12-column grid that the landing breaks on purpose: the tab hangs in the left columns, the copy sits
in the right columns like a menu card. Elsewhere: hairlines and dotted leaders instead of boxes,
square corners (4 px), and generous space. Facts read like receipt lines (label, dotted leader,
value); labels are rubber stamps.

## Motion

- **One scene.** The landing's tab printing as you scroll (one paid call per step, the counter of
  chain transactions holding at 0, then the tear and the stamp) is the only choreographed scene.
- **Expressive out** `cubic-bezier(0.16, 1, 0.3, 1)` for reveals (0.6–1.0 s); in-out
  `cubic-bezier(0.65, 0, 0.35, 1)` for toggles.
- **A till key.** Buttons press 1 px down and 1.5% smaller for 160 ms.
- **The stamp** lands a little big and leaning, then settles. Only for outcomes that happened: a tab
  settled, a live run verified.
- **Page changes.** The old page lifts 8 px and fades; the new one rises 12 px into place (View
  Transitions, where the browser has them).
- Transform and opacity only. With reduced motion, the scene is shown whole and stamped, and every
  transition is instant.

## Words

The app says only what it checks. The landing's tab prints the figures of Scout's latest live run,
labelled with its date, or example figures labelled as an example. Write from the reader's side, in
plain verbs and sentence case.

## Making the assets

`scripts/brand/build_assets.py` writes every SVG and the wordmark's path data
(`apps/web/src/brand/wordmark.ts`) from static instances of the fonts; `scripts/brand/rasterize.mjs`
renders the PNGs with `@resvg/resvg-js`. Both files say how to make the font instances.
