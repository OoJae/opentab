/**
 * The transaction wire format of `/redeem` and `/sponsor/submit` (API.md §Transactions): lowercase
 * hex of web-sdk 12 `AccountTransactionV1.serialize(tx)` for a finalized version 1 transaction whose
 * header names our sponsor, carrying the sender's signatures and no sponsor signature.
 */
import {
  AccountTransactionType,
  AccountTransactionV1,
  Energy,
  Payload,
  Transaction,
  type AccountTransactionSignature,
} from '@concordium/web-sdk';
import { concatBytes, fromHex, sha256, toHex } from '@opentab/codec';
import { badRequest, forbidden } from '../errors.js';
import { countSignatures, type SponsoredTransaction } from '../signer.js';

/** Upper bound on an accepted serialized transaction (a 16-lane settleTab is about 1.1 KiB). */
export const MAX_TRANSACTION_BYTES = 8 * 1024;

/** A version 1 transaction at the signable stage (web-sdk 12 does not export the name). */
export type SignableV1 = SponsoredTransaction;

/** A standalone `ArrayBuffer` copy of `bytes` (web-sdk takes `ArrayBuffer`, not views). */
export function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/** Number of sponsor signatures every sponsored transaction reserves energy for. */
export const SPONSOR_SIGNATURES = 1n;

/** A decoded client-signed sponsored transaction. */
export interface DecodedSponsored {
  /** The transaction as received (sender signatures only). */
  readonly finalized: AccountTransactionV1.Type;
  /** The same transaction at the signable stage, ready for the sponsor signature. */
  readonly signable: SignableV1;
  /** Hash of the received bytes as a transaction: the idempotency key of the request. */
  readonly clientHash: string;
  /** Execution energy: the header's energy minus the signature and size costs. */
  readonly executionEnergy: bigint;
  /** The header's total energy limit. */
  readonly totalEnergy: bigint;
}

/** Decodes the hex wire form; every structural problem is a 400 `invalid_transaction`. */
export function decodeSponsoredTransaction(hex: string): DecodedSponsored {
  let bytes: Uint8Array;
  try {
    bytes = fromHex(hex);
  } catch {
    throw badRequest('invalid_transaction', 'transaction is not lowercase hex');
  }
  if (bytes.length === 0 || bytes.length > MAX_TRANSACTION_BYTES) {
    throw badRequest('invalid_transaction', `transaction must be 1..${MAX_TRANSACTION_BYTES} bytes`);
  }
  let finalized: AccountTransactionV1.Type;
  try {
    finalized = AccountTransactionV1.deserialize(arrayBuffer(bytes));
  } catch (e) {
    throw badRequest('invalid_transaction', `not a version 1 account transaction: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (toHex(AccountTransactionV1.serialize(finalized)) !== hex.toLowerCase()) {
    throw badRequest('invalid_transaction', 'transaction bytes are not canonical');
  }
  if (finalized.header.payloadSize !== Payload.sizeOf(finalized.payload)) {
    throw badRequest('invalid_transaction', 'header payload size does not match the payload');
  }
  if (finalized.header.sponsor === undefined) {
    throw forbidden('not_sponsored_by_us', 'transaction names no sponsor');
  }
  if (finalized.signatures.sponsor !== undefined && countSignatures(finalized.signatures.sponsor) > 0) {
    throw badRequest('sponsor_signature_present', 'transaction already carries a sponsor signature');
  }
  const senderSignatures = BigInt(countSignatures(finalized.signatures.sender));
  if (senderSignatures === 0n) throw badRequest('missing_sender_signature', 'transaction carries no sender signature');
  const baseCost = AccountTransactionV1.calculateEnergyCost(
    senderSignatures + SPONSOR_SIGNATURES,
    finalized.payload,
    Energy.create(0n),
    { sponsor: true },
  ).value;
  const totalEnergy = finalized.header.energyAmount.value;
  if (totalEnergy <= baseCost) {
    throw badRequest('energy_too_low', `energy ${totalEnergy} does not cover the ${baseCost} NRG signature and size cost`);
  }
  const executionEnergy = totalEnergy - baseCost;
  const signable: SignableV1 = {
    version: 1,
    header: {
      sender: finalized.header.sender,
      nonce: finalized.header.nonce,
      expiry: finalized.header.expiry,
      executionEnergyAmount: Energy.create(executionEnergy),
      numSignatures: senderSignatures,
      sponsor: { account: finalized.header.sponsor, numSignatures: SPONSOR_SIGNATURES },
    },
    payload: finalized.payload,
    signatures: { sender: finalized.signatures.sender },
  };
  const rebuilt = Transaction.preFinalized(signable);
  if (rebuilt.header.energyAmount.value !== totalEnergy || rebuilt.header.payloadSize !== finalized.header.payloadSize) {
    throw badRequest('invalid_transaction', 'transaction header does not round-trip');
  }
  const clientHash = toHex(sha256(AccountTransactionV1.serializeBlockItem(finalized)));
  return { finalized, signable, clientHash, executionEnergy, totalEnergy };
}

/** The UpdateContract payload of a decoded transaction, or a 400 `not_update_contract`. */
export function updateContractPayload(tx: { readonly payload: Payload.Type }): Payload.UpdateContract {
  if (tx.payload.type !== AccountTransactionType.Update) {
    throw badRequest('not_update_contract', 'transaction is not an UpdateContract');
  }
  return tx.payload;
}

/** Adds the sponsor signature and finalizes. */
export function withSponsorSignature(
  signable: SignableV1,
  sponsorSignature: AccountTransactionSignature,
): Transaction.Finalized {
  const copy: SignableV1 = { ...signable, signatures: { sender: { ...signable.signatures.sender } } };
  return Transaction.finalize(Transaction.addSponsorSignature(copy, sponsorSignature));
}

/**
 * Hex of the finalized transaction's hash, as the node computes it: SHA-256 of the block item, kind
 * byte included. web-sdk 12.0.2's `getAccountTransactionHash` leaves the kind byte out, so its
 * hash never matches the node's (proven on testnet for V0; see docs/decisions.md).
 */
export function transactionHash(tx: Transaction.Finalized): string {
  return toHex(sha256(Transaction.serializeBlockItem(tx)));
}

/** Hex wire form of a finalized version 1 transaction (inverse of {@link decodeSponsoredTransaction}). */
export function encodeTransactionV1(tx: AccountTransactionV1.Type): string {
  return toHex(AccountTransactionV1.serialize(tx));
}

/**
 * Hex of a version 1 transaction's unsigned body: `AccountTransactionV1.serializeHeader(header) ‖
 * Payload.serialize(payload)`. Sender and sponsor both sign SHA-256 of 31 zero bytes, 0x01, then
 * these bytes (web-sdk `AccountTransactionV1.signDigest`).
 */
export function encodeUnsignedV1(tx: AccountTransactionV1.Unsigned): string {
  return toHex(concatBytes(AccountTransactionV1.serializeHeader(tx.header), Payload.serialize(tx.payload)));
}

/**
 * JSON-safe form of a web-sdk transaction JSON: bigints become numbers when they are safe integers
 * and decimal strings otherwise (the convention of Concordium's sponsor examples and x402).
 */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === 'object') {
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return jsonSafe((value as { toJSON: () => unknown }).toJSON());
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}
