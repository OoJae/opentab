/**
 * Client-signed sponsored transactions (services/facilitator/API.md "Transactions"): a web-sdk 12
 * version 1 `UpdateContract` to the bureau, naming the facilitator's sponsor with one signature,
 * signed by the buyer wallet as sender, serialized with `AccountTransactionV1.serialize` (the
 * sponsor slot stays empty; the facilitator co-signs).
 *
 * The self-paid fallback ({@link signSelfPaidUpdate}) is the same update as a version 0 transaction
 * with no sponsor: the buyer wallet signs it alone and pays the fee.
 */
import {
  AccountAddress,
  AccountTransactionV0,
  AccountTransactionV1,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import { BUREAU_CONTRACT_NAME, type ContractAddress, fromHex, sha256, toHex } from '@opentab/codec';
import type { AccountTxSigner } from '@opentab/keyd';

export interface SponsoredUpdate {
  /** The buyer wallet (or line owner) that sends and signs it. */
  readonly sender: AccountTxSigner;
  /** The facilitator's sponsor account (`GET /supported` → extra.sponsor). */
  readonly sponsor: string;
  readonly bureau: ContractAddress;
  /** Entrypoint name, e.g. `settleTab`. */
  readonly entrypoint: string;
  readonly parameter: Uint8Array;
  /** Attached microCCD (the amount due for settleTab, else 0). */
  readonly amount: bigint;
  readonly executionEnergy: bigint;
  readonly nonce: bigint;
  /** Unix seconds. */
  readonly expiry: bigint;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/** Builds and sender-signs a sponsored UpdateContract; returns its hex wire form. */
export async function signSponsoredUpdate(u: SponsoredUpdate): Promise<string> {
  const signable = Transaction.updateContract(
    {
      amount: CcdAmount.fromMicroCcd(u.amount),
      address: SdkContractAddress.create(u.bureau.index, u.bureau.subindex),
      receiveName: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${u.entrypoint}`),
      message: Parameter.fromBuffer(arrayBuffer(u.parameter)),
    },
    Energy.create(u.executionEnergy),
  )
    .addMetadata({
      sender: AccountAddress.fromBase58(u.sender.address),
      nonce: SequenceNumber.create(u.nonce),
      expiry: TransactionExpiry.fromEpochSeconds(u.expiry),
    })
    .addSponsor(AccountAddress.fromBase58(u.sponsor))
    .build();
  const signature = await u.sender.signAsSender(signable);
  const finalized = Transaction.finalize(Transaction.addSignature(signable, signature)) as AccountTransactionV1.Type;
  return toHex(AccountTransactionV1.serialize(finalized));
}

/** A bureau update the sender signs alone and pays for (no sponsor). */
export type SelfPaidUpdate = Omit<SponsoredUpdate, 'sponsor'>;

/** Builds and signs a version 0 UpdateContract with no sponsor; returns `AccountTransactionV0.serialize` as hex. */
export async function signSelfPaidUpdate(u: SelfPaidUpdate): Promise<string> {
  const signable = Transaction.updateContract(
    {
      amount: CcdAmount.fromMicroCcd(u.amount),
      address: SdkContractAddress.create(u.bureau.index, u.bureau.subindex),
      receiveName: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${u.entrypoint}`),
      message: Parameter.fromBuffer(arrayBuffer(u.parameter)),
    },
    Energy.create(u.executionEnergy),
  )
    .addMetadata({
      sender: AccountAddress.fromBase58(u.sender.address),
      nonce: SequenceNumber.create(u.nonce),
      expiry: TransactionExpiry.fromEpochSeconds(u.expiry),
    })
    .build();
  const signature = await u.sender.signAsSender(signable);
  const finalized = Transaction.finalize(Transaction.addSignature(signable, signature));
  if (finalized.version !== 0) throw new Error('a self-paid update is a version 0 transaction');
  return toHex(AccountTransactionV0.serialize(finalized));
}

/**
 * The key the facilitator records a client-signed request under (API.md "Idempotency"): SHA-256 of
 * the block item of the transaction as the client sent it (block-item kind byte included, as the
 * node hashes; web-sdk 12.0.2's `getAccountTransactionHash` leaves that byte out). It is not the
 * hash of the transaction on chain: that one also covers the sponsor's signature, which only the
 * facilitator makes, so only the facilitator (or the node, given that hash) can name it.
 */
export function sponsoredRequestKey(transactionHex: string): string {
  const tx = AccountTransactionV1.deserialize(arrayBuffer(fromHex(transactionHex)));
  return toHex(sha256(AccountTransactionV1.serializeBlockItem(tx)));
}

/** Execution energy for a dry run's usage: `ceil(used × (100 + marginPct) / 100)`. */
export function energyWithMargin(used: bigint, marginPct: number): bigint {
  const pct = BigInt(100 + marginPct);
  return (used * pct + 99n) / 100n;
}
