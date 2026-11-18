/**
 * Reference vectors computed by this TypeScript codec, in the spec §6 format, from the
 * TEST-ONLY seeds in helpers.ts. They are committed under test/fixtures/reference-vectors so
 * that (a) any change to an encoding shows up as a diff, and (b) the Rust side can check its
 * encoders against the same bytes. The Rust-generated vectors in spec/vectors stay the
 * source of truth; regenerate these with UPDATE_REFERENCE_VECTORS=1.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AnyFieldCodec,
  CloseVoucherV1Codec,
  ConsentAttestationV1Codec,
  ed25519PublicKey,
  ed25519Sign,
  fromHex,
  PROOF_SCHEME_SOLANA_ED25519,
  sha256,
  SESSION_KEY_NAMESPACE,
  TabAgreementV1Codec,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  TESTNET_CIS8004_MODULE_HEX,
  TESTNET_CIS8_MODULE_HEX,
  testnetGenesis,
  toHex,
  VoucherV1Codec,
  zeroHash,
} from '../src/index.js';
import {
  ATTESTOR_PUB,
  ATTESTOR_SEED,
  BUYER_OWNER,
  BUYER_SESSION_KEY,
  BUYER_SESSION_PUB,
  BUYER_SESSION_SEED,
  SELLER_SESSION_KEY,
  SELLER_SESSION_SEED,
  sampleAgreement,
  sampleAttestation,
  sampleClose,
  sampleCloseAck,
  sampleLimit,
  sampleLineTerms,
  sampleReceipt,
  sampleReport,
  sampleVoucher,
  testBytes32,
  testSeed,
} from './helpers.js';
import { toJsonExact, type VectorCase, type VectorKind, VECTOR_KINDS } from './vectors-lib.js';

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Codec value -> JSON `fields` (snake_case names, u64 as exact integers, bytes as hex). */
export function toFields(codec: AnyFieldCodec, value: unknown): unknown {
  const d = codec.desc;
  switch (d.kind) {
    case 'bool':
      return value ? 1 : 0;
    case 'bytes':
    case 'bytestring':
      return value;
    case 'contractAddress': {
      const c = value as { index: bigint; subindex: bigint };
      return { index: c.index, subindex: c.subindex };
    }
    case 'option':
      return value === null ? null : toFields(d.inner, value);
    case 'vec':
    case 'array':
      return (value as unknown[]).map((v) => toFields(d.inner, v));
    case 'struct':
      return Object.fromEntries(
        d.fields.map(([name, c]) => [snake(name), toFields(c, (value as Record<string, unknown>)[name])]),
      );
    case 'enum':
      if (d.name === 'StandingKey') {
        // The shape the Rust generator writes in spec/vectors/contract-types.json.
        const k = value as { kind: string; account?: Uint8Array; subjectKey?: Uint8Array };
        return k.kind === 'account' ? { variant: 'Account', value: k.account } : { variant: 'Subject', value: k.subjectKey };
      }
      return value;
    default:
      return value;
  }
}

function kind(name: string): VectorKind {
  const k = VECTOR_KINDS.find((x) => x.name === name);
  if (!k) throw new Error(`no vector kind ${name}`);
  return k;
}

function vectorCase(kindName: string, caseName: string, value: unknown, seed?: Uint8Array): VectorCase {
  const k = kind(kindName);
  const bytes = k.encode(value);
  const out: VectorCase = {
    // Every signer_seed below is a TEST-ONLY key: SHA-256 of a public label (helpers.ts).
    name: seed ? `${caseName} (TEST-ONLY key)` : caseName,
    fields: toFields(k.codec, value) as Record<string, unknown>,
    bytes: toHex(bytes),
    hash: toHex(sha256(bytes)),
  };
  if (seed) {
    out.signer_seed = toHex(seed);
    out.public_key = toHex(ed25519PublicKey(seed));
    out.signature = toHex(ed25519Sign(bytes, seed));
  }
  return out;
}

