/** `/brand`: the OpenTab brand as it is used in this app: marks, palette, type, the stamp, motion, files. */
import { useState } from 'react';
import { Mark, Wordmark } from '../brand/Brand.js';
import { useTitle } from '../hooks.js';

const PALETTE: readonly { readonly name: string; readonly hex: string; readonly role: string; readonly tone: 'light' | 'dark' }[] = [
  { name: 'Night', hex: '#100E0C', role: 'The backbar. The dark theme’s ground and the landing stage.', tone: 'dark' },
  { name: 'Paper', hex: '#F3EEE4', role: 'Thermal paper. The light theme’s ground and every receipt. 16.7:1 on Night.', tone: 'light' },
  { name: 'Ink', hex: '#1B1815', role: 'Text on paper, 15.3:1. Primary buttons in the light theme.', tone: 'dark' },
  { name: 'Smoke', hex: '#9A9187', role: 'Quiet text at night (6.2:1); #6A6259 on paper (5.2:1).', tone: 'light' },
  { name: 'Stamp', hex: '#E8553B', role: 'The one accent: the SETTLED stamp, focus rings, link rules. #B8321E on paper.', tone: 'dark' },
];

const FILES: readonly (readonly [string, string])[] = [
  ['/brand/lockup-on-paper.svg', 'Lockup, for light grounds (SVG)'],
  ['/brand/lockup-on-night.svg', 'Lockup, for dark grounds (SVG)'],
  ['/brand/lockup-on-paper.png', 'Lockup, for light grounds (PNG, 1200 px)'],
  ['/brand/lockup-on-night.png', 'Lockup, for dark grounds (PNG, 1200 px)'],
  ['/brand/wordmark-ink.svg', 'Wordmark, ink (SVG)'],
  ['/brand/wordmark-paper.svg', 'Wordmark, paper (SVG)'],
  ['/brand/mark-on-paper.svg', 'The slip, for light grounds (SVG)'],
  ['/brand/mark-on-night.svg', 'The slip, for dark grounds (SVG)'],
  ['/brand/mark-mono-ink.svg', 'The slip, one colour, ink (SVG)'],
  ['/brand/mark-mono-paper.svg', 'The slip, one colour, paper (SVG)'],
  ['/brand/icon-512.png', 'App icon (PNG, 512 px)'],
  ['/brand/og-image.png', 'Link preview image (PNG, 1200 × 630)'],
];

const MOTION: readonly (readonly [string, string])[] = [
  ['One scene', 'The landing’s tab, printing as you scroll, is the only choreographed scene. Everything else reacts quietly.'],
  ['Expressive out', 'cubic-bezier(0.16, 1, 0.3, 1) for reveals, 0.6 to 1.0 s; cubic-bezier(0.65, 0, 0.35, 1) for toggles.'],
  ['A till key', 'Buttons press 1 px down and 1.5% smaller for 160 ms.'],
  ['The stamp', 'Success lands like a rubber stamp: a little big and leaning, then settled. Used for outcomes, never for decoration.'],
  ['Page changes', 'The old page lifts 8 px and fades; the new one rises 12 px into place.'],
  ['Calm on request', 'With reduced motion the scene is shown whole and stamped, and every transition is instant.'],
];

function Swatch({ name, hex, role, tone }: (typeof PALETTE)[number]) {
  return (
    <li className={`swatch swatch-${name.toLowerCase()}`} data-tone={tone}>
      <span className="swatch-chip" aria-hidden="true" />
      <span className="swatch-name">{name}</span>
      <code className="swatch-hex">{hex}</code>
      <span className="swatch-role">{role}</span>
    </li>
  );
}

