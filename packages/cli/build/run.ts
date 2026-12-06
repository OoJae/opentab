/**
 * `pnpm --dir packages/cli build`: writes dist/bin.js and dist/chunks/ (see build.ts).
 *
 * `--pack` (the `prepack` script, so every tarball is built from the current source) also writes
 * npm-shrinkwrap.json from pnpm-lock.yaml and puts the packed package.json, without devDependencies
 * and scripts, in place of the development one; `--unpack` (the `postpack` script) puts the
 * development one back. Every run first puts back a development package.json that a pack that
 * stopped half-way left aside.
 *
 * `--publish` (the `prepublishOnly` script) additionally refuses to publish with anything but pnpm:
 * `pnpm publish` applies `publishConfig.exports` (the development `exports` point at TypeScript
 * source that is not in the tarball), reads package.json again after `prepack`, and runs `postpack`;
 * `npm publish` in this directory would do none of that. It also refuses a CHANGELOG.md whose entry
 * for this version has no release date (`## 0.1.1 (unreleased)`).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildCli, changelogRefusal, PACKAGE_DIR, preparePack, publishRefusal, readManifest, restorePack, SHRINKWRAP_FILE } from './build.js';

const args = process.argv.slice(2);
const MODES = ['--publish', '--pack', '--unpack'];
if (args.length > 1 || args.some((a) => !MODES.includes(a))) {
  process.stderr.write('usage: tsx build/run.ts [--publish | --pack | --unpack]\n');
  process.exit(2);
}
const mode = args[0];

if (restorePack()) process.stderr.write('opentab build: put back the development package.json that an unfinished pack left as package.json.dev\n');
if (mode === '--unpack') process.exit(0);

const refusal =
  mode === '--publish' ? (publishRefusal(process.env.npm_config_user_agent) ?? changelogRefusal(readFileSync(path.join(PACKAGE_DIR, 'CHANGELOG.md'), 'utf8'), readManifest().version)) : null;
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
  if (mode === '--pack') {
    const { shrinkwrap } = preparePack();
    process.stdout.write(`${SHRINKWRAP_FILE}: ${Object.keys(shrinkwrap.packages).length - 1} packages from pnpm-lock.yaml; package.json packed without devDependencies and scripts (postpack restores it)\n`);
  }
} catch (err) {
  restorePack();
  process.stderr.write(`opentab build: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