export function buildReferenceVectors(): Record<string, VectorCase[]> {
  const terms = sampleLineTerms();
  const attestation = sampleAttestation();
  const agreement = sampleAgreement();
  const voucher1 = { ...sampleVoucher(), seq: 1n, ackedCumulative: 0n, prevReceiptHash: zeroHash() };
  const voucher2 = sampleVoucher();
  const close1 = sampleClose(1);
  const close16 = sampleClose(16);
  const walletSeed = testSeed('agent wallet account key');

  return {
    LineTermsV1: [vectorCase('LineTermsV1', 'LineTermsV1 T0 line', terms, ATTESTOR_SEED)],
    ConsentAttestationV1: [vectorCase('ConsentAttestationV1', 'ConsentAttestationV1 T1', attestation, ATTESTOR_SEED)],
    TabAgreementV1: [
      vectorCase('TabAgreementV1', 'TabAgreementV1 signed by the buyer session key', agreement, BUYER_SESSION_SEED),
      vectorCase('TabAgreementV1', 'TabAgreementV1 signed by the seller session key', agreement, SELLER_SESSION_SEED),
    ],
    VoucherV1: [
      vectorCase('VoucherV1', 'VoucherV1 seq 1 (zero prev_receipt_hash)', voucher1, BUYER_SESSION_SEED),
      vectorCase('VoucherV1', 'VoucherV1 seq 2', voucher2, BUYER_SESSION_SEED),
    ],
    ReceiptV1: [vectorCase('ReceiptV1', 'ReceiptV1', sampleReceipt(), SELLER_SESSION_SEED)],
    CloseVoucherV1: [
      vectorCase('CloseVoucherV1', 'CloseVoucherV1 one lane', close1, BUYER_SESSION_SEED),
      vectorCase('CloseVoucherV1', 'CloseVoucherV1 sixteen lanes', close16, BUYER_SESSION_SEED),
    ],
    CloseAckV1: [vectorCase('CloseAckV1', 'CloseAckV1', sampleCloseAck(), SELLER_SESSION_SEED)],
    ReportV1: [vectorCase('ReportV1', 'ReportV1', sampleReport(), SELLER_SESSION_SEED)],
    LimitV1: [vectorCase('LimitV1', 'LimitV1', sampleLimit(), SELLER_SESSION_SEED)],
    SetAgentWalletMessage: [
      vectorCase(
        'SetAgentWalletMessage',
        'CIS-8004 setAgentWallet message (162 bytes)',
        {
          tokenId: 42n,
          owner: BUYER_OWNER,
          newWallet: testBytes32('agent wallet account'),
          walletSetNonce: 3n,
          deadline: 1_795_000_000_000n,
          contract: TESTNET_CIS8004,
          genesis: testnetGenesis(),
        },
        walletSeed,
      ),
    ],
    Cis8CanonicalMessage: [
      vectorCase(
        'Cis8CanonicalMessage',
        'CIS-8 canonical message for a ccdtab:session-v1 key (solana-ed25519)',
        {
          account: BUYER_OWNER,
          contract: TESTNET_CIS8,
          genesis: testnetGenesis(),
          externalNamespace: SESSION_KEY_NAMESPACE,
          externalKey: BUYER_SESSION_KEY,
          proofScheme: PROOF_SCHEME_SOLANA_ED25519,
        },
        BUYER_SESSION_SEED,
      ),
    ],
    RegisterSellerParams: [
      vectorCase('RegisterSellerParams', 'RegisterSellerParams', {
        sellerToken: 202n,
        sessionKey: SELLER_SESSION_KEY,
        policy: {
          maxTabLimit: 100_000_000n,
          minBuyerTier: 0,
          minBuyerK: 1,
          minCycleMs: 60_000n,
          maxCycleMs: 86_400_000n,
          maxNewTabsPerDay: 20,
          priceScheduleHash: testBytes32('price schedule'),
          admitBadgeInvalid: false,
        },
      }),
    ],
    OpenLineParams: [
      vectorCase('OpenLineParams', 'OpenLineParams', {
        terms,
        sessionKey: BUYER_SESSION_KEY,
        attestation,
        attestorKey: ATTESTOR_PUB,
        attestationSig: ConsentAttestationV1Codec.sign(attestation, ATTESTOR_SEED),
      }),
    ],
    OpenTabParams: [
      vectorCase('OpenTabParams', 'OpenTabParams', {
        agreement,
        buyerSig: TabAgreementV1Codec.sign(agreement, BUYER_SESSION_SEED),
        sellerSig: TabAgreementV1Codec.sign(agreement, SELLER_SESSION_SEED),
      }),
    ],
    SettleTabParams: [
      vectorCase('SettleTabParams', 'SettleTabParams with ack_sig', {
        close: close1,
        buyerSig: CloseVoucherV1Codec.sign(close1, BUYER_SESSION_SEED),
        ackSig: ed25519Sign(new Uint8Array(1), SELLER_SESSION_SEED),
      }),
      vectorCase('SettleTabParams', 'SettleTabParams without ack_sig', {
        close: close1,
        buyerSig: CloseVoucherV1Codec.sign(close1, BUYER_SESSION_SEED),
        ackSig: null,
      }),
    ],
    ReportDefaultParams: [
      vectorCase('ReportDefaultParams', 'ReportDefaultParams two lanes, relayed', {
        tabId: 3n,
        cycle: 4,
        vouchers: [0, 5].map((lane) => {
          const v = { ...voucher2, lane };
          return { voucher: v, sig: VoucherV1Codec.sign(v, BUYER_SESSION_SEED) };
        }),
        reportSig: ed25519Sign(new Uint8Array(2), SELLER_SESSION_SEED),
      }),
    ],
    CheckSpendParams: [vectorCase('CheckSpendParams', 'check_spend parameter', { tabId: 3n, amountAfter: 2_000_000n })],
    Config: [
      vectorCase('Config', 'Config (init parameter)', {
        genesis: testnetGenesis(),
        cis8004: TESTNET_CIS8004,
        cis8004Module: fromHex(TESTNET_CIS8004_MODULE_HEX),
        cis8: TESTNET_CIS8,
        cis8Module: fromHex(TESTNET_CIS8_MODULE_HEX),
        admin: testBytes32('admin account'),
        allowedIdps: [0, 3, 4, 5],
        attestors: [ATTESTOR_PUB],
        ciAttestors: [BUYER_SESSION_PUB],
        tierBase: [500_000_000n, 2_000_000_000n, 5_000_000_000n],
        maxSteps: 7,
        minStep: 100_000_000n,
        maxLanes: 16,
        settleWindowMs: 600_000n,
        flagTtlMs: 86_400_000n,
        minIdentityAgeMs: [0n, 0n, 0n],
      }),
    ],
  };
}

export function renderReferenceVectors(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(buildReferenceVectors()).map(([name, cases]) => [`${name}.json`, `${toJsonExact(cases)}\n`]),
  );
}

export function writeReferenceVectors(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(renderReferenceVectors())) writeFileSync(join(dir, file), text);
}
