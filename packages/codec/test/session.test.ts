/**
 * Buyer session keys (src/session.ts, spec §1.2, §2.0): the scheme follows the pinned
 * ExternalKeyId, with the acceptance rule of `ExternalKeyId::buyer_session_key` in
 * contracts/tab_bureau/src/types.rs, and a signature of one scheme never verifies under a key of
 * the other.
 */
import { describe, expect, it } from 'vitest';
import {
  ATTESTOR_KEY_NAMESPACE,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  ConsentAttestationV1Codec,
  commitmentId,
  concatBytes,
  decompressSecp256k1,
  type ExternalKeyId,
  ed25519KeyId,
  ed25519Sign,
  fromHex,
  KEY_TYPE_ED25519,
  LimitV1Codec,
  LineTermsV1Codec,
  MESSAGE_CODECS,
  ReceiptV1Codec,
  ReportV1Codec,
  SESSION_KEY_NAMESPACE,
  type SessionMessageCodec,
  secp256k1SignEip191,
  sessionKeyScheme,
  TabAgreementV1Codec,
  VoucherV1Codec,
  verifySessionSignature,
} from '../src/index.js';
import {
  BUYER_EVM_KEY,
  BUYER_EVM_PUB,
  BUYER_EVM_SECRET,
  BUYER_SESSION_KEY,
  BUYER_SESSION_PUB,
  BUYER_SESSION_SEED,
  SELLER_SESSION_KEY,
  sampleAgreement,
  sampleClose,
  sampleVoucher,
} from './helpers.js';

const withKey = (key: ExternalKeyId, patch: Partial<ExternalKeyId>): ExternalKeyId => ({ ...key, ...patch });
const evmPk = (prefix: number) => Uint8Array.of(prefix, ...BUYER_EVM_PUB.subarray(1));
/** x = 5 has no point on secp256k1 (5^3 + 7 is not a square mod p). */
const OFF_CURVE = Uint8Array.of(0x02, ...new Uint8Array(31), 5);

