#!/usr/bin/env node
// The PNGs of the OpenTab brand assets, rendered from the SVGs build_assets.py writes:
//   node scripts/brand/rasterize.mjs --fonts <dir>   (needs @resvg/resvg-js; e.g. `npx -p @resvg/resvg-js@2 node …`)
// <dir> holds the static font instances listed in build_assets.py.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(process.env.RESVG_FROM ? join(process.env.RESVG_FROM, 'x.js') : import.meta.url);
const { Resvg } = require('@resvg/resvg-js');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pub = join(root, 'apps', 'web', 'public');
const brand = join(root, 'docs', 'brand', 'assets');
const served = join(pub, 'brand');
const fontsDir = process.argv[process.argv.indexOf('--fonts') + 1];
if (!fontsDir || process.argv.indexOf('--fonts') < 0) throw new Error('usage: rasterize.mjs --fonts <dir>');
const fontFiles = readdirSync(fontsDir).filter((f) => /\.(ttf|otf)$/.test(f)).map((f) => join(fontsDir, f));

function render(svgPath, outPath, width) {
  const r = new Resvg(readFileSync(svgPath), {
    fitTo: { mode: 'width', value: width },
    font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Schibsted Grotesk' },
  });
  const png = r.render().asPng();
  writeFileSync(outPath, png);
  console.log(`wrote ${outPath.slice(root.length + 1)} (${png.length} B)`);
}

render(join(brand, 'og-image.svg'), join(served, 'og-image.png'), 1200);
render(join(brand, 'app-icon.svg'), join(pub, 'apple-touch-icon.png'), 180);
render(join(brand, 'app-icon.svg'), join(served, 'icon-192.png'), 192);
render(join(brand, 'app-icon.svg'), join(served, 'icon-512.png'), 512);
render(join(pub, 'favicon.svg'), join(pub, 'favicon-32.png'), 32);
render(join(brand, 'lockup-on-paper.svg'), join(brand, 'lockup-on-paper.png'), 1200);
render(join(brand, 'lockup-on-night.svg'), join(brand, 'lockup-on-night.png'), 1200);
