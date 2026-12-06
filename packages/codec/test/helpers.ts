/**
 * Shared test fixtures. Every key here is TEST-ONLY: derived from a public, fixed label,
 * so anyone can recompute it. Never use these keys for anything real.
 */
import {
  type CloseAckV1,
  type CloseVoucherV1,
  type ConsentAttestationV1,
  type ContractAddress,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  keccak256,
  type LimitV1,
  type LineTermsV1,
  type ReceiptV1,
  type ReportV1,
  secp256k1KeyId,
  secp256k1PublicKey,
  sessionKeyHash,
  sha256,
  type TabAgreementV1,
  testnetGenesis,
  utf8,
  type VoucherV1,
} from '../src/index.js';

/** A fixed TEST-ONLY 32-byte seed: SHA-256 of a public label. */
export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab TEST-ONLY seed: ${label}`));
}

/** 32 recognisable bytes: SHA-256 of a public label (not a key). */
export function testBytes32(label: string): Uint8Array {
  return sha256(utf8(`opentab test bytes: ${label}`));
}

export const BUYER_SESSION_SEED = testSeed('buyer session key');
export const SELLER_SESSION_SEED = testSeed('seller session key');
export const ATTESTOR_SEED = testSeed('bureau attestor key');

export const BUYER_SESSION_PUB = ed25519PublicKey(BUYER_SESSION_SEED);
export const SELLER_SESSION_PUB = ed25519PublicKey(SELLER_SESSION_SEED);
export const ATTESTOR_PUB = ed25519PublicKey(ATTESTOR_SEED);

export const BUYER_SESSION_KEY = ed25519KeyId(BUYER_SESSION_PUB);
export const SELLER_SESSION_KEY = ed25519KeyId(SELLER_SESSION_PUB);

/** The TEST-ONLY EVM session key of spec/vectors (spec §6): keccak256 of a public label. */
export const BUYER_EVM_SECRET = keccak256(utf8('opentab TEST-ONLY seed: evm session key'));
export const BUYER_EVM_PUB = secp256k1PublicKey(BUYER_EVM_SECRET);
/** `eip155:84532` / `secp256k1-compressed` / the 33-byte key. */
export const BUYER_EVM_KEY = secp256k1KeyId(BUYER_EVM_PUB);

/** Not real accounts: 32 test bytes each. */
export const BUYER_OWNER = testBytes32('buyer owner account');
export const SELLER_OWNER = testBytes32('seller owner account');
export const SELLER_WALLET = testBytes32('seller agent wallet');

/** A placeholder bureau instance for tests. */
export const BUREAU: ContractAddress = contractAddress(4242n, 0n);
export const GENESIS = testnetGenesis();

export function sampleLineTerms(): LineTermsV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    buyerToken: 101n,
    owner: BUYER_OWNER,
    sessionKeyHash: sessionKeyHash(BUYER_SESSION_KEY),
    lineLimit: 500_000_000n,
    perSellerMax: 100_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: 1_798_761_600_000n,
    nonce: 1n,
    expiry: 1_795_000_000_000n,
  };
}

export function sampleAttestation(): ConsentAttestationV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    owner: BUYER_OWNER,
    termsHash: testBytes32('terms hash'),
    vraTx: testBytes32('vra tx'),
    vaaTx: testBytes32('vaa tx'),
    statementsHash: testBytes32('statements'),
    tier: 1,
    subjectKey: testBytes32('subject key'),
    validUntil: 1_798_761_600_000n,
  };
}

export function sampleAgreement(): TabAgreementV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    lineId: 7n,
    sellerToken: 202n,
    sellerWallet: SELLER_WALLET,
    limit: 50_000_000n,
    cycleMs: 3_600_000n,
    graceMs: 600_000n,
    maxLanes: 16,
    priceScheduleHash: testBytes32('price schedule'),
    termsHash: testBytes32('seller terms'),
    handshakeHash: testBytes32('handshake'),
    nonce: 9n,
    expiry: 1_795_000_060_000n,
  };
}

export function sampleVoucher(): VoucherV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 3n,
    lane: 5,
    seq: 2n,
    ackedCumulative: 1_250_000n,
    maxPrice: 400_000n,
    requestHash: testBytes32('request'),
    prevReceiptHash: testBytes32('previous receipt'),
    issuedAt: 1_795_000_100_000n,
  };
}

export function sampleReceipt(): ReceiptV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 3n,
    lane: 5,
    seq: 2n,
    voucherHash: testBytes32('voucher'),
    responseHash: testBytes32('response'),
    charged: 300_000n,
    chargedCumulative: 1_550_000n,
    issuedAt: 1_795_000_100_500n,
  };
}

export function sampleClose(lanes = 2): CloseVoucherV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 3n,
    cycle: 4,
    lanes: Array.from({ length: lanes }, (_, i) => ({
      lane: i * 2,
      seq: BigInt(10 + i),
      chargedCumulative: BigInt(1_000_000 * (i + 1)),
      lastReceiptHash: testBytes32(`last receipt ${i}`),
    })),
    total: BigInt(Array.from({ length: lanes }, (_, i) => 1_000_000 * (i + 1)).reduce((a, b) => a + b, 0)),
    issuedAt: 1_795_003_600_000n,
  };
}

export function sampleCloseAck(): CloseAckV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 3n,
    cycle: 4,
    closeHash: testBytes32('close'),
    issuedAt: 1_795_003_601_000n,
  };
}

export function sampleReport(): ReportV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 3n,
    cycle: 4,
    vouchersHash: testBytes32('vouchers'),
    issuedAt: 1_795_010_000_000n,
  };
}

export function sampleLimit(): LimitV1 {
  return {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: 3n,
    newLimit: 80_000_000n,
    nonce: 2n,
    expiry: 1_795_020_000_000n,
  };
}

// ---------------------------------------------------------------------------
// Independent little-endian helpers: the layout tests use these instead of the codec's
// own Writer, so the expected bytes do not share code with the implementation.

export function le(value: bigint | number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let v = BigInt(value);
  for (let i = 0; i < size; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function contractBytes(c: ContractAddress): Uint8Array {
  return Uint8Array.from([...le(c.index, 8), ...le(c.subindex, 8)]);
}

export function tokenBytes(id: bigint): Uint8Array {
  return Uint8Array.from([8, ...le(id, 8)]);
}

export function asciiBytes(s: string): Uint8Array {
  return Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
}

export function strBytes(s: string): Uint8Array {
  const b = new TextEncoder().encode(s);
  return Uint8Array.from([...le(b.length, 4), ...b]);
}

export function bstrBytes(b: Uint8Array): Uint8Array {
  return Uint8Array.from([...le(b.length, 4), ...b]);
}

/**
 * Checks that `bytes` is exactly the concatenation of `parts` (in order) and returns the
 * offset each part starts at, so failures name the field that is wrong.
 */
export function layoutMismatch(bytes: Uint8Array, parts: ReadonlyArray<readonly [string, Uint8Array]>): string | null {
  let off = 0;
  for (const [name, part] of parts) {
    const slice = bytes.subarray(off, off + part.length);
    if (slice.length !== part.length || !slice.every((b, i) => b === part[i])) {
      return `field ${name} at offset ${off} does not match`;
    }
    off += part.length;
  }
  if (off !== bytes.length) return `expected ${off} bytes in total, got ${bytes.length}`;
  return null;
}