describe('sessionKeyScheme: the forms of a buyer session key', () => {
  const cases: [string, ExternalKeyId, 'ed25519' | 'secp256k1' | null][] = [
    ['ccdtab:session-v1 / ed25519 / 32 bytes', BUYER_SESSION_KEY, 'ed25519'],
    ['a seller key id (same form)', SELLER_SESSION_KEY, 'ed25519'],
    ['an attestor key id', ed25519KeyId(BUYER_SESSION_PUB, ATTESTOR_KEY_NAMESPACE), null],
    ['ed25519 with 31 bytes', withKey(BUYER_SESSION_KEY, { publicKey: BUYER_SESSION_PUB.subarray(1) }), null],
    ['ed25519 with 33 bytes', withKey(BUYER_SESSION_KEY, { publicKey: Uint8Array.of(...BUYER_SESSION_PUB, 0) }), null],
    ['key type Ed25519', withKey(BUYER_SESSION_KEY, { keyType: 'Ed25519' }), null],
    ['namespace ccdtab:session-v2', withKey(BUYER_SESSION_KEY, { namespace: 'ccdtab:session-v2' }), null],
    ['ed25519 under eip155:84532', withKey(BUYER_SESSION_KEY, { namespace: 'eip155:84532' }), null],
    ['eip155:84532 / secp256k1-compressed / 33 bytes', BUYER_EVM_KEY, 'secp256k1'],
    ['another chain, eip155:1', withKey(BUYER_EVM_KEY, { namespace: 'eip155:1' }), 'secp256k1'],
    ['a 32-digit chain id', withKey(BUYER_EVM_KEY, { namespace: `eip155:${'9'.repeat(32)}` }), 'secp256k1'],
    ['a 33-digit chain id', withKey(BUYER_EVM_KEY, { namespace: `eip155:${'9'.repeat(33)}` }), null],
    ['chain id 0', withKey(BUYER_EVM_KEY, { namespace: 'eip155:0' }), null],
    ['a leading zero', withKey(BUYER_EVM_KEY, { namespace: 'eip155:084532' }), null],
    ['secp256k1-compressed under ccdtab:session-v1', withKey(BUYER_EVM_KEY, { namespace: SESSION_KEY_NAMESPACE }), null],
    ['prefix 03', withKey(BUYER_EVM_KEY, { publicKey: evmPk(0x03) }), 'secp256k1'],
    ['prefix 04 on 33 bytes', withKey(BUYER_EVM_KEY, { publicKey: evmPk(0x04) }), null],
    ['prefix 00', withKey(BUYER_EVM_KEY, { publicKey: evmPk(0x00) }), null],
    ['32 bytes', withKey(BUYER_EVM_KEY, { publicKey: BUYER_EVM_PUB.subarray(1) }), null],
    [
      'secp256k1-uncompressed / 65 bytes',
      withKey(BUYER_EVM_KEY, { keyType: 'secp256k1-uncompressed', publicKey: decompressSecp256k1(BUYER_EVM_PUB) }),
      null,
    ],
    ['secp256k1-compressed with 65 bytes', withKey(BUYER_EVM_KEY, { publicKey: decompressSecp256k1(BUYER_EVM_PUB) }), null],
    ['key type ed25519 under eip155', withKey(BUYER_EVM_KEY, { keyType: KEY_TYPE_ED25519 }), null],
    // The form is all the contract checks; an x with no point fails at verification.
    ['an x with no point on the curve', withKey(BUYER_EVM_KEY, { publicKey: OFF_CURVE }), 'secp256k1'],
  ];

  it.each(cases)('%s', (_name, key, scheme) => {
    expect(sessionKeyScheme(key)).toBe(scheme);
  });

  it('is null for values that are not key ids', () => {
    expect(sessionKeyScheme(null as unknown as ExternalKeyId)).toBeNull();
    expect(sessionKeyScheme({ namespace: SESSION_KEY_NAMESPACE, keyType: KEY_TYPE_ED25519 } as unknown as ExternalKeyId)).toBeNull();
    expect(sessionKeyScheme({ ...BUYER_SESSION_KEY, publicKey: [...BUYER_SESSION_PUB] } as unknown as ExternalKeyId)).toBeNull();
    expect(sessionKeyScheme({ ...BUYER_EVM_KEY, namespace: 84532 } as unknown as ExternalKeyId)).toBeNull();
  });
});

describe('verifySessionSignature: the scheme follows the pinned key', () => {
  const m = VoucherV1Codec.encode(sampleVoucher());
  const edSig = ed25519Sign(m, BUYER_SESSION_SEED);
  const evmSig = secp256k1SignEip191(m, BUYER_EVM_SECRET);

  it('ed25519 key: the ed25519 signature verifies, the EIP-191 one does not', () => {
    expect(verifySessionSignature(BUYER_SESSION_KEY, edSig, m)).toBe(true);
    expect(verifySessionSignature(BUYER_SESSION_KEY, evmSig, m)).toBe(false);
    expect(verifySessionSignature(BUYER_SESSION_KEY, edSig, concatBytes(m, Uint8Array.of(0)))).toBe(false);
  });

  it('EVM key: the EIP-191 signature verifies, the ed25519 one does not', () => {
    expect(verifySessionSignature(BUYER_EVM_KEY, evmSig, m)).toBe(true);
    expect(verifySessionSignature(BUYER_EVM_KEY, edSig, m)).toBe(false);
    expect(verifySessionSignature(BUYER_EVM_KEY, evmSig, concatBytes(m, Uint8Array.of(0)))).toBe(false);
  });

  it('the chain id has no role in verification', () => {
    expect(verifySessionSignature(withKey(BUYER_EVM_KEY, { namespace: 'eip155:1' }), evmSig, m)).toBe(true);
  });

  it('verifies nothing under a key id that is not a buyer session key', () => {
    expect(verifySessionSignature(ed25519KeyId(BUYER_SESSION_PUB, ATTESTOR_KEY_NAMESPACE), edSig, m)).toBe(false);
    const uncompressed = withKey(BUYER_EVM_KEY, { keyType: 'secp256k1-uncompressed', publicKey: decompressSecp256k1(BUYER_EVM_PUB) });
    expect(verifySessionSignature(uncompressed, evmSig, m)).toBe(false);
    expect(verifySessionSignature(withKey(BUYER_EVM_KEY, { publicKey: OFF_CURVE }), evmSig, m)).toBe(false);
    expect(verifySessionSignature(withKey(BUYER_EVM_KEY, { keyType: 'secp256k1' }), evmSig, m)).toBe(false);
  });

  it('refuses a 65-byte r‖s‖v and never throws on malformed input', () => {
    expect(verifySessionSignature(BUYER_EVM_KEY, Uint8Array.of(...evmSig, 0x1b), m)).toBe(false);
    expect(verifySessionSignature(null as unknown as ExternalKeyId, evmSig, m)).toBe(false);
    expect(verifySessionSignature(BUYER_EVM_KEY, null as unknown as Uint8Array, m)).toBe(false);
    expect(verifySessionSignature(BUYER_SESSION_KEY, edSig, null as unknown as Uint8Array)).toBe(false);
  });

  it('passes the ed25519 options through: a small-order key verifies only under ZIP-215', () => {
    const identity = fromHex('0100000000000000000000000000000000000000000000000000000000000000', 32);
    const universal = concatBytes(identity, new Uint8Array(32));
    const key = ed25519KeyId(identity);
    expect(verifySessionSignature(key, universal, m)).toBe(false);
    expect(verifySessionSignature(key, universal, m, { strict: false })).toBe(true);
  });
});

