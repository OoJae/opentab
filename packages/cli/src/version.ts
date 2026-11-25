/**
 * The CLI's package name and version, from this package's package.json. The published bundle
 * inlines these two fields when it is built (build/build.ts), so `opentab --version` reads no file
 * at run time and the bundle carries nothing else of the manifest.
 */
import manifest from '../package.json' with { type: 'json' };

export const NAME: string = manifest.name;
export const VERSION: string = manifest.version;
