/**
 * Closing a line from the owner's wallet (`tab_bureau.closeLine`, owner only): the facilitator
 * builds the sponsored transaction (`POST /sponsor/build`, which allows closeLine only for the
 * line's owner), the build is checked byte for byte against the request, and the wallet signs and
 * sends it. The line is then Closed: `check_spend` answers `LINE_NOT_ACTIVE`, so every seller's
 * tab-gate refuses new vouchers on it; its open tabs still settle what was used.
 */
import { type ContractAddress, encodeCloseLineParams, toHex } from '@opentab/codec';
import type { FacilitatorClient } from '../api/facilitator.js';
import type { WalletPort } from '../wallet/port.js';
import type { SponsoredSummary } from './sponsored.js';
import { sponsoredCall, type SponsoredCallResult } from './sponsoredCall.js';

export interface CloseLineInput {
  readonly lineId: bigint;
  readonly bureau: ContractAddress;
  /** The line's owner (base58), the wallet account that signs. */
  readonly sender: string;
  readonly nowMs: number;
  readonly onBuilt?: (summary: SponsoredSummary) => void;
}

/** The exact `closeLine` parameter bytes (hex): the line id as a little-endian u64. */
export function closeLineParameterHex(lineId: bigint): string {
  return toHex(encodeCloseLineParams(lineId));
}

/** `tab_bureau.closeLine` as a sponsored transaction signed in the owner's wallet. */
export function closeLine(ports: { readonly facilitator: FacilitatorClient; readonly wallet: WalletPort }, input: CloseLineInput): Promise<SponsoredCallResult> {
  return sponsoredCall(ports, {
    sender: input.sender,
    bureau: input.bureau,
    entrypoint: 'closeLine',
    parameterHex: closeLineParameterHex(input.lineId),
    nowSeconds: Math.floor(input.nowMs / 1000),
    ...(input.onBuilt === undefined ? {} : { onBuilt: input.onBuilt }),
  });
}
