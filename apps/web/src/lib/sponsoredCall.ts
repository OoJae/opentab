/**
 * One sponsored bureau call from the owner's wallet: build it at the facilitator, check the build
 * against the request, then let the wallet sign and send it.
 */
import type { ContractAddress } from '@opentab/codec';
import type { BuildEntrypoint, FacilitatorClient } from '../api/facilitator.js';
import { WalletError, type WalletPort } from '../wallet/port.js';
import { checkSponsoredTransaction, type SponsoredSummary } from './sponsored.js';

export interface SponsoredCallInput {
  readonly sender: string;
  readonly bureau: ContractAddress;
  readonly entrypoint: BuildEntrypoint;
  readonly parameterHex: string;
  readonly nowSeconds: number;
  /** Called after the build checked out, just before the wallet prompt. */
  readonly onBuilt?: (summary: SponsoredSummary) => void;
}

export interface SponsoredCallResult {
  readonly txHash: string;
  readonly summary: SponsoredSummary;
}

/** Normalizes and checks a transaction hash returned by the wallet. */
export function walletTxHash(value: unknown): string {
  const hash = typeof value === 'string' ? value.toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new WalletError('failed', 'The wallet did not return a transaction hash.');
  return hash;
}

export async function sponsoredCall(
  ports: { readonly facilitator: FacilitatorClient; readonly wallet: WalletPort },
  input: SponsoredCallInput,
): Promise<SponsoredCallResult> {
  const build = await ports.facilitator.sponsorBuild({
    sender: input.sender,
    contract: { index: input.bureau.index.toString(), subindex: input.bureau.subindex.toString() },
    entrypoint: input.entrypoint,
    parameter: input.parameterHex,
  });
  const summary = checkSponsoredTransaction(build.sponsoredTransaction, {
    sender: input.sender,
    sponsor: build.sponsor,
    bureau: input.bureau,
    entrypoint: input.entrypoint,
    parameterHex: input.parameterHex,
    nowSeconds: input.nowSeconds,
  });
  input.onBuilt?.(summary);
  const txHash = walletTxHash(await ports.wallet.sendSponsored(input.sender, build.sponsoredTransaction));
  return { txHash, summary };
}
