/**
 * The facilitator's `POST /sponsor/build` (services/facilitator/API.md): a sponsor-first
 * transaction for Browser Wallet `sendSponsoredTransaction`, for allow-listed bureau entrypoints.
 * The returned transaction is checked against what was asked by lib/sponsored.ts before any wallet
 * sees it.
 */
import { z } from 'zod';
import { type FetchFn, joinUrl, requestJson } from '../lib/http.js';
import { accountAddress, decimal, hexUpTo } from '../lib/schemas.js';

export type BuildEntrypoint = 'openLine' | 'registerSeller' | 'closeLine';

export interface SponsorBuildRequest {
  readonly sender: string;
  readonly contract: { readonly index: string; readonly subindex: string };
  readonly entrypoint: BuildEntrypoint;
  /** Lowercase hex of the codec-encoded parameter. */
  readonly parameter: string;
}

export const sponsorBuildResultSchema = z.object({
  sponsoredTransaction: z.unknown(),
  transaction: hexUpTo(8192),
  expiry: z.number().int().nonnegative(),
  nonce: decimal(20),
  energy: decimal(20),
  sponsor: accountAddress,
});
export type SponsorBuildResult = z.infer<typeof sponsorBuildResultSchema>;

export interface FacilitatorClient {
  sponsorBuild(request: SponsorBuildRequest): Promise<SponsorBuildResult>;
}

export function httpFacilitatorClient(baseUrl: string, fetchFn: FetchFn = (i, init) => fetch(i, init)): FacilitatorClient {
  return {
    sponsorBuild: (request) =>
      requestJson(fetchFn, joinUrl(baseUrl, '/sponsor/build'), sponsorBuildResultSchema, { method: 'POST', body: request, timeoutMs: 60_000 }),
  };
}
