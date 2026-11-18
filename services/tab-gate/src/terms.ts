/**
 * The seller terms document served at `GET /.well-known/ccd-tab/terms`. Its exact bytes are hashed
 * into every agreement's `terms_hash`, so the document is serialized once with JCS and served
 * byte for byte.
 */
import { type ContractAddress, jcs, sha256 } from '@opentab/codec';
import type { PriceRule } from './prices.js';

export const TERMS_PATH = '/.well-known/ccd-tab/terms';

export interface TermsInput {
  readonly network: string;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  readonly publicUrl: string;
  readonly prices: readonly PriceRule[];
  /** Free-text conditions the operator adds (optional). */
  readonly conditions?: string;
}

export interface TermsDocument {
  readonly bytes: Uint8Array;
  /** `H(terms document)`, the agreement's `terms_hash`. */
  readonly hash: Uint8Array;
}

/** Builds the canonical terms document for this seller. */
export function termsDocument(input: TermsInput): TermsDocument {
  const doc = {
    binding: 'ccd-tab/v1',
    network: input.network,
    bureau: { index: input.bureau.index.toString(), subindex: input.bureau.subindex.toString() },
    sellerToken: input.sellerToken.toString(),
    publicUrl: input.publicUrl,
    prices: input.prices.map((r) => ({
      method: r.method ?? '*',
      path: r.prefix ? `${r.path}*` : r.path,
      maxPriceMicroCcd: r.price.toString(),
    })),
    ...(input.conditions === undefined ? {} : { conditions: input.conditions }),
  };
  const bytes = jcs(doc);
  return { bytes, hash: sha256(bytes) };
}