describe('verifySession on the messages a buyer session key signs', () => {
  const buyerSigned: [string, SessionMessageCodec<any>, () => object][] = [
    ['TabAgreementV1', TabAgreementV1Codec, sampleAgreement],
    ['VoucherV1', VoucherV1Codec, sampleVoucher],
    ['CloseVoucherV1', CloseVoucherV1Codec, () => sampleClose(3)],
  ];

  it.each(buyerSigned)('%s: either key, by its own scheme; verify keeps the raw ed25519 key', (_name, codec, sample) => {
    const value = sample();
    const bytes = codec.encode(value);
    const edSig = codec.sign(value, BUYER_SESSION_SEED);
    const evmSig = secp256k1SignEip191(bytes, BUYER_EVM_SECRET);
    expect(codec.verifySession(value, edSig, BUYER_SESSION_KEY)).toBe(true);
    expect(codec.verify(value, edSig, BUYER_SESSION_PUB)).toBe(true);
    expect(codec.verifySession(value, evmSig, BUYER_EVM_KEY)).toBe(true);
    expect(codec.verifySession(value, evmSig, BUYER_SESSION_KEY)).toBe(false);
    expect(codec.verifySession(value, edSig, BUYER_EVM_KEY)).toBe(false);
    // The raw-key verify is ed25519 only: a 33-byte key verifies nothing there.
    expect(codec.verify(value, evmSig, BUYER_EVM_PUB)).toBe(false);
    // Any other byte breaks it.
    const other = codec.decode(Uint8Array.from(bytes, (b, i) => (i === bytes.length - 1 ? b ^ 1 : b)));
    expect(codec.verifySession(other, evmSig, BUYER_EVM_KEY)).toBe(false);
  });

  it('the hash stays SHA-256 of the message whatever the key', () => {
    const v = sampleVoucher();
    expect(VoucherV1Codec.hash(v)).toEqual(commitmentId(v));
    expect(MESSAGE_CODECS.VoucherV1).toBe(VoucherV1Codec);
  });

  it('the other messages have no verifySession: seller and attestor signatures stay ed25519', () => {
    for (const codec of [LineTermsV1Codec, ConsentAttestationV1Codec, ReceiptV1Codec, CloseAckV1Codec, ReportV1Codec, LimitV1Codec]) {
      expect('verifySession' in codec, codec.name).toBe(false);
    }
    for (const codec of [TabAgreementV1Codec, VoucherV1Codec, CloseVoucherV1Codec]) {
      expect('verifySession' in codec, codec.name).toBe(true);
    }
  });
});
