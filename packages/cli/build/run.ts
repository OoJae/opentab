/**
 * `pnpm --dir packages/cli build`: writes dist/bin.js and dist/chunks/ (see build.ts). Also the `prepack` script, so
 * every tarball is built from the current source.
 *
 * `--publish` (the `prepublishOnly` script) additionally refuses to publish with anything but pnpm:
 * `pnpm publish` applies `publishConfig.exports` (the development `exports` point at TypeScript
 * source that is not in the tarball) and rewrites `workspace:` ranges; `npm publish` in this
 * directory would do neither. It also refuses a CHANGELOG.md whose entry for this version has no
 * release date (`## 0.1.1 (unreleased)`).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildCli, changelogRefusal, PACKAGE_DIR, publishRefusal, readManifest } from './build.js';

const args = process.argv.slice(2);
if (args.some((a) => a !== '--publish')) {
  process.stderr.write('usage: tsx build/run.ts [--publish]\n');
  process.exit(2);
}
const refusal = args.includes('--publish')
  ? (publishRefusal(process.env.npm_config_user_agent) ?? changelogRefusal(readFileSync(path.join(PACKAGE_DIR, 'CHANGELOG.md'), 'utf8'), readManifest().version))
  : null;
if (refusal !== null) {
  process.stderr.write(`opentab build: ${refusal}\n`);
  process.exit(1);
}

try {
  const manifest = readManifest();
  const r = await buildCli({ outDir: path.join(PACKAGE_DIR, 'dist'), manifest });
  const kib = (n: number): string => (n / 1024).toFixed(1);
  process.stdout.write(
    `${manifest.name}@${manifest.version}: ${path.relative(PACKAGE_DIR, r.outFile)} (${kib(r.files[0]?.bytes ?? 0)} KiB) and ${r.files.length - 1} chunks (${kib(r.bytes)} KiB in all, ${r.inputs.length} source files bundled)\n` +
      `imports at runtime: ${r.externals.map((e) => `${e.name}@${e.version}`).join(', ')}\n`,
  );
} catch (err) {
  process.stderr.write(`opentab build: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
