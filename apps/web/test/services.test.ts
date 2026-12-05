/**
 * The production wiring (services.tsx): the evidence bundle is fetched under the CLI's bundle limit
 * (16 MiB, MAX_BUNDLE_CHARS), the one the server lists and serves records under, not the 4 MiB
 * default of other documents. Nothing here reaches the network: `fetch` is stubbed.
 */
import { MAX_BUNDLE_BYTES } from '@useopentab/cli/bundle';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_BUNDLE_CHARS } from '../src/lib/bundle.js';
import { ApiError } from '../src/lib/http.js';
import { createServices } from '../src/services.js';
import { runtimeConfig } from './fakes.js';

afterEach(() => vi.unstubAllGlobals());

function serving(body: string): void {
  vi.stubGlobal('fetch', async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
}

describe('createServices: fetchEvidence', () => {
  it('shares the bundle limit with the server and the CLI', () => {
    expect(MAX_BUNDLE_CHARS).toBe(MAX_BUNDLE_BYTES);
    expect(MAX_BUNDLE_CHARS).toBe(16 * 1024 * 1024);
  });

  it('takes a record larger than 4 MiB', async () => {
    const body = 'x'.repeat(5 * 1024 * 1024);
    serving(body);
    expect((await createServices(runtimeConfig).fetchEvidence('/evidence/latest.json')).length).toBe(body.length);
  });

  it('refuses a record over the bundle limit', async () => {
    serving('x'.repeat(MAX_BUNDLE_CHARS + 1));
    const error = await createServices(runtimeConfig)
      .fetchEvidence('/evidence/latest.json')
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('too_large');
  });
});