export function BrandPage() {
  useTitle('Brand');
  const [stamped, setStamped] = useState(0);
  return (
    <div className="brand-page">
      <h1>The OpenTab brand</h1>
      <p className="lead">
        A hotel bar after dark: thermal paper, ink, the backbar at night, and one accent, the red of the stamp that marks a tab settled. These
        are the files and rules this app uses, for anyone who writes about OpenTab or builds on it.
      </p>

      <section aria-labelledby="marks-title">
        <h2 id="marks-title">Marks</h2>
        <div className="brand-stage">
          <div className="brand-tile brand-tile-paper">
            <img src="/brand/lockup-on-paper.svg" alt="The OpenTab lockup on paper" width="491" height="104" loading="lazy" />
          </div>
          <div className="brand-tile brand-tile-night">
            <img src="/brand/lockup-on-night.svg" alt="The OpenTab lockup at night" width="491" height="104" loading="lazy" />
          </div>
        </div>
        <div className="brand-row">
          <figure className="brand-figure">
            <Mark className="brand-figure-mark" />
            <figcaption>
              <strong>The slip.</strong> A tab slip with a torn bottom, two printed lines and the settle stamp. Below 32 px, the second line
              goes; the stamp stays.
            </figcaption>
          </figure>
          <figure className="brand-figure">
            <Wordmark className="brand-figure-wordmark" />
            <figcaption>
              <strong>The wordmark.</strong> Bodoni Moda at its display size, with <em>Tab</em> in the italic. Always outlined, never
              retyped; give it the height of its cap O as clear space.
            </figcaption>
          </figure>
        </div>
      </section>

      <section aria-labelledby="palette-title">
        <h2 id="palette-title">Palette</h2>
        <p className="muted">Near-monochrome, with one decisive accent. The light theme is paper, the dark theme is night.</p>
        <ul className="swatches">
          {PALETTE.map((p) => (
            <Swatch key={p.name} {...p} />
          ))}
        </ul>
      </section>

      <section aria-labelledby="type-title">
        <h2 id="type-title">Type</h2>
        <div className="type-specimens">
          <div className="type-specimen">
            <p className="utility muted">Display · Bodoni Moda</p>
            <p className="specimen-display">
              A bar tab for AI <em>agents</em>
            </p>
            <p className="muted small">Headlines and the wordmark only. The noun takes the italic.</p>
          </div>
          <div className="type-specimen">
            <p className="utility muted">Body · Schibsted Grotesk</p>
            <p className="specimen-body">
              The owner of an AI agent opens one line, once. The agent opens tabs itself, pays every call with a signed voucher, and settles
              each cycle in one transaction.
            </p>
          </div>
          <div className="type-specimen">
            <p className="utility muted">Utility · Departure Mono</p>
            <p className="specimen-utility">
              01 GET /v1/agents/1492 ✓ 0.005
              <br />
              20 CALLS · ON CHAIN PER CALL 0
            </p>
            <p className="muted small">Receipts, labels, amounts and counters. Drawn on an 11 px grid: use 11 or 22 px.</p>
          </div>
        </div>
      </section>

      <section aria-labelledby="stamp-title">
        <h2 id="stamp-title">The stamp</h2>
        <p className="muted">The only loud thing. It marks an outcome that happened: a tab settled, a run verified, a line opened.</p>
        <div className="stamp-demo">
          <span key={stamped} className="settled-stamp stamp-in">
            Settled · 1 tx
          </span>
          <button type="button" className="button button-secondary" onClick={() => setStamped((n) => n + 1)}>
            Stamp it again
          </button>
        </div>
      </section>

      <section aria-labelledby="motion-title">
        <h2 id="motion-title">Motion</h2>
        <dl className="facts">
          {MOTION.map(([term, text]) => (
            <div className="fact" key={term}>
              <dt>{term}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="files-title">
        <h2 id="files-title">Files</h2>
        <ul className="brand-files">
          {FILES.map(([href, text]) => (
            <li key={href}>
              <a href={href} download>
                {text}
              </a>
            </li>
          ))}
        </ul>
        <p className="muted small">
          The fonts are SIL Open Font License faces, served from this app. The marks are drawn from Bodoni Moda; the assets are generated by{' '}
          <code>scripts/brand/build_assets.py</code>, and the rules are in <code>docs/brand.md</code>.
        </p>
      </section>
    </div>
  );
}
