/**
 * @opentab/codec's EVM helpers (packages/codec/src/evm.ts) against viem 2.58.0 over many keys: the
 * compressed key, the address, the EIP-191 digest, and the CIS-8 proof viem signs (65 bytes, low S,
 * recovering the key's address). viem is a dependency of this package, not of the codec.
 */
import {
  accountAddressFromBase58,
  cis8EvmCanonicalMessage,
  cis8EvmProofDigest,
  compressSecp256k1,
  decompressSecp256k1,
  eip191Digest,
  encodeCis8EvmRegisterParams,
  evmAddress,
  fromHex,
  keccak256,
  parseEthereumSignature,
  secp256k1KeyId,
  toHex,
  utf8,
} from '@opentab/codec';
import { hashMessage, type Hex, recoverMessageAddress, recoverPublicKey } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

const OWNER = accountAddressFromBase58('3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG');
const secrets = Array.from({ length: 24 }, (_, i) => `0x${toHex(keccak256(utf8(`opentab TEST-ONLY codec evm vector ${i}`)))}` as Hex);

describe('codec EVM helpers agree with viem', () => {
  it.each(secrets.map((s, i) => [i, s] as const))('key %i: compressed key, address and EIP-191 digest', (_i, secret) => {
    const account = privateKeyToAccount(secret);
    const pk65 = fromHex(account.publicKey, 65);
    const pk33 = compressSecp256k1(pk65);
    expect(toHex(decompressSecp256k1(pk33))).toBe(toHex(pk65));
    expect(evmAddress(pk33)).toBe(account.address);
    const m = utf8(`message for ${secret}`);
    expect(`0x${toHex(eip191Digest(m))}`).toBe(hashMessage({ raw: m }));
  });

  it.each(secrets.slice(0, 8).map((s, i) => [i, s] as const))('key %i: the CIS-8 proof viem signs is accepted and recovers the key', async (_i, secret) => {
    const account = privateKeyToAccount(secret);
    const keyId = secp256k1KeyId(fromHex(account.publicKey, 65));
    const input = { account: OWNER, externalKey: keyId };
    const m = cis8EvmCanonicalMessage(input);
    expect(m.length).toBe(217);
    expect(`0x${toHex(cis8EvmProofDigest(input))}`).toBe(hashMessage({ raw: m }));
    const sig = fromHex(await account.signMessage({ message: { raw: m } }), 65);
    expect(() => parseEthereumSignature(sig)).not.toThrow();
    expect(await recoverMessageAddress({ message: { raw: m }, signature: `0x${toHex(sig)}` })).toBe(account.address);
    const recovered = await recoverPublicKey({ hash: `0x${toHex(cis8EvmProofDigest(input))}`, signature: `0x${toHex(sig)}` });
    expect(toHex(compressSecp256k1(fromHex(recovered, 65)))).toBe(toHex(keyId.publicKey));
    expect(encodeCis8EvmRegisterParams(keyId, sig).length).toBe(176);
  });
});
