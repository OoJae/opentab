/**
 * EVM keys and the CIS-8 `ethereum-personal-sign` binding proof (src/evm.ts).
 *
 * The vectors in test/fixtures/cis8-evm-canonical.json were recorded from the hosted Agent Registry
 * MCP (`build_cis8_canonical_bytes`, testnet) and from viem 2.58.0 (address, EIP-191 digest and
 * signature of the TEST-ONLY key). viem is not a dependency of this package: the live cross-checks
 * against viem, over random keys, run in packages/erc8004-export/test/codecEvm.test.ts. The session
 * signatures (spec §2.0) are checked here against the recorded viem signature and against
 * @noble/curves called directly, and in vectors.test.ts against the "evm" objects of spec/vectors.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import {
  accountAddressFromBase58,
  BASE_SEPOLIA_CAIP2,
  cis8EvmCanonicalMessage,
  cis8EvmProofDigest,
  compressSecp256k1,
  decodeRegisterExternalKeyParams,
  decompressSecp256k1,
  eip191Digest,
  eip191Message,
  encodeCis8EvmRegisterParams,
  encodeExternalKeyId,
  evmAddress,
  evmAddressEqual,
  evmAddressOfKeyId,
  evmSelector,
  fromHex,
  isEip155Namespace,
  isSecp256k1PublicKey,
  KEY_TYPE_SECP256K1_COMPRESSED,
  keccak256,
  parseEthereumSignature,
  parseEvmAddress,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  SECP256K1_N,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  secp256k1VerifyEip191,
  sha256,
  toChecksumAddress,
  toHex,
  utf8,
  verifyCis8EvmProof,
} from '../src/index.js';

interface Vector {
  name: string;
  seed?: string;
  account: string;
  accountHex?: string;
  publicKeyCompressed: string;
  address: string;
  canonicalHex: string;
  digest?: string;
  signature?: string;
}
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'cis8-evm-canonical.json'), 'utf8')) as {
  vectors: Vector[];
  keys: { name: string; publicKeyCompressed: string; address: string }[];
};
const TEST_ONLY = FIXTURE.vectors[0]!;

describe('keccak256', () => {
  it('is Keccak-256 (not SHA3-256)', () => {
    expect(toHex(keccak256(new Uint8Array()))).toBe('c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
    expect(toHex(keccak256(utf8('abc')))).toBe('4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
    expect(toHex(keccak256(utf8('a'), utf8('bc')))).toBe(toHex(keccak256(utf8('abc'))));
  });

  it('gives the 4-byte selectors of the registries', () => {
    expect(toHex(evmSelector('getVersion()'))).toBe('0d8e6e2c');
    expect(toHex(evmSelector('transfer(address,uint256)'))).toBe('a9059cbb');
  });

  it('derives the TEST-ONLY secret from its seed', () => {
    expect(toHex(keccak256(utf8(TEST_ONLY.seed!)))).toBe('08635c8dd5946bb589ae91cc5c869660f1812a6ff0ad825e98a2c93dcdb52d8d');
  });
});

describe('secp256k1 compressed keys and addresses', () => {
  const all = [...FIXTURE.vectors, ...FIXTURE.keys];

  it.each(all.map((v) => [v.name, v] as const))('%s: compress(decompress(pk33)) round-trips and the address matches', (_name, v) => {
    const pk33 = fromHex(v.publicKeyCompressed, 33);
    const pk65 = decompressSecp256k1(pk33);
    expect(pk65.length).toBe(65);
    expect(pk65[0]).toBe(4);
    expect(toHex(compressSecp256k1(pk65))).toBe(v.publicKeyCompressed);
    expect(evmAddress(pk33)).toBe(v.address);
    expect(evmAddress(pk65)).toBe(v.address);
    expect(isSecp256k1PublicKey(pk33)).toBe(true);
    expect(isSecp256k1PublicKey(pk65)).toBe(true);
  });

  it('refuses malformed keys', () => {
    const pk33 = fromHex(TEST_ONLY.publicKeyCompressed, 33);
    expect(() => decompressSecp256k1(pk33.subarray(1))).toThrow(/33 bytes/);
    expect(() => decompressSecp256k1(Uint8Array.of(0x04, ...pk33.subarray(1)))).toThrow(/prefix/);
    // x = 5: 5^3 + 7 = 132 has no square root mod p.
    const offCurve = new Uint8Array(33);
    offCurve[0] = 2;
    offCurve[32] = 5;
    expect(() => decompressSecp256k1(offCurve)).toThrow(/not on the curve/);
    const fieldOverflow = new Uint8Array(33).fill(0xff);
    fieldOverflow[0] = 2;
    expect(() => decompressSecp256k1(fieldOverflow)).toThrow(/field/);
    const pk65 = decompressSecp256k1(pk33);
    const bent = Uint8Array.from(pk65);
    bent[64] = bent[64]! ^ 1;
    expect(() => compressSecp256k1(bent)).toThrow(/not on the curve/);
    expect(isSecp256k1PublicKey(bent)).toBe(false);
  });

  it('flips the parity prefix to the other y', () => {
    const pk33 = fromHex(TEST_ONLY.publicKeyCompressed, 33);
    const other = Uint8Array.from(pk33);
    other[0] = pk33[0] === 2 ? 3 : 2;
    const a = decompressSecp256k1(pk33);
    const b = decompressSecp256k1(other);
    expect(toHex(a.subarray(1, 33))).toBe(toHex(b.subarray(1, 33)));
    expect(toHex(a.subarray(33))).not.toBe(toHex(b.subarray(33)));
  });

  it('checksums and parses EIP-55 addresses', () => {
    // EIP-55's own examples.
    for (const a of ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB']) {
      expect(toChecksumAddress(parseEvmAddress(a))).toBe(a);
      expect(toChecksumAddress(parseEvmAddress(a.toLowerCase()))).toBe(a);
    }
    expect(() => parseEvmAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD')).toThrow(/checksum/);
    expect(() => parseEvmAddress('5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toThrow(/0x/);
    expect(evmAddressEqual(TEST_ONLY.address, TEST_ONLY.address.toLowerCase())).toBe(true);
  });
});

describe('EIP-191 personal_sign', () => {
  it('prefixes the decimal byte length', () => {
    const m = fromHex('deadbeef');
    expect(toHex(eip191Message(m))).toBe(`${toHex(utf8('\x19Ethereum Signed Message:\n4'))}deadbeef`);
    expect(toHex(eip191Digest(m))).toBe(toHex(keccak256(eip191Message(m))));
  });
});

describe('the CIS-8 ethereum-personal-sign proof', () => {
  it.each(FIXTURE.vectors.map((v) => [v.name, v] as const))('%s: the canonical bytes equal the hosted MCP builder’s', (_name, v) => {
    const account = accountAddressFromBase58(v.account);
    if (v.accountHex !== undefined) expect(toHex(account)).toBe(v.accountHex);
    const input = { account, externalKey: secp256k1KeyId(fromHex(v.publicKeyCompressed, 33)) };
    const m = cis8EvmCanonicalMessage(input);
    expect(m.length).toBe(217);
    expect(toHex(m)).toBe(v.canonicalHex);
    expect(toHex(cis8EvmProofDigest(input))).toBe(toHex(eip191Digest(m)));
    if (v.digest !== undefined) expect(toHex(cis8EvmProofDigest(input))).toBe(v.digest);
  });

  it('pins the key id as eip155:84532 / secp256k1-compressed / pk33, compressing an uncompressed key', () => {
    const pk33 = fromHex(TEST_ONLY.publicKeyCompressed, 33);
    const id = secp256k1KeyId(decompressSecp256k1(pk33));
    expect(id).toEqual({ namespace: BASE_SEPOLIA_CAIP2, keyType: KEY_TYPE_SECP256K1_COMPRESSED, publicKey: pk33 });
    expect(toHex(encodeExternalKeyId(id))).toBe(
      '0c0000006569703135353a383435333214000000736563703235366b312d636f6d707265737365642100000002d12fa56d4216f8f58cdd296fd5115f3898eaacd96b74ce03d2afa142e22f4dde',
    );
    expect(evmAddressOfKeyId(id)).toBe(TEST_ONLY.address);
    expect(() => secp256k1KeyId(pk33, 'ccdtab:session-v1')).toThrow(/eip155/);
    expect(() => evmAddressOfKeyId({ ...id, keyType: 'ed25519' })).toThrow(/not an EVM key/);
    // The namespace rule is the contract's is_eip155_namespace: a chain id, no leading zero.
    for (const namespace of ['eip155:', 'eip155:01', 'eip155:0x14a34']) {
      expect(() => evmAddressOfKeyId({ ...id, namespace }), namespace).toThrow(/not an EVM key/);
      expect(() => cis8EvmCanonicalMessage({ account: accountAddressFromBase58(TEST_ONLY.account), externalKey: { ...id, namespace } }), namespace).toThrow(/ethereum-personal-sign/);
    }
  });

  it('encodes the registerExternalKey parameter with the 65-byte signature', () => {
    const id = secp256k1KeyId(fromHex(TEST_ONLY.publicKeyCompressed, 33));
    const sig = fromHex(TEST_ONLY.signature!, 65);
    const param = encodeCis8EvmRegisterParams(id, sig);
    const decoded = decodeRegisterExternalKeyParams(param);
    expect(decoded.externalKey).toEqual(id);
    expect(decoded.proof.scheme).toBe(PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN);
    expect(toHex(decoded.proof.signature)).toBe(TEST_ONLY.signature);
    expect(decoded.metadata).toEqual([]);
    // key id (77) + String(scheme) (26) + Bytestring(sig) (4 + 65) + u32 0 (4).
    expect(param.length).toBe(77 + 26 + 69 + 4);
  });

  it('refuses signatures the CIS-8 module would refuse', () => {
    const sig = fromHex(TEST_ONLY.signature!, 65);
    expect(parseEthereumSignature(sig).recovery).toBe(1);
    expect(() => parseEthereumSignature(sig.subarray(0, 64))).toThrow(/65 bytes/);
    // High S: s' = n − s.
    const s = BigInt(`0x${toHex(sig.subarray(32, 64))}`);
    const high = Uint8Array.from(sig);
    high.set(fromHex((SECP256K1_N - s).toString(16).padStart(64, '0'), 32), 32);
    expect(() => parseEthereumSignature(high)).toThrow(/low-S/);
    const badV = Uint8Array.from(sig);
    badV[64] = 2;
    expect(() => parseEthereumSignature(badV)).toThrow(/v must be/);
    const v0 = Uint8Array.from(sig);
    v0[64] = 0;
    expect(parseEthereumSignature(v0).recovery).toBe(0);
    const id = secp256k1KeyId(fromHex(TEST_ONLY.publicKeyCompressed, 33));
    expect(() => encodeCis8EvmRegisterParams(id, high)).toThrow(/low-S/);
  });

  it('verifies the recorded viem proof, and nothing else, with verifyCis8EvmProof', () => {
    const id = secp256k1KeyId(fromHex(TEST_ONLY.publicKeyCompressed, 33));
    const input = { account: accountAddressFromBase58(TEST_ONLY.account), externalKey: id };
    const sig = fromHex(TEST_ONLY.signature!, 65);
    expect(verifyCis8EvmProof(input, sig)).toBe(true);
    // v 0/1 is accepted as 27/28 is; the other recovery id names another key.
    expect(verifyCis8EvmProof(input, Uint8Array.of(...sig.subarray(0, 64), sig[64]! - 27))).toBe(true);
    expect(verifyCis8EvmProof(input, Uint8Array.of(...sig.subarray(0, 64), sig[64] === 27 ? 28 : 27))).toBe(false);
    // Another account, another contract, another namespace, the 64-byte session form, a flipped bit.
    expect(verifyCis8EvmProof({ ...input, account: new Uint8Array(32).fill(1) }, sig)).toBe(false);
    expect(verifyCis8EvmProof({ ...input, contract: { index: 9n, subindex: 0n } }, sig)).toBe(false);
    expect(verifyCis8EvmProof({ ...input, externalKey: secp256k1KeyId(id.publicKey, 'eip155:1') }, sig)).toBe(false);
    expect(verifyCis8EvmProof(input, sig.subarray(0, 64))).toBe(false);
    const flipped = Uint8Array.from(sig);
    flipped[5] = flipped[5]! ^ 1;
    expect(verifyCis8EvmProof(input, flipped)).toBe(false);
    // Not an EVM key id: refused without throwing.
    expect(verifyCis8EvmProof({ ...input, externalKey: { ...id, namespace: 'ccdtab:session-v1' } }, sig)).toBe(false);
    expect(verifyCis8EvmProof({ ...input, externalKey: { namespace: 'eip155:84532', keyType: 'ed25519', publicKey: new Uint8Array(32) } }, sig)).toBe(false);
  });
});

describe('EIP-191 session signatures (spec §2.0)', () => {
  const secret = keccak256(utf8(TEST_ONLY.seed!));
  const pk33 = fromHex(TEST_ONLY.publicKeyCompressed, 33);
  const otherSecret = keccak256(utf8('opentab TEST-ONLY seed: another evm key'));
  const big = (b: Uint8Array) => BigInt(`0x${toHex(b)}`);
  const be32 = (x: bigint) => fromHex(x.toString(16).padStart(64, '0'), 32);
  // Messages of the lengths that change the decimal length prefix, and a ccd-tab-sized one.
  const messages = [0, 1, 9, 10, 99, 100, 172, 1000].map((n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + n) & 0xff));

  it('derives the compressed key and the address of the TEST-ONLY secret', () => {
    expect(toHex(secp256k1PublicKey(secret))).toBe(TEST_ONLY.publicKeyCompressed);
    expect(evmAddress(secp256k1PublicKey(secret))).toBe(TEST_ONLY.address);
  });

  it('signs as viem signs: the r‖s of the recorded viem proof over the CIS-8 canonical bytes', () => {
    const viem = fromHex(TEST_ONLY.signature!, 65);
    const sig = secp256k1SignEip191(fromHex(TEST_ONLY.canonicalHex), secret);
    expect(sig.length).toBe(64);
    expect(toHex(sig)).toBe(toHex(viem.subarray(0, 64)));
    expect(secp256k1VerifyEip191(sig, fromHex(TEST_ONLY.canonicalHex), pk33)).toBe(true);
  });

  it.each(messages.map((m) => [m.length, m] as const))('round-trips a %i-byte message, deterministically and low-S', (_n, m) => {
    const sig = secp256k1SignEip191(m, secret);
    expect(sig.length).toBe(64);
    expect(toHex(secp256k1SignEip191(m, secret))).toBe(toHex(sig));
    expect(big(sig.subarray(32)) <= SECP256K1_N / 2n).toBe(true);
    expect(secp256k1VerifyEip191(sig, m, pk33)).toBe(true);
    // The same check with @noble/curves directly, over the EIP-191 digest.
    expect(secp256k1.verify(sig, eip191Digest(m), pk33, { prehash: false, format: 'compact' })).toBe(true);
    // Another key, another message, or a flipped bit does not verify.
    expect(secp256k1VerifyEip191(sig, m, secp256k1PublicKey(otherSecret))).toBe(false);
    expect(secp256k1VerifyEip191(sig, Uint8Array.of(...m, 0), pk33)).toBe(false);
    const flipped = Uint8Array.from(sig);
    flipped[10] = flipped[10]! ^ 1;
    expect(secp256k1VerifyEip191(flipped, m, pk33)).toBe(false);
  });

  it('signs the EIP-191 digest, not the raw message or its SHA-256', () => {
    const m = utf8('CCD-TAB/v1/voucher');
    const sig = secp256k1SignEip191(m, secret);
    expect(secp256k1.verify(sig, eip191Digest(m), pk33, { prehash: false, format: 'compact' })).toBe(true);
    expect(secp256k1.verify(sig, keccak256(m), pk33, { prehash: false, format: 'compact' })).toBe(false);
    expect(secp256k1.verify(sig, sha256(m), pk33, { prehash: false, format: 'compact' })).toBe(false);
  });

  it('refuses a high S, which is otherwise a valid signature', () => {
    const m = utf8('high s');
    const sig = secp256k1SignEip191(m, secret);
    const high = Uint8Array.from(sig);
    high.set(be32(SECP256K1_N - big(sig.subarray(32))), 32);
    expect(secp256k1.verify(high, eip191Digest(m), pk33, { prehash: false, lowS: false, format: 'compact' })).toBe(true);
    expect(secp256k1VerifyEip191(high, m, pk33)).toBe(false);
  });

  it('refuses malformed signatures and keys without throwing', () => {
    const m = utf8('shapes');
    const sig = secp256k1SignEip191(m, secret);
    const withV = Uint8Array.of(...sig, 0x1b);
    expect(secp256k1VerifyEip191(withV, m, pk33)).toBe(false);
    expect(secp256k1VerifyEip191(sig.subarray(0, 63), m, pk33)).toBe(false);
    const zeroR = Uint8Array.from(sig);
    zeroR.fill(0, 0, 32);
    expect(secp256k1VerifyEip191(zeroR, m, pk33)).toBe(false);
    const zeroS = Uint8Array.from(sig);
    zeroS.fill(0, 32);
    expect(secp256k1VerifyEip191(zeroS, m, pk33)).toBe(false);
    // r or s at n or above: out of range, as libsecp256k1's compact parser says.
    for (const [at, value] of [[0, SECP256K1_N], [0, (1n << 256n) - 1n], [32, SECP256K1_N], [32, (1n << 256n) - 1n]] as const) {
      const out = Uint8Array.from(sig);
      out.set(be32(value), at);
      expect(secp256k1VerifyEip191(out, m, pk33)).toBe(false);
    }
    // Keys: the uncompressed form, a 04 prefix on 33 bytes, an x with no point, an x outside the field.
    expect(secp256k1VerifyEip191(sig, m, decompressSecp256k1(pk33))).toBe(false);
    expect(secp256k1VerifyEip191(sig, m, Uint8Array.of(0x04, ...pk33.subarray(1)))).toBe(false);
    const offCurve = new Uint8Array(33);
    offCurve[0] = 2;
    offCurve[32] = 5;
    expect(secp256k1VerifyEip191(sig, m, offCurve)).toBe(false);
    const fieldOverflow = new Uint8Array(33).fill(0xff);
    fieldOverflow[0] = 2;
    expect(secp256k1VerifyEip191(sig, m, fieldOverflow)).toBe(false);
    expect(secp256k1VerifyEip191(sig, m, pk33.subarray(1))).toBe(false);
    expect(secp256k1VerifyEip191(null as unknown as Uint8Array, m, pk33)).toBe(false);
    expect(secp256k1VerifyEip191(sig, 'shapes' as unknown as Uint8Array, pk33)).toBe(false);
  });

  it('refuses secrets outside 1..n-1', () => {
    const m = utf8('secrets');
    expect(() => secp256k1SignEip191(m, secret.subarray(1))).toThrow(/32 bytes/);
    expect(() => secp256k1SignEip191(m, new Uint8Array(32))).toThrow(/1\.\.n-1/);
    expect(() => secp256k1SignEip191(m, be32(SECP256K1_N))).toThrow(/1\.\.n-1/);
    expect(() => secp256k1PublicKey(be32(SECP256K1_N + 1n))).toThrow(/1\.\.n-1/);
    expect(secp256k1VerifyEip191(secp256k1SignEip191(m, be32(SECP256K1_N - 1n)), m, secp256k1PublicKey(be32(SECP256K1_N - 1n)))).toBe(true);
  });
});

describe('eip155 namespaces (the contract\'s is_eip155_namespace)', () => {
  it.each([
    ['eip155:1', true],
    ['eip155:84532', true],
    ['eip155:8453', true],
    [`eip155:${'9'.repeat(32)}`, true],
    [`eip155:1${'0'.repeat(31)}`, true],
    [`eip155:1${'0'.repeat(32)}`, false],
    ['eip155:', false],
    ['eip155:0', false],
    ['eip155:01', false],
    ['eip155:-1', false],
    ['eip155:+1', false],
    ['eip155:1 ', false],
    ['eip155:1\n', false],
    [' eip155:1', false],
    ['eip155:0x1', false],
    ['eip155:\uff11', false],
    ['EIP155:1', false],
    ['eip155 :1', false],
    ['ccdtab:session-v1', false],
  ] as const)('%j -> %s', (ns, ok) => {
    expect(isEip155Namespace(ns)).toBe(ok);
    const pk33 = fromHex(TEST_ONLY.publicKeyCompressed, 33);
    if (ok) expect(secp256k1KeyId(pk33, ns).namespace).toBe(ns);
    else expect(() => secp256k1KeyId(pk33, ns)).toThrow(/eip155/);
  });
});
