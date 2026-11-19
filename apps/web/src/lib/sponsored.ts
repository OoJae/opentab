/**
 * Checks a facilitator-built sponsored transaction (web-sdk `Transaction.toJSON` of a version 1
 * signable UpdateContract, bigints as numbers) against what the page asked for, before the wallet
 * sees it: the sender, a sponsor that is not the sender, the bureau instance, the entrypoint, the
 * exact parameter bytes, no CCD attached, a near expiry, and only the sponsor's signature present.
 */
import { BUREAU_CONTRACT_NAME, type ContractAddress } from '@opentab/codec';
import { z } from 'zod';
import { accountAddress, decimal, hexUpTo } from './schemas.js';

/** A build must expire within this many seconds (the facilitator allows at most 600). */
export const MAX_BUILD_EXPIRY_SECONDS = 900;

const intLike = z
  .union([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), decimal(20)])
  .transform((v) => BigInt(v));

const signatureMap = z.record(z.string().regex(/^[0-9]{1,3}$/), z.record(z.string().regex(/^[0-9]{1,3}$/), z.string().regex(/^[0-9a-f]{128}$/)));

export const sponsoredTransactionSchema = z.object({
  version: z.literal(1),
  header: z.object({
    sender: accountAddress,
    nonce: intLike,
    expiry: z.number().int().nonnegative(),
    executionEnergyAmount: intLike,
    numSignatures: z.number().int().min(1).max(255).optional(),
    sponsor: z.object({ account: accountAddress, numSignatures: z.literal(1) }),
  }),
  payload: z.object({
    type: z.literal('update'),
    amount: intLike,
    address: z.object({ index: intLike, subindex: intLike }),
    receiveName: z.string().max(100),
    message: hexUpTo(65_535),
  }),
  signatures: z.object({ sender: signatureMap, sponsor: signatureMap }),
});

export interface SponsoredExpectation {
  readonly sender: string;
  /** The sponsor the facilitator named in its answer. */
  readonly sponsor: string;
  readonly bureau: ContractAddress;
  readonly entrypoint: string;
  readonly parameterHex: string;
  readonly nowSeconds: number;
}

export interface SponsoredSummary {
  readonly sponsor: string;
  readonly nonce: bigint;
  readonly expiry: number;
  readonly executionEnergy: bigint;
}

/** The facilitator's transaction is not what was asked for. `reason` says which check failed. */
export class SponsoredTransactionMismatch extends Error {
  override readonly name = 'SponsoredTransactionMismatch';
  readonly reason: string;

  constructor(reason: string) {
    super(`the sponsored transaction does not match the request: ${reason}`);
    this.reason = reason;
  }
}

/** Throws SponsoredTransactionMismatch unless `json` is exactly the expected sponsored call. */
export function checkSponsoredTransaction(json: unknown, expected: SponsoredExpectation): SponsoredSummary {
  const parsed = sponsoredTransactionSchema.safeParse(json);
  if (!parsed.success) throw new SponsoredTransactionMismatch('malformed transaction');
  const { header, payload, signatures } = parsed.data;
  const fail = (reason: string): never => {
    throw new SponsoredTransactionMismatch(reason);
  };
  if (header.sender !== expected.sender) fail('another sender');
  if (header.sponsor.account !== expected.sponsor) fail('another sponsor');
  if (header.sponsor.account === header.sender) fail('the sponsor is the sender');
  if (payload.amount !== 0n) fail('CCD attached');
  if (payload.address.index !== expected.bureau.index || payload.address.subindex !== expected.bureau.subindex) fail('another contract');
  if (payload.receiveName !== `${BUREAU_CONTRACT_NAME}.${expected.entrypoint}`) fail('another entrypoint');
  if (payload.message !== expected.parameterHex) fail('another parameter');
  if (header.expiry <= expected.nowSeconds) fail('already expired');
  if (header.expiry > expected.nowSeconds + MAX_BUILD_EXPIRY_SECONDS) fail('expiry too far ahead');
  if (Object.keys(signatures.sender).length !== 0) fail('a sender signature is already present');
  if (Object.keys(signatures.sponsor).length === 0) fail('no sponsor signature');
  return { sponsor: header.sponsor.account, nonce: header.nonce, expiry: header.expiry, executionEnergy: header.executionEnergyAmount };
}
