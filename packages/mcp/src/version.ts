/**
 * This package's version, from its package.json: what `opentab-mcp` (bin.ts) announces over MCP.
 * The CLI's `opentab mcp` passes its own release instead. live.ts does not import this module, so
 * a bundle of the proxy carries no part of this manifest.
 */
import manifest from '../package.json' with { type: 'json' };

export const PROXY_VERSION: string = manifest.version;
