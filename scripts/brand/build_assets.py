#!/usr/bin/env python3
"""
OpenTab brand assets: the slip mark, the outlined wordmark, the lockup, the app icon and the social
image, written as SVG to docs/brand/assets/ (the favicon goes to apps/web/public/, which the app
serves), plus the wordmark's path data as a TypeScript module for the header
(apps/web/src/brand/wordmark.ts).

Inputs are static instances of the OFL fonts the web app self-hosts (docs/brand/README.md):

    python3 -m fontTools.varLib.instancer BodoniModa[opsz,wght].ttf wght=500 opsz=96 -o BodoniModa-Display.ttf
    python3 -m fontTools.varLib.instancer BodoniModa-Italic[opsz,wght].ttf wght=500 opsz=96 -o BodoniModa-DisplayItalic.ttf
    python3 -m fontTools.varLib.instancer SchibstedGrotesk[wght].ttf wght=400 -o SchibstedGrotesk-Regular.ttf
    python3 -m fontTools.varLib.instancer SchibstedGrotesk[wght].ttf wght=600 -o SchibstedGrotesk-SemiBold.ttf
    (and DepartureMono-Regular.otf from the departure-mono release)

    python3 scripts/brand/build_assets.py --fonts <dir with the files above>
    node scripts/brand/rasterize.mjs --fonts <same dir>     # the PNGs, with @resvg/resvg-js

Requires fontTools (pip install fonttools).
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = ROOT / "apps" / "web" / "public"
BRAND = ROOT / "docs" / "brand" / "assets"
TS_OUT = ROOT / "apps" / "web" / "src" / "brand" / "wordmark.ts"

# The palette (docs/brand/README.md).
NIGHT = "#100E0C"
PAPER = "#F3EEE4"
INK = "#1B1815"
STAMP_BRIGHT = "#E8553B"
STAMP_DEEP = "#B8321E"
SMOKE_DARK = "#9A9187"


def fmt(v: float) -> str:
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


# ---------------------------------------------------------------------------------------------
# The wordmark: "Open" in Bodoni Moda (opsz 96, wght 500), "Tab" in its italic, outlined.
# ---------------------------------------------------------------------------------------------


def glyph_path(font: TTFont, char: str, x: float, baseline: float, scale: float) -> tuple[str, float]:
    gs = font.getGlyphSet()
    name = font.getBestCmap()[ord(char)]
    pen = SVGPathPen(gs, ntos=fmt)
    gs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, baseline)))
    return pen.getCommands(), gs[name].width * scale


def wordmark(fonts: Path, size: float = 100.0) -> tuple[str, float, float, float]:
    """Returns (path d, width, height, baseline) for the wordmark at `size` px per em."""
    roman = TTFont(fonts / "BodoniModa-Display.ttf")
    italic = TTFont(fonts / "BodoniModa-DisplayItalic.ttf")
    upm = roman["head"].unitsPerEm
    scale = size / upm
    ascent = roman["hhea"].ascent * scale
    tracking = -0.018 * size
    # Optical spacing by hand: the italic T tucks under the n's shoulder less than a roman would.
    pair = {("O", "p"): -0.004, ("p", "e"): 0.0, ("e", "n"): 0.0, ("n", "T"): 0.02, ("T", "a"): -0.05, ("a", "b"): 0.0}
    parts: list[str] = []
    x = 0.0
    prev = None
    for ch, font in [("O", roman), ("p", roman), ("e", roman), ("n", roman), ("T", italic), ("a", italic), ("b", italic)]:
        if prev is not None:
            x += tracking + pair.get((prev, ch), 0.0) * size
        d, adv = glyph_path(font, ch, x, ascent, scale)
        parts.append(d)
        x += adv
        prev = ch
    # Tight vertical box: cap height to descender of the p.
    descent = abs(roman["hhea"].descent) * scale
    return " ".join(parts), x, ascent + descent, ascent


# ---------------------------------------------------------------------------------------------
# The mark: the slip. A tab slip with a three-tooth torn bottom, two printed lines, and the
# settle stamp, a ring overlapping its lower right edge. Drawn on a 64-unit grid.
# ---------------------------------------------------------------------------------------------

SLIP = "M19 8.5 Q16 8.5 16 11.5 L16 50 L21.33 55.5 L26.67 50 L32 55.5 L37.33 50 L42.67 55.5 L48 50 L48 11.5 Q48 8.5 45 8.5 Z"


def mark_body(slip: str, lines: str | None, stamp: str, *, lines_detail: bool = True) -> str:
    out = [f'<path d="{SLIP}" fill="{slip}"/>']
    if lines is not None:
        out.append(f'<path d="M22 19 H41" stroke="{lines}" stroke-width="3.2" stroke-linecap="round"/>')
        if lines_detail:
            out.append(f'<path d="M22 27 H33" stroke="{lines}" stroke-width="3.2" stroke-linecap="round"/>')
    out.append(f'<circle cx="42" cy="41" r="8.4" fill="none" stroke="{stamp}" stroke-width="3.4"/>')
    out.append(f'<path d="M38.6 41.2 L41 43.6 L45.6 38.6" fill="none" stroke="{stamp}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>')
    return "".join(out)


def svg(w: float, h: float, body: str, title: str, *, view: str | None = None) -> str:
    vb = view or f"0 0 {fmt(w)} {fmt(h)}"
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{fmt(w)}" height="{fmt(h)}" viewBox="{vb}" role="img" aria-label="{title}">'
        f"<title>{title}</title>{body}</svg>\n"
    )


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    print(f"wrote {path.relative_to(ROOT)} ({len(text)} B)")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fonts", required=True, type=Path)
    fonts: Path = ap.parse_args().fonts

    # Marks: for dark grounds (paper slip) and light grounds (ink slip), and single-colour versions.
    write(BRAND / "mark-on-night.svg", svg(64, 64, mark_body(PAPER, INK, STAMP_BRIGHT), "OpenTab"))
    write(BRAND / "mark-on-paper.svg", svg(64, 64, mark_body(INK, PAPER, STAMP_DEEP), "OpenTab"))
    write(BRAND / "mark-mono-ink.svg", svg(64, 64, mark_body(INK, PAPER, INK), "OpenTab"))
    write(BRAND / "mark-mono-paper.svg", svg(64, 64, mark_body(PAPER, NIGHT, PAPER), "OpenTab"))

    # Wordmark and lockup.
    d, ww, wh, base = wordmark(fonts, 100.0)
    pad = 4.0
    for name, color in [("ink", INK), ("paper", PAPER)]:
        write(BRAND / f"wordmark-{name}.svg", svg(ww + 2 * pad, wh + 2 * pad, f'<path transform="translate({fmt(pad)} {fmt(pad)})" fill="{color}" d="{d}"/>', "OpenTab"))
    mark_h = 104.0
    gap = 26.0
    s = mark_h / 64.0
    lock_w = mark_h * (40 / 64) + gap + ww  # the slip is 32 of 64 units wide: trim the empty sides
    mark_dx = -16 * s
    for name, slip, lines, stamp, word in [("on-paper", INK, PAPER, STAMP_DEEP, INK), ("on-night", PAPER, INK, STAMP_BRIGHT, PAPER)]:
        body = (
            f'<g transform="translate({fmt(mark_dx)} 0) scale({fmt(s)})">{mark_body(slip, lines, stamp)}</g>'
            f'<path transform="translate({fmt(mark_h * 40 / 64 + gap - 6)} {fmt((mark_h - wh) / 2 + 6)})" fill="{word}" d="{d}"/>'
        )
        write(BRAND / f"lockup-{name}.svg", svg(lock_w, mark_h, body, "OpenTab"))

    # The header's wordmark, as data for a React component that fills with currentColor.
    TS_OUT.parent.mkdir(parents=True, exist_ok=True)
    TS_OUT.write_text(
        "// Generated by scripts/brand/build_assets.py: the OpenTab wordmark (Bodoni Moda, \"Tab\" in italic), outlined.\n"
        f"export const WORDMARK_VIEWBOX = '0 0 {fmt(ww)} {fmt(wh)}';\n"
        f"export const WORDMARK_PATH =\n  '{d}';\n"
    )
    print(f"wrote {TS_OUT.relative_to(ROOT)}")

    # Favicon: the slip on a night tile, the second printed line dropped for small sizes.
    fav = f'<rect width="64" height="64" rx="14" fill="{NIGHT}"/>' + mark_body(PAPER, INK, STAMP_BRIGHT, lines_detail=False)
    write(PUBLIC / "favicon.svg", svg(64, 64, fav, "OpenTab"))
    # App icon (full bleed; platforms round it).
    icon = f'<rect width="64" height="64" fill="{NIGHT}"/><g transform="translate(6.4 6.4) scale(0.8)">' + mark_body(PAPER, INK, STAMP_BRIGHT) + "</g>"
    write(BRAND / "app-icon.svg", svg(64, 64, icon, "OpenTab"))

    # Social image, 1200x630: the tab as it reads at the end of a cycle, and the line.
    rows = [("01", "GET /v1/agents"), ("02", "GET /v1/agents"), ("03", "GET /v1/agents"), ("…", ""), ("20", "GET /v1/agents")]
    lines = []
    y = 196
    for n, req in rows:
        if n == "…":
            lines.append(f'<text x="96" y="{y}" class="m">· · ·</text>')
        else:
            lines.append(f'<text x="96" y="{y}" class="m">{n} {req}</text><text x="424" y="{y}" class="m" text-anchor="end">0.005</text>')
        y += 40
    og = f"""
