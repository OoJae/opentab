/** Evidence bundles signed with test keys, for the bundle and verify-page tests. */
import {
  commitmentId,
  contractAddress,
  ed25519PublicKey,
  ed25519Sign,
  encodeReceiptV1,
  encodeExternalKeyId,
  encodeVoucherV1,
  type ExternalKeyId,
  type ReceiptV1,
  requestHash,
  responseHash,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  testnetGenesis,
  toHex,
  type VoucherV1,
} from '@opentab/codec';
import type { EvidenceBundle } from '@useopentab/cli/bundle';
import { BUREAU_INDEX, NOW, SESSION_SEED, TESTNET_GENESIS } from './fakes.js';

export const SELLER_SEED = new Uint8Array(32).fill(0x66);

export const voucher: VoucherV1 = {
  genesis: testnetGenesis(),
  bureau: contractAddress(BUREAU_INDEX, 0n),
  tabId: 3n,
  lane: 0,
  seq: 1n,
  ackedCumulative: 0n,
  maxPrice: 50_000n,
  requestHash: requestHash('GET', '/v1/quote?pair=CCD-EUR'),
  prevReceiptHash: new Uint8Array(32),
  issuedAt: BigInt(NOW),
};

export const receipt: ReceiptV1 = {
  genesis: testnetGenesis(),
  bureau: contractAddress(BUREAU_INDEX, 0n),
  tabId: 3n,
  lane: 0,
  seq: 1n,
  voucherHash: commitmentId(voucher),
  responseHash: responseHash('{"price":"0.0123"}'),
  charged: 40_000n,
  chargedCumulative: 40_000n,
  issuedAt: BigInt(NOW + 100),
};

export const SETTLE_TX = 'f6'.repeat(32);
export const OPEN_TAB_TX = 'e7'.repeat(32);

/** One receipt-log call, both messages properly signed (by the session key and the seller key). */
export function signedCall(v: VoucherV1, r: ReceiptV1): EvidenceBundle['receipts'][number]['calls'][number] {
  const vb = encodeVoucherV1(v);
  const rb = encodeReceiptV1(r);
  return { voucher: toHex(vb), voucherSig: toHex(ed25519Sign(vb, SESSION_SEED)), receipt: toHex(rb), receiptSig: toHex(ed25519Sign(rb, SELLER_SEED)) };
}

/** {@link bundleJson} with its one receipt log's calls replaced (each validly signed). */
export function bundleWithCalls(calls: readonly (readonly [VoucherV1, ReceiptV1])[]): EvidenceBundle {
  const b = bundleJson();
  const log = b.receipts[0]!;
  return { ...b, receipts: [{ ...log, calls: calls.map(([v, r]) => signedCall(v, r)) }] };
}

/** A published `opentab-evidence/v1` bundle: two transactions and one receipt log with one call. */
export function bundleJson(): EvidenceBundle {
  const v = encodeVoucherV1(voucher);
  const r = encodeReceiptV1(receipt);
  return {
    format: 'opentab-evidence/v1',
    network: 'testnet',
    genesis: TESTNET_GENESIS,
    bureau: `<${BUREAU_INDEX},0>`,
    generatedAt: '2026-11-19T11:00:00Z',
    run: { id: 'demo-2026-11-19', label: 'STAGED: Lapse is a team-owned defaulter' },
    transactions: [
      { hash: OPEN_TAB_TX, kind: 'openTab', label: 'Scout opens a tab with Meter' },
      { hash: SETTLE_TX, kind: 'settleTab', label: 'Scout settles cycle 0' },
    ],
    lines: [],
    tabs: [{ tabId: '3', openTx: OPEN_TAB_TX, settlements: [SETTLE_TX] }],
    receipts: [
      {
        format: 'opentab-receipts/v1',
        genesis: TESTNET_GENESIS,
        bureau: `<${BUREAU_INDEX},0>`,
        tabId: '3',
        buyerKey: toHex(ed25519PublicKey(SESSION_SEED)),
        sellerKey: toHex(ed25519PublicKey(SELLER_SEED)),
        calls: [{ voucher: toHex(v), voucherSig: toHex(ed25519Sign(v, SESSION_SEED)), receipt: toHex(r), receiptSig: toHex(ed25519Sign(r, SELLER_SEED)) }],
      },
    ],
  };
}

/** TEST ONLY: an EVM buyer session key (spec §1.2) on Base Sepolia. */
export const EVM_SECRET = new Uint8Array(32).fill(0x45);
export const EVM_KEY_ID: ExternalKeyId = secp256k1KeyId(secp256k1PublicKey(EVM_SECRET), 'eip155:84532');

/** {@link bundleJson} for a line that pins {@link EVM_KEY_ID}: its vouchers are signed EIP-191 and the log names the key id. */
export function evmBundleJson(): EvidenceBundle {
  const b = bundleJson();
  const log = b.receipts[0]!;
  const v = encodeVoucherV1(voucher);
  return {
    ...b,
    receipts: [
      {
        ...log,
        buyerKey: toHex(EVM_KEY_ID.publicKey),
        buyerKeyId: toHex(encodeExternalKeyId(EVM_KEY_ID)),
        calls: log.calls.map((c) => ({ ...c, voucherSig: toHex(secp256k1SignEip191(v, EVM_SECRET)) })),
      },
    ],
  };
}
