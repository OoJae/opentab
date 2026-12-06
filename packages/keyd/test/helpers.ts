/**
 * Test fixtures. Every seed here is TEST-ONLY: derived from a public label, so anyone can
 * recompute it. Never use these keys for anything real.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type CloseVoucherV1,
  type ConsentAttestationV1,
  type ContractAddress,
  commitmentId,
  contractAddress,
  ed25519PublicKey,
  type HandshakeHello,
  keccak256,
  type ReceiptV1,
  ReceiptV1Codec,
  receiptHash,
  requestHash,
  secp256k1PublicKey,
  secp256k1SignEip191,
  sha256,
  type TabAgreementV1,
  testnetGenesis,
  toHex,
  utf8,
  type VoucherV1,
  VoucherV1Codec,
  zeroHash,
} from '@opentab/codec';
import { createLocalSigners, type LocalSigners, type LocalSignersOptions } from '../src/local.js';
import type { SignedVoucher } from '../src/signer.js';
import type { TabTerms } from '../src/policy/tabs.js';

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab keyd TEST-ONLY seed: ${label}`));
}

export function testBytes32(label: string): Uint8Array {
  return sha256(utf8(`opentab keyd test bytes: ${label}`));
}

export const BUYER_SEED = testSeed('buyer');
export const SELLER_SEED = testSeed('seller');
export const ATTESTOR_SEED = testSeed('attestor');
export const CI_SEED = testSeed('ci attestor');
export const OTHER_SELLER_SEED = testSeed('another seller');

export const BUYER_PUB = ed25519PublicKey(BUYER_SEED);
export const SELLER_PUB = ed25519PublicKey(SELLER_SEED);
export const ATTESTOR_PUB = ed25519PublicKey(ATTESTOR_SEED);
export const CI_PUB = ed25519PublicKey(CI_SEED);

/**
 * The TEST-ONLY EVM buyer session key (secp256k1) of spec/vectors (`evm`) and spec §2a:
 * keccak256("opentab TEST-ONLY seed: evm session key"). Never funded or bound.
 */
export const EVM_SECRET = keccak256(utf8('opentab TEST-ONLY seed: evm session key'));
export const EVM_PUB = secp256k1PublicKey(EVM_SECRET);

export const BUREAU: ContractAddress = contractAddress(4242n, 0n);
export const OTHER_BUREAU: ContractAddress = contractAddress(4243n, 0n);
export const GENESIS = testnetGenesis();

/** keyd's fixed test clock start (ms). */
export const T0 = 1_800_000_000_000;
export const CYCLE_MS = 3_600_000n;
export const OPENED_AT = BigInt(T0) - 10_000n;
export const CI_OWNER = testBytes32('ci owner account');
export const OWNER = testBytes32('buyer owner account');

/** A mutable clock for keyd. */
export class Clock {
  now = T0;
  readonly fn = (): number => this.now;
  advance(ms: number | bigint): void {
    this.now += Number(ms);
  }
}

export function tabTerms(tabId: bigint, over: Partial<TabTerms> = {}): TabTerms {
  return { tabId, maxLanes: 4, openedAt: OPENED_AT, cycleMs: CYCLE_MS, sellerKeys: [SELLER_PUB], ...over };
}

export async function tempDir(prefix = 'keyd-'): Promise<string> {
  // os.tmpdir() keeps Unix socket paths under the 104-byte macOS limit; mkdtemp creates mode 0700.
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function signersAt(clock: Clock, over: Partial<LocalSignersOptions> = {}): Promise<LocalSigners> {
  const s = await createLocalSigners({
    bureau: BUREAU,
    now: clock.fn,
    buyerSeed: BUYER_SEED,
    sellerSeed: SELLER_SEED,
    attestorSeed: ATTESTOR_SEED,
    ciAttestorSeed: CI_SEED,
    ciOwners: [CI_OWNER],
    ...over,
  });
  return s;
}

export function voucher(over: Partial<VoucherV1> = {}): VoucherV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 7n,
    lane: 0,
    seq: 1n,
    ackedCumulative: 0n,
    maxPrice: 1_000n,
    requestHash: requestHash('GET', '/v1/data?q=1'),
    prevReceiptHash: zeroHash(),
    issuedAt: BigInt(T0),
    ...over,
  };
}

/** The seller's receipt for `v`, charging `charged`, signed by `seed` (default: the tab's seller). */
export function receiptFor(v: VoucherV1, charged: bigint, issuedAt = v.issuedAt): ReceiptV1 {
  return {
    genesis: v.genesis,
    bureau: v.bureau,
    tabId: v.tabId,
    lane: v.lane,
    seq: v.seq,
    voucherHash: commitmentId(v),
    responseHash: sha256(utf8(`response ${v.lane}/${v.seq}`)),
    charged,
    chargedCumulative: v.ackedCumulative + charged,
    issuedAt,
  };
}