<defs>
  <linearGradient id="wash" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1A1613"/><stop offset="1" stop-color="{NIGHT}"/></linearGradient>
  <style>
    .m {{ font-family: 'Departure Mono'; font-size: 20px; fill: {INK}; }}
    .h {{ font-family: 'Bodoni Moda'; font-size: 92px; fill: {PAPER}; letter-spacing: -1.8px; }}
    .hi {{ font-family: 'Bodoni Moda'; font-style: italic; font-size: 92px; fill: {PAPER}; letter-spacing: -1.8px; }}
    .b {{ font-family: 'Schibsted Grotesk'; font-size: 25px; fill: {SMOKE_DARK}; }}
    .s {{ font-family: 'Departure Mono'; font-size: 26px; fill: {STAMP_BRIGHT}; letter-spacing: 1px; }}
    .u {{ font-family: 'Departure Mono'; font-size: 20px; fill: {SMOKE_DARK}; letter-spacing: 1.6px; }}
  </style>
</defs>
<rect width="1200" height="630" fill="url(#wash)"/>
<g transform="rotate(-3 260 330)">
  <path d="M64 60 H456 V520 L423.3 548 L390.7 520 L358 548 L325.3 520 L292.7 548 L260 520 L227.3 548 L194.7 520 L162 548 L129.3 520 L96.7 548 L64 520 Z" fill="{PAPER}"/>
  <text x="96" y="112" class="m">OPENTAB · TAB 33</text><text x="424" y="112" class="m" text-anchor="end">CCD</text>
  <path d="M96 132 H424" stroke="{INK}" stroke-width="2" stroke-dasharray="2 6"/>
  {''.join(lines)}
  <path d="M96 404 H424" stroke="{INK}" stroke-width="2" stroke-dasharray="2 6"/>
  <text x="96" y="446" class="m">20 CALLS</text><text x="424" y="446" class="m" text-anchor="end">0.100</text>
  <text x="96" y="482" class="m">CHAIN TRANSACTIONS</text><text x="424" y="482" class="m" text-anchor="end">0</text>
  <g transform="rotate(-8 300 330)" opacity="0.92">
    <rect x="150" y="288" width="292" height="74" rx="6" fill="none" stroke="{STAMP_BRIGHT}" stroke-width="5"/>
    <rect x="158" y="296" width="276" height="58" rx="3" fill="none" stroke="{STAMP_BRIGHT}" stroke-width="1.5"/>
    <text x="296" y="335" class="s" text-anchor="middle">SETTLED · 1 TX</text>
  </g>
</g>
<text x="560" y="250" class="h">A bar tab</text>
<text x="560" y="350"><tspan class="h">for AI </tspan><tspan class="hi">agents.</tspan></text>
<text x="562" y="430" class="b">Your verified ID opens the tab. Your agent runs it.</text>
<text x="562" y="560" class="u">APP.USEOPENTAB.COM · CONCORDIUM TESTNET</text>
"""
    write(BRAND / "og-image.svg", svg(1200, 630, og, "OpenTab: a bar tab for AI agents"))


if __name__ == "__main__":
    os.chdir(ROOT)
    main()
