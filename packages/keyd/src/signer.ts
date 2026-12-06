/**
 * The signing interfaces shared by every OpenTab package.
 *
 * Every signature is 64 bytes over the codec's domain-tagged signing preimage for that message (or
 * `helloSigningBytes` / `acceptSigningBytes` for the handshake): raw ed25519, or, for an EVM buyer
 * session key (secp256k1, spec §2.0), ECDSA over the EIP-191 `personal_sign` digest as `r‖s` with a
 * low S. The key id says which. No signer ever signs caller-supplied raw bytes.
 */
import type { AccountTransactionSignature, Transaction } from '@concordium/web-sdk';
import type {
  AAuthSigningRequest,
  AgentCardSignatureJson,
  AnyHandshakeHello,
  CloseAckV1,
  CloseVoucherV1,
  ConsentAttestationV1,
  ExternalKeyId,
  HandshakeAccept,
  LimitV1,
  ReceiptV1,
  ReportV1,
  TabAgreementV1,
  VoucherV1,
} from '@opentab/codec';
import type { DrpRequestV1 } from './drpRequest.js';
import type { TabStatusRequestV1 } from './statusRequest.js';

export interface KeyIdentity {
  /** The CIS-8 ExternalKeyId this key is bound under; its type says how the key signs. */
  keyId(): Promise<ExternalKeyId>;
  /** 32 bytes (ed25519), or 33 (a compressed secp256k1 key: an EVM buyer session key). */
  publicKey(): Promise<Uint8Array>;
}

export interface VoucherPolicy {
  /** microCCD; cumulative charged across all lanes of the tab must stay <= this. */
  tabLimit: bigint;
  /** Optional buyer-side cap per cycle, microCCD. */
  cycleBudget?: bigint;
}

/**
 * A buyer-signed VoucherV1 as the seller keeps it: the voucher a seller receipt answers, with the
 * buyer's signature over it. After a restore keyd resyncs a lane only from a receipt sent with it.
 */
export interface SignedVoucher {
  voucher: VoucherV1;
  /** The buyer's 64-byte signature over the voucher's signing preimage, in the session key's scheme. */
  signature: Uint8Array;
}

export interface BuyerSigner extends KeyIdentity {
  /** The hello names this key as `iss.sessionKey` (an ed25519 key) or `iss.sessionKeyId` (an EVM key). */
  signHello(hello: AnyHandshakeHello): Promise<Uint8Array>;
  signAgreement(agreement: TabAgreementV1): Promise<Uint8Array>;
  /**
   * Enforces per-lane strictly increasing seq, non-decreasing cumulative, tabLimit and
   * cycleBudget, and durably persists the lane high-water mark before returning.
   */
  signVoucher(voucher: VoucherV1, policy: VoucherPolicy): Promise<Uint8Array>;
  signClose(close: CloseVoucherV1): Promise<Uint8Array>;
}

/** Signs the buyer's short-lived proof of the line key for a seller's `GET /tab/:id`. */
export interface StatusRequestSigner {
  signStatusRequest(request: TabStatusRequestV1): Promise<Uint8Array>;
}

/** Signs a claimant seller's DRP-1 request (DrpRequestV1) for the Bureau's DRP route. */
export interface DrpRequestSigner {
  signDrpRequest(request: DrpRequestV1): Promise<Uint8Array>;
}

/**
 * Signs the seller's LimitV1 (spec §2.9): the grant `raiseLimit` checks against the seller's pinned
 * key. keyd signs it only for a tab whose seller key it holds, within its operator cap, with a
 * short expiry.
 */
export interface LimitSigner {
  signLimit(limit: LimitV1): Promise<Uint8Array>;
}

/**
 * Signs the agent's A2A card (spec §2.12) with its CIS-8 key: keyd checks the card, builds the JWS
 * signing input itself under a fixed protected header and returns the `AgentCardSignature` to
 * append to the card's `signatures`.
 */
export interface CardSigner {
  signCard(card: Readonly<Record<string, unknown>>): Promise<AgentCardSignatureJson>;
}

/**
 * Signs an AAuth request (AAuth Protocol draft -11) with the buyer session key: keyd builds the
 * RFC 9421 signature base from the parts, presenting the key inline (`token` null) or the agent
 * token, and signs it only for the authorities its operator allows.
 */
export interface AAuthRequestSigner {
  signAAuthRequest(request: AAuthSigningRequest): Promise<Uint8Array>;
}

export interface SellerSigner extends KeyIdentity {
  signAccept(accept: HandshakeAccept): Promise<Uint8Array>;
  signAgreement(agreement: TabAgreementV1): Promise<Uint8Array>;
  signReceipt(receipt: ReceiptV1): Promise<Uint8Array>;
  signCloseAck(ack: CloseAckV1): Promise<Uint8Array>;
  signReport(report: ReportV1): Promise<Uint8Array>;
}

export interface AttestorSigner extends KeyIdentity {
  signAttestation(attestation: ConsentAttestationV1): Promise<Uint8Array>;
}

/** A web-sdk 12 transaction at the signable stage (`Transaction.Builder.build()` output). */
export type SignableTransaction = Transaction.Signable;

/** A Protocol 10 sponsored AccountTransactionV1 at the signable stage (built after `addSponsor`). */
export type SponsoredTransaction = Extract<Transaction.Signable, { version: 1 }>;

/**
 * Concordium account-transaction signing (agent wallet as sender, sponsor as co-signer), with
 * web-sdk 12.0.2's own types. The returned signature is detached: attach it with
 * `Transaction.addSignature` or `Transaction.addSponsorSignature`. Implementations never mutate
 * the transaction they are given.
 */
export interface AccountTxSigner {
  /** Base58check account address. */
  readonly address: string;
  /** Signs as `header.sender`; refuses a transaction whose sender is another account. */
  signAsSender(tx: SignableTransaction): Promise<AccountTransactionSignature>;
  /** Signs as `header.sponsor`; refuses a transaction sponsored by another account. */
  signAsSponsor(tx: SponsoredTransaction): Promise<AccountTransactionSignature>;
}
