/**
 * EVM key files (src/evmKey.ts) with TEST-ONLY keys written to a temporary directory: the public
 * part never carries the private key, the mode is checked, and the signer matches the file.
 */
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { EVM_KEY_FORMAT, loadEvmSigner, parseEvmKeyPublic, readEvmKeyPublic } from '../src/evmKey.js';
import { METER_KEY, SCOUT_KEY, type TestKey } from './world.js';

const fileOf = (k: TestKey, over: Record<string, unknown> = {}) =>
  JSON.stringify({ format: EVM_KEY_FORMAT, name: 'test-erc8004', chain: 'eip155:84532', address: k.address, publicKeyCompressed: `0x${toHex(k.pk33)}`, privateKey: k.secret, createdAt: '2026-12-05T00:00:00.000Z', ...over });

async function write(text: string, mode = 0o600): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'evmkey-'));
  const file = join(dir, 'test-erc8004.evm.json');
  await writeFile(file, text, { mode });
  await chmod(file, mode);
  return file;
}

describe('EVM key files', () => {
  it('reads the public part only', async () => {
    const pub = await readEvmKeyPublic(await write(fileOf(SCOUT_KEY)));
    expect(pub.address).toBe(SCOUT_KEY.address);
    expect(toHex(pub.publicKeyCompressed)).toBe(toHex(SCOUT_KEY.pk33));
    expect(pub.keyId.keyType).toBe('secp256k1-compressed');
    expect(JSON.stringify(pub, (_k, v: unknown) => (v instanceof Uint8Array ? toHex(v) : v))).not.toContain(SCOUT_KEY.secret.slice(2));
  });

  it('refuses a file others can read, a wrong address, another chain or format', async () => {
    await expect(readEvmKeyPublic(await write(fileOf(SCOUT_KEY), 0o644))).rejects.toThrow(/chmod 600/);
    expect(() => parseEvmKeyPublic(fileOf(SCOUT_KEY, { address: METER_KEY.address }), 'f')).toThrow(/not the public key's address/);
    expect(() => parseEvmKeyPublic(fileOf(SCOUT_KEY, { chain: 'eip155:1' }), 'f')).toThrow(/chain/);
    expect(() => parseEvmKeyPublic(fileOf(SCOUT_KEY, { format: 'x' }), 'f')).toThrow(EVM_KEY_FORMAT);
  });

  it('loads a signer whose key matches the file, and refuses one that does not', async () => {
    const signer = await loadEvmSigner(await write(fileOf(SCOUT_KEY)));
    expect(signer.address).toBe(SCOUT_KEY.address);
    expect((await signer.signMessageRaw(new Uint8Array([1, 2, 3]))).length).toBe(65);
    expect(Object.values(signer).some((v) => typeof v === 'string' && v.includes(SCOUT_KEY.secret.slice(2)))).toBe(false);
    await expect(loadEvmSigner(await write(fileOf(SCOUT_KEY, { privateKey: METER_KEY.secret })))).rejects.toThrow(/does not match/);
    await expect(loadEvmSigner(await write(fileOf(SCOUT_KEY, { privateKey: 'nope' })))).rejects.toThrow(/privateKey is not/);
  });
});
