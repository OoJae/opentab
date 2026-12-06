/**
 * Signer objects bound to one key name on a keyd backend: the in-process core (LocalKeyring) or
 * the daemon over its socket (KeydClient). Both implement {@link KeydBackend}.
 */
import {
  type AAuthSigningRequest,
  type AgentCardSignatureJson,
  type AnyHandshakeHello,
  type CloseAckV1,
  type CloseVoucherV1,
  type ConsentAttestationV1,
  type ExternalKeyId,
  fromHex,
  type HandshakeAccept,
  type LimitV1,
  type ReceiptV1,
  type ReportV1,
  type TabAgreementV1,
  type VoucherV1,
} from '@opentab/codec';
import type { KeydStatus } from './core.js';
import type { KeyInfo } from './keys/key.js';
import type { LaneSyncResult } from './policy/engine.js';
import type { DrpRequestV1 } from './drpRequest.js';
import type {
  AAuthRequestSigner,
  AttestorSigner,
  BuyerSigner,
  CardSigner,
  DrpRequestSigner,
  LimitSigner,
  SellerSigner,
  SignedVoucher,
  StatusRequestSigner,
  VoucherPolicy,
} from './signer.js';
import type { TabStatusRequestV1 } from './statusRequest.js';

/** keyd's typed API addressed by key name. */
export interface KeydBackend {
  identity(name: string): Promise<KeyInfo>;
  status(): Promise<KeydStatus>;
  signHello(name: string, hello: AnyHandshakeHello): Promise<Uint8Array>;
  signAccept(name: string, accept: HandshakeAccept): Promise<Uint8Array>;
  signAgreement(name: string, agreement: TabAgreementV1): Promise<Uint8Array>;
  signVoucher(name: string, voucher: VoucherV1, policy: VoucherPolicy): Promise<Uint8Array>;
  signClose(name: string, close: CloseVoucherV1): Promise<Uint8Array>;
  signReceipt(name: string, receipt: ReceiptV1): Promise<Uint8Array>;
  signCloseAck(name: string, ack: CloseAckV1): Promise<Uint8Array>;
  signReport(name: string, report: ReportV1): Promise<Uint8Array>;
  signAttestation(name: string, attestation: ConsentAttestationV1): Promise<Uint8Array>;
  signStatusRequest(name: string, request: TabStatusRequestV1): Promise<Uint8Array>;
  signDrpRequest(name: string, request: DrpRequestV1): Promise<Uint8Array>;
  signLimit(name: string, limit: LimitV1): Promise<Uint8Array>;
  signCard(name: string, card: Readonly<Record<string, unknown>>): Promise<AgentCardSignatureJson>;
  signAAuthRequest(name: string, request: AAuthSigningRequest): Promise<Uint8Array>;
  resyncLane(name: string, receipt: ReceiptV1, signature: Uint8Array, answered?: SignedVoucher): Promise<LaneSyncResult>;
}

export interface LaneResyncer {
  /**
   * Resyncs a lane from a seller-signed ReceiptV1 (a corrective 402, or the seller's lane
   * snapshot). keyd checks the signature against the tab's pinned seller key and sets the lane
   * high-water mark from the receipt. `answered` is the buyer-signed voucher the receipt answers
   * (the seller sends it with each snapshot lane): after a restore keyd resyncs a lane only with it.
   */
  resyncLane(receipt: ReceiptV1, signature: Uint8Array, answered?: SignedVoucher): Promise<LaneSyncResult>;
}

/**
 * A buyer signer that can also resync lanes, prove the line key to a seller's status route, sign the
 * agent's card and sign AAuth requests (when its keyd allows them).
 */
export type KeydBuyerSigner = BuyerSigner & LaneResyncer & StatusRequestSigner & CardSigner & AAuthRequestSigner;

/** A seller signer that can also sign the seller's DRP-1 claimant requests, limit raises and the agent's card. */
export type KeydSellerSigner = SellerSigner & DrpRequestSigner & LimitSigner & CardSigner;

/** An attestor signer that can also sign the operator agent's card. */
export type KeydAttestorSigner = AttestorSigner & CardSigner;

/** Bytes of a key's public key: 33 for a secp256k1 key (`keyType` set), else 32. */
export function publicKeyLength(info: KeyInfo): 32 | 33 {
  return info.keyType === 'secp256k1' ? 33 : 32;
}

export function keyIdFromInfo(info: KeyInfo): ExternalKeyId {
  return { namespace: info.keyId.namespace, keyType: info.keyId.keyType, publicKey: fromHex(info.keyId.publicKey, publicKeyLength(info)) };
}

function identityOf(backend: KeydBackend, name: string) {
  let cached: Promise<KeyInfo> | undefined;
  const info = (): Promise<KeyInfo> => {
    cached ??= backend.identity(name).catch((err: unknown) => {
      cached = undefined;
      throw err;
    });
    return cached;
  };
  return {
    keyId: async (): Promise<ExternalKeyId> => keyIdFromInfo(await info()),
    publicKey: async (): Promise<Uint8Array> => {
      const i = await info();
      return fromHex(i.publicKey, publicKeyLength(i));
    },
  };
}

export function bindBuyer(backend: KeydBackend, name: string): KeydBuyerSigner {
  return {
    ...identityOf(backend, name),
    signHello: (hello) => backend.signHello(name, hello),
    signAgreement: (agreement) => backend.signAgreement(name, agreement),
    signVoucher: (voucher, policy) => backend.signVoucher(name, voucher, policy),
    signClose: (close) => backend.signClose(name, close),
    signStatusRequest: (request) => backend.signStatusRequest(name, request),
    signCard: (card) => backend.signCard(name, card),
    signAAuthRequest: (request) => backend.signAAuthRequest(name, request),
    resyncLane: (receipt, signature, answered) => backend.resyncLane(name, receipt, signature, answered),
  };
}

export function bindSeller(backend: KeydBackend, name: string): KeydSellerSigner {
  return {
    ...identityOf(backend, name),
    signAccept: (accept) => backend.signAccept(name, accept),
    signAgreement: (agreement) => backend.signAgreement(name, agreement),
    signReceipt: (receipt) => backend.signReceipt(name, receipt),
    signCloseAck: (ack) => backend.signCloseAck(name, ack),
    signReport: (report) => backend.signReport(name, report),
    signDrpRequest: (request) => backend.signDrpRequest(name, request),
    signLimit: (limit) => backend.signLimit(name, limit),
    signCard: (card) => backend.signCard(name, card),
  };
}

export function bindAttestor(backend: KeydBackend, name: string): KeydAttestorSigner {
  return {
    ...identityOf(backend, name),
    signAttestation: (attestation) => backend.signAttestation(name, attestation),
    signCard: (card) => backend.signCard(name, card),
  };
}
