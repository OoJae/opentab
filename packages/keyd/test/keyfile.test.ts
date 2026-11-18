import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { ed25519PublicKey, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { KeydError } from '../src/errors.js';
import { keyFromSeed } from '../src/keys/key.js';
import { defaultKeyDir, generateKeyFile, KEY_FILE_FORMAT, keyFilePath, loadKeyDir, readKeyFile } from '../src/keys/keyfile.js';
import { Ed25519Secret } from '../src/keys/secret.js';
import { BUYER_SEED, tempDir, testSeed } from './helpers.js';

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

async function writeKey(dir: string, name: string, body: Record<string, unknown>, mode = 0o600): Promise<string> {
  const file = path.join(dir, `${name}.key.json`);
  await fsp.writeFile(file, JSON.stringify(body), { mode });
  await fsp.chmod(file, mode);
  return file;
}

function body(name: string, seed = BUYER_SEED, role = 'buyer'): Record<string, unknown> {
  return { format: KEY_FILE_FORMAT, name, role, seed: toHex(seed), publicKey: toHex(ed25519PublicKey(seed)), createdAt: '2026-11-18T00:00:00.000Z' };
}

describe('key files', () => {
  it('keygen writes a 0600 file in a 0700 directory and loads back the same key', async () => {
    const dir = path.join(await tempDir(), 'keyd');
    const key = await generateKeyFile(dir, 'scout', 'buyer');
    expect((await fsp.stat(dir)).mode & 0o777).toBe(0o700);
    const file = keyFilePath(dir, 'scout');
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    const loaded = await readKeyFile(file);
    expect(loaded.secret.publicKey).toEqual(key.secret.publicKey);
    expect(loaded.keyId.namespace).toBe('ccdtab:session-v1');
    const att = await generateKeyFile(dir, 'bureau', 'attestor');
    expect(att.keyId.namespace).toBe('ccdtab:attestor-v1');
    const all = await loadKeyDir(dir);
    expect(all.map((k) => k.name)).toEqual(['bureau', 'scout']);
  });

  it('never overwrites an existing key', async () => {
    const dir = await tempDir();
    await generateKeyFile(dir, 'scout', 'buyer');
    await expectCode(generateKeyFile(dir, 'scout', 'seller'), 'key_file_invalid');
  });

  it('refuses group/world-readable files and directories', async () => {
    const dir = await tempDir();
    await writeKey(dir, 'a', body('a'), 0o640);
    await expectCode(readKeyFile(path.join(dir, 'a.key.json')), 'insecure_permissions');
    await fsp.chmod(path.join(dir, 'a.key.json'), 0o604);
    await expectCode(readKeyFile(path.join(dir, 'a.key.json')), 'insecure_permissions');
    await fsp.chmod(path.join(dir, 'a.key.json'), 0o600);
    await fsp.chmod(dir, 0o755);
    await expectCode(loadKeyDir(dir), 'insecure_permissions');
    await expectCode(generateKeyFile(dir, 'b', 'buyer'), 'insecure_permissions');
  });

  it('refuses symlinks', async () => {
    const dir = await tempDir();
    const real = await writeKey(dir, 'real', body('real'));
    await fsp.symlink(real, path.join(dir, 'alias.key.json'));
    await expectCode(readKeyFile(path.join(dir, 'alias.key.json')), 'insecure_permissions');
  });

  it('refuses malformed files, a mismatched public key, a wrong file name and duplicate keys', async () => {
    const dir = await tempDir();
    const bad = await writeKey(dir, 'bad', { ...body('bad'), publicKey: toHex(ed25519PublicKey(testSeed('x'))) });
    await expectCode(readKeyFile(bad), 'key_file_invalid');
    const extra = await writeKey(dir, 'extra', { ...body('extra'), note: 'x' });
    await expectCode(readKeyFile(extra), 'key_file_invalid');
    const role = await writeKey(dir, 'role', body('role', BUYER_SEED, 'admin'));
    await expectCode(readKeyFile(role), 'key_file_invalid');
    const renamed = await writeKey(dir, 'renamed', body('original'));
    await expectCode(readKeyFile(renamed), 'key_file_invalid');
    const junk = path.join(dir, 'junk.key.json');
    await fsp.writeFile(junk, 'not json', { mode: 0o600 });
    await expectCode(readKeyFile(junk), 'key_file_invalid');
    const big = path.join(dir, 'big.key.json');
    await fsp.writeFile(big, 'x'.repeat(5000), { mode: 0o600 });
    await expectCode(readKeyFile(big), 'key_file_invalid');

    const dup = await tempDir();
    await writeKey(dup, 'one', body('one'));
    await writeKey(dup, 'two', body('two'));
    await expectCode(loadKeyDir(dup), 'key_file_invalid');
  });

  it('rejects unsafe key names', () => {
    for (const name of ['', '../x', 'A', 'a b', 'x'.repeat(65), '-x']) {
      expect(() => keyFilePath('/tmp', name)).toThrow(KeydError);
    }
  });

  it('defaults to ~/.opentab/keyd unless KEYD_KEY_DIR is set', () => {
    expect(defaultKeyDir({ KEYD_KEY_DIR: '/x/y' })).toBe('/x/y');
    expect(defaultKeyDir({})).toMatch(/\.opentab[/\\]keyd$/);
  });
});

describe('Ed25519Secret', () => {
  it('never exposes the seed through JSON, inspect or string conversion', () => {
    const secret = new Ed25519Secret(BUYER_SEED);
    const seedHex = toHex(BUYER_SEED);
    expect(JSON.stringify(secret)).not.toContain(seedHex);
    expect(inspect(secret)).not.toContain(seedHex);
    expect(inspect({ nested: { secret } }, { depth: 5 })).not.toContain(seedHex);
    expect(String(secret)).not.toContain(seedHex);
    const key = keyFromSeed('scout', 'buyer', BUYER_SEED);
    expect(JSON.stringify(key)).not.toContain(seedHex);
    expect(inspect(key, { depth: 5 })).not.toContain(seedHex);
  });

  it('wipes the seed on destroy and rejects malformed seeds', () => {
    const secret = new Ed25519Secret(BUYER_SEED);
    const before = secret.sign(new Uint8Array([1]));
    secret.destroy();
    expect(secret.exportSeed()).toEqual(new Uint8Array(32));
    expect(secret.sign(new Uint8Array([1]))).not.toEqual(before);
    expect(() => new Ed25519Secret(new Uint8Array(31))).toThrow(KeydError);
  });
});
