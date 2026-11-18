/**
 * An in-process x402 facilitator as a `FacilitatorClient`, for a resource server that runs the
 * facilitator role itself (or for tests). `x402Facilitator.getSupported()` is synchronous; the
 * client interface wants a promise.
 */
import type { x402Facilitator } from '@x402/core/facilitator';
import type { FacilitatorClient } from '@x402/core/server';
import type { SupportedResponse } from '@x402/core/types';

export function localFacilitatorClient(facilitator: Pick<x402Facilitator, 'verify' | 'settle' | 'getSupported'>): FacilitatorClient {
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
  };
}
