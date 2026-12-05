/**
 * ed25519 verification is strict RFC 8032 by default: a small-order public key cannot sign every
 * message at once. ZIP-215 (the contract's rules) is opt-in with `{ strict: false }`.
 */
import { describe, expect, it } from 'vitest';
import {
  concatBytes,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  ed25519VerifyAsync,
  fromHex,
  isStrictEd25519PublicKey,
  utf8,
  VoucherV1Codec,
  verifyCis8Canonical,
  verifyHello,
} from '../src/index.js';
import { BUYER_SESSION_PUB, BUYER_SESSION_SEED, sampleVoucher, testSeed } from './helpers.js';

/** The eight points of small order (the torsion subgroup), each canonically encoded. */
const SMALL_ORDER = [
  '0100000000000000000000000000000000000000000000000000000000000000', // the identity
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // order 2
  '0000000000000000000000000000000000000000000000000000000000000000', // order 4
  '0000000000000000000000000000000000000000000000000000000000000080', // order 4
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', // order 8
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa', // order 8
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', // order 8
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85', // order 8
].map((h) => fromHex(h, 32));

const IDENTITY = SMALL_ORDER[0] as Uint8Array;
/** R = the identity, S = 0: under ZIP-215 it verifies for any message with a small-order key. */
const UNIVERSAL = concatBytes(IDENTITY, new Uint8Array(32));

describe('ed25519 verification', () => {
  it('is strict by default: the universal forgery for a small-order key is refused, ZIP-215 accepts it', async () => {
    for (const message of [utf8('any message at all'), new Uint8Array(0), VoucherV1Codec.encode(sampleVoucher())]) {
      expect(ed25519Verify(UNIVERSAL, message, IDENTITY)).toBe(false);
      expect(ed25519Verify(UNIVERSAL, message, IDENTITY, { strict: true })).toBe(false);
      expect(ed25519Verify(UNIVERSAL, message, IDENTITY, { strict: false })).toBe(true);
      expect(await ed25519VerifyAsync(UNIVERSAL, message, IDENTITY)).toBe(false);
      expect(await ed25519VerifyAsync(UNIVERSAL, message, IDENTITY, { strict: false })).toBe(true);
    }
    // The message codecs, the handshake and the CIS-8 proof inherit the default.
    expect(VoucherV1Codec.verify(sampleVoucher(), UNIVERSAL, IDENTITY)).toBe(false);
    expect(VoucherV1Codec.verify(sampleVoucher(), UNIVERSAL, IDENTITY, { strict: false })).toBe(true);
    const externalKey = { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: IDENTITY };
    expect(verifyCis8Canonical({ account: new Uint8Array(32).fill(7), externalKey, proofScheme: 'solana-ed25519' }, UNIVERSAL)).toBe(false);
    expect(verifyHello({} as never, UNIVERSAL, IDENTITY)).toBe(false);
    expect(verifyHello({} as never, UNIVERSAL, IDENTITY, { strict: false })).toBe(true);
    expect(verifyCis8Canonical({ account: new Uint8Array(32).fill(7), externalKey, proofScheme: 'solana-ed25519' }, UNIVERSAL, { strict: false })).toBe(true);
  });

  it('verifies honest signatures the same under both rules', async () => {
    for (const label of ['a', 'b', 'c', 'd']) {
      const seed = testSeed(`strict check ${label}`);
      const message = utf8(`message ${label}`);
      const sig = ed25519Sign(message, seed);
      const pub = ed25519PublicKey(seed);
      expect(ed25519Verify(sig, message, pub)).toBe(true);
      expect(ed25519Verify(sig, message, pub, { strict: false })).toBe(true);
      expect(await ed25519VerifyAsync(sig, message, pub)).toBe(true);
      expect(ed25519Verify(sig, utf8('another message'), pub)).toBe(false);
    }
    const v = sampleVoucher();
    expect(VoucherV1Codec.verify(v, VoucherV1Codec.sign(v, BUYER_SESSION_SEED), BUYER_SESSION_PUB)).toBe(true);
  });

  it('isStrictEd25519PublicKey refuses the small-order points and non-canonical or invalid encodings', () => {
    for (const p of SMALL_ORDER) expect(isStrictEd25519PublicKey(p)).toBe(false);
    // The identity with the sign bit set, and y = p + 1: valid only under ZIP-215 decoding.
    expect(isStrictEd25519PublicKey(fromHex('0100000000000000000000000000000000000000000000000000000000000080', 32))).toBe(false);
    expect(isStrictEd25519PublicKey(fromHex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 32))).toBe(false);
    // Not a point; wrong lengths.
    expect(isStrictEd25519PublicKey(fromHex('02'.padEnd(64, '0'), 32))).toBe(false);
    expect(isStrictEd25519PublicKey(new Uint8Array(31))).toBe(false);
    expect(isStrictEd25519PublicKey(new Uint8Array(33))).toBe(false);
    expect(isStrictEd25519PublicKey('ab' as unknown as Uint8Array)).toBe(false);
    // Every seed's key is of prime order.
    expect(isStrictEd25519PublicKey(BUYER_SESSION_PUB)).toBe(true);
    for (let i = 0; i < 16; i++) expect(isStrictEd25519PublicKey(ed25519PublicKey(testSeed(`key ${i}`)))).toBe(true);
  });
});