export function sellerSign(r: ReceiptV1, seed: Uint8Array = SELLER_SEED): Uint8Array {
  return ReceiptV1Codec.sign(r, seed);
}

/** `v` with the buyer's signature (ed25519 is deterministic: the same signature keyd returned), as the seller keeps it. */
export function signedVoucher(v: VoucherV1, seed: Uint8Array = BUYER_SEED): SignedVoucher {
  return { voucher: v, signature: VoucherV1Codec.sign(v, seed) };
}

/** `v` with the EVM key's EIP-191 signature (deterministic, as keyd returns it), as the seller keeps it. */
export function evmSignedVoucher(v: VoucherV1, secret: Uint8Array = EVM_SECRET): SignedVoucher {
  return { voucher: v, signature: secp256k1SignEip191(VoucherV1Codec.encode(v), secret) };
}

/**
 * Drives one lane like a buyer client: each `call` builds the next voucher from the last receipt,
 * and `receipt` produces the seller's receipt for it. Like the client (packages/client tab.ts), it
 * dates a voucher 1 ms after the lane's last one when the clock has not moved on, since keyd wants
 * issued_at to strictly increase on a lane.
 */
export class Lane {
  readonly tabId: bigint;
  readonly lane: number;
  seq = 0n;
  cumulative = 0n;
  lastReceipt: ReceiptV1 | null = null;
  /** The voucher the last receipt answers. */
  lastVoucher: VoucherV1 | null = null;
  lastIssued: bigint | null = null;

  constructor(tabId: bigint, lane: number) {
    this.tabId = tabId;
    this.lane = lane;
  }

  next(maxPrice: bigint, issuedAt: bigint, over: Partial<VoucherV1> = {}): VoucherV1 {
    const at = over.issuedAt ?? (this.lastIssued !== null && issuedAt <= this.lastIssued ? this.lastIssued + 1n : issuedAt);
    if (this.lastIssued === null || at > this.lastIssued) this.lastIssued = at;
    return voucher({
      tabId: this.tabId,
      lane: this.lane,
      seq: this.seq + 1n,
      ackedCumulative: this.cumulative,
      maxPrice,
      prevReceiptHash: this.lastReceipt === null ? zeroHash() : receiptHash(this.lastReceipt),
      ...over,
      issuedAt: at,
    });
  }

  /** Records the seller's receipt for `v` and returns it. */
  receive(v: VoucherV1, charged: bigint): ReceiptV1 {
    const r = receiptFor(v, charged);
    this.seq = v.seq;
    this.cumulative = r.chargedCumulative;
    this.lastReceipt = r;
    this.lastVoucher = v;
    return r;
  }

  laneState(): CloseVoucherV1['lanes'][number] {
    return {
      lane: this.lane,
      seq: this.seq,
      chargedCumulative: this.cumulative,
      lastReceiptHash: this.lastReceipt === null ? zeroHash() : receiptHash(this.lastReceipt),
    };
  }
}

export function closeFor(tabId: bigint, cycle: number, lanes: Lane[], issuedAt: bigint, total?: bigint): CloseVoucherV1 {
  const states = lanes.map((l) => l.laneState()).sort((a, b) => a.lane - b.lane);
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId,
    cycle,
    lanes: states,
    total: total ?? states.reduce((s, l) => s + l.chargedCumulative, 0n),
    issuedAt,
  };
}

export function agreement(over: Partial<TabAgreementV1> = {}): TabAgreementV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    lineId: 3n,
    sellerToken: 55n,
    sellerWallet: testBytes32('seller wallet'),
    limit: 50_000_000n,
    cycleMs: CYCLE_MS,
    graceMs: 600_000n,
    maxLanes: 4,
    priceScheduleHash: testBytes32('prices'),
    termsHash: testBytes32('terms'),
    handshakeHash: testBytes32('handshake'),
    nonce: 9n,
    expiry: BigInt(T0) + 300_000n,
    ...over,
  };
}

export function hello(over: Partial<HandshakeHello> = {}): HandshakeHello {
  const iat = Math.floor(T0 / 1000);
  return {
    iss: { badge: 'badge-buyer', lineId: '3', sessionKey: toHex(BUYER_PUB) },
    aud: { badge: 'badge-seller', url: 'https://seller.example/api' },
    terms: { limit: '50000000', cycleMs: Number(CYCLE_MS), maxLanes: 4 },
    nonce: 'n0nce-0123456789',
    iat,
    exp: iat + 60,
    ...over,
  };
}

export function attestation(over: Partial<ConsentAttestationV1> = {}): ConsentAttestationV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    owner: OWNER,
    termsHash: testBytes32('line terms'),
    vraTx: testBytes32('vra'),
    vaaTx: testBytes32('vaa'),
    statementsHash: testBytes32('statements'),
    tier: 1,
    subjectKey: testBytes32('subject'),
    validUntil: BigInt(T0) + 86_400_000n,
    ...over,
  };
}
