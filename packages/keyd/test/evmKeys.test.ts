/**
 * EVM buyer session keys (secp256k1, spec §1.2 and §2.0) in keyd: the secret, its signatures
 * against the spec vectors and the CIS-8 fixture, `opentab-keyd-key/v2` key files, the role
 * restrictions and the CLI.
 */
import { promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  accountAddressToBase58,
  BASE_SEPOLIA_CAIP2,
  cis8EvmCanonicalMessage,
  decodeRegisterExternalKeyParams,
  eip191Digest,
  evmAddress,
  fromHex,
  KEY_TYPE_SECP256K1_COMPRESSED,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  SECP256K1_N,
  SECP256K1_P,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1VerifyEip191,
  SESSION_KEY_NAMESPACE,
  TESTNET_CIS8,
  toHex,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { type CliIo, runCli } from '../src/cli.js';
import { KeydError } from '../src/errors.js';
import { keyFromSecp256k1Secret, keyFromSeed, keyInfo, keyTypeOfId, verifiesUnderKey } from '../src/keys/key.js';
import { generateKeyFile, KEY_FILE_FORMAT, KEY_FILE_FORMAT_V2, keyFilePath, loadKeyDir, readKeyFile } from '../src/keys/keyfile.js';
import { Secp256k1Secret } from '../src/keys/secret.js';
import { BUYER_SEED, EVM_PUB, EVM_SECRET, tempDir, testBytes32 } from './helpers.js';

interface EvmVector {
  name: string;
  bytes: string;
  evm?: { secret: string; public_key_compressed: string; address: string; eip191_digest: string; signature: string };
}

function vectors(name: string): EvmVector[] {
  return JSON.parse(readFileSync(new URL(`../../../spec/vectors/${name}.json`, import.meta.url), 'utf8')) as EvmVector[];
}

const CIS8_FIXTURE = JSON.parse(
  readFileSync(new URL('../../codec/test/fixtures/cis8-evm-canonical.json', import.meta.url), 'utf8'),
) as { vectors: { name: string; accountHex?: string; publicKeyCompressed: string; canonicalHex: string; digest?: string; signature?: string }[] };

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

function throwsCode(fn: () => unknown, code: string): void {
  expect(fn).toThrow(expect.objectContaining({ code }));
}

// -----------------------------------------------------------------------------------------------
// An independent public key recovery (affine secp256k1 arithmetic), to check the recovery byte of
// a CIS-8 proof without the code under test.

type Point = { x: bigint; y: bigint } | null;
const G: Point = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
const mod = (a: bigint, m: bigint): bigint => ((a % m) + m) % m;
function inv(a: bigint, m: bigint): bigint {
  let [r0, r1, t0, t1] = [mod(a, m), m, 1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [t0, t1] = [t1, t0 - q * t1];
  }
  return mod(t0, m);
}
function add(a: Point, b: Point): Point {
  if (a === null) return b;
  if (b === null) return a;
  const P = SECP256K1_P;
  let l: bigint;
  if (a.x === b.x) {
    if (mod(a.y + b.y, P) === 0n) return null;
    l = mod(3n * a.x * a.x * inv(2n * a.y, P), P);
  } else {
    l = mod((b.y - a.y) * inv(b.x - a.x, P), P);
  }
  const x = mod(l * l - a.x - b.x, P);
  return { x, y: mod(l * (a.x - x) - a.y, P) };
}
function mul(k: bigint, p: Point): Point {
  let out: Point = null;
  let q = p;
  for (let e = k; e > 0n; e >>= 1n) {
    if (e & 1n) out = add(out, q);
    q = add(q, q);
  }
  return out;
}
const big = (b: Uint8Array): bigint => BigInt(`0x${toHex(b)}`);
/** The compressed public key that signed `digest` with the 65-byte `r‖s‖v`. */
function recover(digest: Uint8Array, sig: Uint8Array): Uint8Array {
  const P = SECP256K1_P;
  const r = big(sig.subarray(0, 32));
  const s = big(sig.subarray(32, 64));
  const v = sig[64]!;
  expect([27, 28]).toContain(v);
  let y = 1n;
  const y2 = mod(r * r * r + 7n, P);
  for (let e = (P + 1n) / 4n, b = y2; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) y = (y * b) % P;
  if ((y & 1n) !== BigInt(v - 27)) y = P - y;
  const e = mod(big(digest), SECP256K1_N);
  const q = mul(inv(r, SECP256K1_N), add(mul(s, { x: r, y }), mul(mod(-e, SECP256K1_N), G)));
  if (q === null) throw new Error('no key');
  return fromHex(`${q.y & 1n ? '03' : '02'}${q.x.toString(16).padStart(64, '0')}`, 33);
}

// -----------------------------------------------------------------------------------------------

describe('Secp256k1Secret', () => {
  it('holds the TEST-ONLY key of the spec vectors: 33-byte compressed public key and its address', () => {
    const secret = new Secp256k1Secret(EVM_SECRET);
    const evm = vectors('VoucherV1')[0]!.evm!;
    expect(toHex(EVM_SECRET)).toBe(evm.secret);
    expect(secret.keyType).toBe('secp256k1');
    expect(toHex(secret.publicKey)).toBe(evm.public_key_compressed);
    expect(evmAddress(secret.publicKey)).toBe(evm.address);
  });

  it('signs exactly the `evm` signatures of spec/vectors over the message bytes (EIP-191, r‖s, low S)', () => {
    const secret = new Secp256k1Secret(EVM_SECRET);
    let checked = 0;
    for (const name of ['VoucherV1', 'TabAgreementV1', 'CloseVoucherV1']) {
      for (const c of vectors(name)) {
        if (c.evm === undefined) continue;
        const bytes = fromHex(c.bytes);
        expect(toHex(eip191Digest(bytes)), c.name).toBe(c.evm.eip191_digest);
        const sig = secret.sign(bytes);
        expect(toHex(sig), c.name).toBe(c.evm.signature);
        expect(big(sig.subarray(32)) <= SECP256K1_N / 2n).toBe(true);
        expect(secp256k1VerifyEip191(sig, bytes, secret.publicKey)).toBe(true);
        checked++;
      }
    }
    expect(checked).toBe(5);
  });

  it('signs the CIS-8 proof of the fixture: 65 bytes r‖s‖v with v = 28', () => {
    const fixture = CIS8_FIXTURE.vectors.find((v) => v.name === 'TEST-ONLY')!;
    const secret = new Secp256k1Secret(EVM_SECRET);
    const keyId = secp256k1KeyId(secret.publicKey, BASE_SEPOLIA_CAIP2);
    const canonical = cis8EvmCanonicalMessage({ account: fromHex(fixture.accountHex!, 32), externalKey: keyId });
    expect(toHex(canonical)).toBe(fixture.canonicalHex);
    expect(toHex(eip191Digest(canonical))).toBe(fixture.digest);
    const proof = secret.signCis8Proof(canonical);
    expect(proof).toHaveLength(65);
    expect(toHex(proof)).toBe(fixture.signature);
    expect(proof[64]).toBe(0x1c);
    expect(proof.subarray(0, 64)).toEqual(secret.sign(canonical));
  });

  it('gives each CIS-8 proof the recovery byte that recovers its own key (both parities)', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 8; i++) {
      const secret = new Secp256k1Secret(testBytes32(`evm proof key ${i}`));
      const canonical = cis8EvmCanonicalMessage({ account: testBytes32(`owner ${i}`), externalKey: secp256k1KeyId(secret.publicKey) });
      const proof = secret.signCis8Proof(canonical);
      seen.add(proof[64]!);
      expect(recover(eip191Digest(canonical), proof)).toEqual(secret.publicKey);
    }
    expect([...seen].sort()).toEqual([27, 28]);
  });

  it('never exposes the secret through JSON, inspect or string conversion', () => {
    const secret = new Secp256k1Secret(EVM_SECRET);
    const hex = toHex(EVM_SECRET);
    expect(JSON.stringify(secret)).toBe(JSON.stringify({ publicKey: toHex(EVM_PUB) }));
    expect(inspect(secret)).toBe(`Secp256k1Secret(${toHex(EVM_PUB)})`);
    expect(inspect({ nested: { secret } }, { depth: 5 })).not.toContain(hex);
    expect(String(secret)).not.toContain(hex);
    const key = keyFromSecp256k1Secret('evm', 'buyer', EVM_SECRET);
    expect(JSON.stringify(key)).not.toContain(hex);
    expect(inspect(key, { depth: 5 })).not.toContain(hex);
  });

  it('copies the secret, wipes it on destroy, and refuses malformed secrets', () => {
    const input = Uint8Array.from(EVM_SECRET);
    const secret = new Secp256k1Secret(input);
    input.fill(0);
    expect(secret.exportSecret()).toEqual(EVM_SECRET);
    secret.destroy();
    expect(secret.exportSecret()).toEqual(new Uint8Array(32));
    expect(() => secret.sign(new Uint8Array([1]))).toThrow();
    for (const bad of [new Uint8Array(31), new Uint8Array(33), new Uint8Array(32), fromHex(SECP256K1_N.toString(16), 32)]) {
      throwsCode(() => new Secp256k1Secret(bad), 'key_file_invalid');
    }
  });
});

describe('EVM key ids', () => {
  it('a secp256k1 key is bound under eip155:<chain id> as secp256k1-compressed, 33 bytes', () => {
    const key = keyFromSecp256k1Secret('evm', 'buyer', EVM_SECRET);
    expect(key.keyId).toEqual({ namespace: 'eip155:84532', keyType: KEY_TYPE_SECP256K1_COMPRESSED, publicKey: EVM_PUB });
    expect(keyFromSecp256k1Secret('evm', 'buyer', EVM_SECRET, 'eip155:1').keyId.namespace).toBe('eip155:1');
    expect(keyTypeOfId(key.keyId)).toBe('secp256k1');
    expect(keyTypeOfId(keyFromSeed('b', 'buyer', BUYER_SEED).keyId)).toBe('ed25519');
    expect(keyTypeOfId(keyFromSeed('a', 'attestor', BUYER_SEED).keyId)).toBe('ed25519');
    expect(keyTypeOfId({ ...key.keyId, namespace: 'solana:x' })).toBeNull();
    expect(keyInfo(key)).toEqual({
      name: 'evm',
      role: 'buyer',
      publicKey: toHex(EVM_PUB),
      keyId: { namespace: 'eip155:84532', keyType: KEY_TYPE_SECP256K1_COMPRESSED, publicKey: toHex(EVM_PUB) },
      keyIdHash: toHex(key.keyIdHash),
      keyType: 'secp256k1',
      address: evmAddress(EVM_PUB),
    });
    // An ed25519 key's description is unchanged: no keyType, no address.
    expect(Object.keys(keyInfo(keyFromSeed('b', 'buyer', BUYER_SEED))).sort()).toEqual(['keyId', 'keyIdHash', 'name', 'publicKey', 'role']);
  });

  it('verifies a signature in the scheme of the key id only', () => {
    const evm = keyFromSecp256k1Secret('evm', 'buyer', EVM_SECRET);
    const ed = keyFromSeed('b', 'buyer', BUYER_SEED);
    const m = new Uint8Array([1, 2, 3]);
    expect(verifiesUnderKey(evm.keyId, evm.secret.sign(m), m)).toBe(true);
    expect(verifiesUnderKey(ed.keyId, ed.secret.sign(m), m)).toBe(true);
    expect(verifiesUnderKey(evm.keyId, ed.secret.sign(m), m)).toBe(false);
    expect(verifiesUnderKey({ ...evm.keyId, namespace: SESSION_KEY_NAMESPACE }, evm.secret.sign(m), m)).toBe(false);
    expect(verifiesUnderKey(evm.keyId, evm.secret.sign(m), new Uint8Array([1, 2]))).toBe(false);
  });

  it('only a buyer key may be secp256k1, under an eip155 namespace', () => {
    for (const role of ['seller', 'attestor', 'ci-attestor'] as const) {
      throwsCode(() => keyFromSecp256k1Secret('k', role, EVM_SECRET), 'role_forbidden');
    }
    for (const ns of ['eip155:0', 'eip155:01', 'eip155:', 'eip155:1a', `eip155:${'1'.repeat(33)}`, 'solana:5eykt4', 'ccdtab:session-v1']) {
      throwsCode(() => keyFromSecp256k1Secret('k', 'buyer', EVM_SECRET, ns), 'invalid_params');
    }
  });
});

// -----------------------------------------------------------------------------------------------

async function writeKey(dir: string, name: string, body: Record<string, unknown>, mode = 0o600): Promise<string> {
  const file = path.join(dir, `${name}.key.json`);
  await fsp.writeFile(file, JSON.stringify(body), { mode });
  await fsp.chmod(file, mode);
  return file;
}

function v2Body(name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: KEY_FILE_FORMAT_V2,
    name,
    role: 'buyer',
    keyType: 'secp256k1',
    namespace: 'eip155:84532',
    secret: toHex(EVM_SECRET),
    publicKey: toHex(EVM_PUB),
    address: evmAddress(EVM_PUB),
    createdAt: '2026-12-06T00:00:00.000Z',
    ...over,
  };
}

describe('opentab-keyd-key/v2 key files', () => {
  it('generates a v2 file (0600) and reads back the same key', async () => {
    const dir = path.join(await tempDir(), 'keyd');
    const key = await generateKeyFile(dir, 'evm-buyer', 'buyer', { keyType: 'secp256k1', namespace: 'eip155:84532', now: new Date('2026-12-06T00:00:00Z') });
    const file = keyFilePath(dir, 'evm-buyer');
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    const body = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, string>;
    expect(Object.keys(body)).toEqual(['format', 'name', 'role', 'keyType', 'namespace', 'secret', 'publicKey', 'address', 'createdAt']);
    expect(body).toMatchObject({ format: 'opentab-keyd-key/v2', name: 'evm-buyer', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:84532', createdAt: '2026-12-06T00:00:00.000Z' });
    expect(secp256k1PublicKey(fromHex(body.secret!, 32))).toEqual(key.secret.publicKey);
    expect(body.publicKey).toBe(toHex(key.secret.publicKey));
    expect(body.address).toBe(evmAddress(key.secret.publicKey));
    const loaded = await readKeyFile(file);
    expect(loaded.secret.keyType).toBe('secp256k1');
    expect(loaded.secret.publicKey).toEqual(key.secret.publicKey);
    expect(loaded.keyId).toEqual(key.keyId);
    expect(loaded.keyIdHash).toEqual(key.keyIdHash);
    // The default namespace is Base Sepolia; another chain id is kept.
    expect((await generateKeyFile(dir, 'evm-default', 'buyer', { keyType: 'secp256k1' })).keyId.namespace).toBe('eip155:84532');
    expect((await readKeyFile(keyFilePath(dir, 'evm-default'))).keyId.namespace).toBe('eip155:84532');
    await generateKeyFile(dir, 'evm-main', 'buyer', { keyType: 'secp256k1', namespace: 'eip155:1' });
    expect((await readKeyFile(keyFilePath(dir, 'evm-main'))).keyId.namespace).toBe('eip155:1');
  });

  it('loads v1 and v2 files side by side, v1 unchanged', async () => {
    const dir = await tempDir();
    await writeKey(dir, 'evm', v2Body('evm'));
    await generateKeyFile(dir, 'scout', 'buyer');
    await generateKeyFile(dir, 'shop', 'seller');
    const keys = await loadKeyDir(dir);
    expect(keys.map((k) => [k.name, k.secret.keyType, k.keyId.namespace])).toEqual([
      ['evm', 'secp256k1', 'eip155:84532'],
      ['scout', 'ed25519', SESSION_KEY_NAMESPACE],
      ['shop', 'ed25519', SESSION_KEY_NAMESPACE],
    ]);
    const v1 = JSON.parse(await fsp.readFile(keyFilePath(dir, 'scout'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(v1)).toEqual(['format', 'name', 'role', 'seed', 'publicKey', 'createdAt']);
    expect(v1.format).toBe(KEY_FILE_FORMAT);
    // The same EVM key twice is refused, as for ed25519 keys.
    await writeKey(dir, 'evm2', v2Body('evm2'));
    await expectCode(loadKeyDir(dir), 'key_file_invalid');
  });

  it('refuses corrupt v2 files', async () => {
    const dir = await tempDir();
    const other = secp256k1PublicKey(testBytes32('another evm key'));
    const lower = evmAddress(EVM_PUB).toLowerCase();
    const cases: [string, Record<string, unknown>][] = [
      ['pub', v2Body('pub', { publicKey: toHex(other) })],
      ['addr', v2Body('addr', { address: evmAddress(other) })],
      ['case', v2Body('case', { address: lower })],
      ['extra', v2Body('extra', { note: 'x' })],
      ['nokt', (({ keyType: _k, ...rest }) => rest)(v2Body('nokt'))],
      ['edkt', v2Body('edkt', { keyType: 'ed25519' })],
      ['ns0', v2Body('ns0', { namespace: 'eip155:0' })],
      ['nslead', v2Body('nslead', { namespace: 'eip155:084532' })],
      ['nssol', v2Body('nssol', { namespace: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' })],
      ['zero', v2Body('zero', { secret: '00'.repeat(32) })],
      ['order', v2Body('order', { secret: SECP256K1_N.toString(16) })],
      ['short', v2Body('short', { secret: toHex(EVM_SECRET).slice(2) })],
      ['upper', v2Body('upper', { secret: toHex(EVM_SECRET).toUpperCase() })],
      ['uncompressed', v2Body('uncompressed', { publicKey: `04${toHex(EVM_PUB).slice(2)}${'00'.repeat(32)}` })],
      ['renamed', v2Body('original')],
      ['v1shape', { ...v2Body('v1shape'), format: KEY_FILE_FORMAT }],
    ];
    for (const [name, body] of cases) {
      const file = await writeKey(dir, name, body);
      await expect(readKeyFile(file), name).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'key_file_invalid');
    }
    const open = await writeKey(dir, 'open', v2Body('open'), 0o644);
    await expectCode(readKeyFile(open), 'insecure_permissions');
  });

  it('refuses a v2 file whose role is not buyer (role_forbidden)', async () => {
    const dir = await tempDir();
    for (const role of ['seller', 'attestor', 'ci-attestor']) {
      const file = await writeKey(dir, role, v2Body(role, { role }));
      await expectCode(readKeyFile(file), 'role_forbidden');
    }
  });

  it('generates a secp256k1 key only for the buyer role, and a namespace only for a secp256k1 key', async () => {
    const dir = await tempDir();
    for (const role of ['seller', 'attestor', 'ci-attestor'] as const) {
      await expectCode(generateKeyFile(dir, role, role, { keyType: 'secp256k1' }), 'role_forbidden');
    }
    await expectCode(generateKeyFile(dir, 'bad-ns', 'buyer', { keyType: 'secp256k1', namespace: 'eip155:0' }), 'invalid_params');
    await expectCode(generateKeyFile(dir, 'ed-ns', 'buyer', { namespace: 'eip155:1' }), 'invalid_params');
    expect((await fsp.readdir(dir)).filter((f) => f.endsWith('.key.json'))).toEqual([]);
  });
});

// -----------------------------------------------------------------------------------------------

function io(env: NodeJS.ProcessEnv = {}): CliIo & { out: string; err: string } {
  const sink = {
    out: '',
    err: '',
    env,
    stdout: (t: string) => {
      sink.out += t;
    },
    stderr: (t: string) => {
      sink.err += t;
    },
  };
  return sink;
}

describe('opentab-keyd CLI with EVM keys', () => {
  it('create --key-type secp256k1 --namespace eip155:84532 --role buyer <name> writes a v2 file and prints only public values', async () => {
    const dir = path.join(await tempDir(), 'keys');
    const t = io({ KEYD_KEY_DIR: dir });
    expect(await runCli(['create', '--key-type', 'secp256k1', '--namespace', 'eip155:84532', '--role', 'buyer', 'evm-buyer'], t)).toBe(0);
    const out = JSON.parse(t.out) as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(['address', 'externalKeyId', 'externalKeyIdHex', 'file', 'keyType', 'name', 'publicKey', 'role', 'sessionKeyHash']);
    expect(out).toMatchObject({ name: 'evm-buyer', role: 'buyer', keyType: 'secp256k1', externalKeyId: { namespace: 'eip155:84532', keyType: KEY_TYPE_SECP256K1_COMPRESSED } });
    const file = JSON.parse(await fsp.readFile(path.join(dir, 'evm-buyer.key.json'), 'utf8')) as Record<string, string>;
    expect(t.out).not.toContain(file.secret);
    expect(file.format).toBe(KEY_FILE_FORMAT_V2);
    expect(out.publicKey).toBe(file.publicKey);
    expect(out.address).toBe(file.address);

    // keygen takes the same flags; an ed25519 key's output is unchanged.
    const k = io({ KEYD_KEY_DIR: dir });
    expect(await runCli(['keygen', '--role', 'buyer', '--name', 'evm2', '--key-type', 'secp256k1'], k)).toBe(0);
    expect(JSON.parse(k.out)).toMatchObject({ keyType: 'secp256k1', externalKeyId: { namespace: 'eip155:84532' } });
    const ed = io({ KEYD_KEY_DIR: dir });
    expect(await runCli(['create', '--role', 'seller', 'shop'], ed)).toBe(0);
    expect(Object.keys(JSON.parse(ed.out)).sort()).toEqual(['externalKeyId', 'externalKeyIdHex', 'file', 'name', 'publicKey', 'role', 'sessionKeyHash']);
  });

  it('create refuses a secp256k1 key for other roles and bad arguments', async () => {
    const dir = await tempDir();
    for (const role of ['seller', 'attestor', 'ci-attestor']) {
      const t = io({ KEYD_KEY_DIR: dir });
      expect(await runCli(['create', '--key-type', 'secp256k1', '--role', role, `k-${role}`], t)).toBe(1);
      expect(t.err).toMatch(/role_forbidden/);
    }
    const cases = [
      ['create', '--key-type', 'rsa', '--role', 'buyer', 'x'],
      ['create', '--key-type', 'secp256k1', '--namespace', 'eip155:0', '--role', 'buyer', 'x'],
      ['create', '--namespace', 'eip155:1', '--role', 'buyer', 'x'],
      ['create', '--role', 'buyer'],
      ['create', '--role', 'buyer', 'a', 'b'],
      ['create', '--role', 'buyer', '--name', 'x', 'y'],
      ['keygen', '--role', 'buyer', 'positional'],
    ];
    for (const args of cases) {
      const t = io({ KEYD_KEY_DIR: dir });
      expect(await runCli(args, t), args.join(' ')).toBe(1);
    }
    expect((await fsp.readdir(dir)).filter((f) => f.endsWith('.key.json'))).toEqual([]);
  });

  it('cis8-proof signs the ethereum-personal-sign proof for an EVM key and builds the registerExternalKey parameter', async () => {
    const dir = await tempDir();
    await writeKey(dir, 'evm', v2Body('evm'));
    const fixture = CIS8_FIXTURE.vectors.find((v) => v.name === 'TEST-ONLY')!;
    const account = fromHex(fixture.accountHex!, 32);
    const t = io();
    expect(await runCli(['cis8-proof', '--key', 'evm', '--account', accountAddressToBase58(account), '--key-dir', dir], t)).toBe(0);
    const out = JSON.parse(t.out) as Record<string, string>;
    expect(out).toMatchObject({
      proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
      contract: '<12801,0>',
      address: evmAddress(EVM_PUB),
      canonicalBytes: fixture.canonicalHex,
      signature: fixture.signature,
    });
    expect(t.out).not.toContain(toHex(EVM_SECRET));
    const params = decodeRegisterExternalKeyParams(fromHex(out.registerExternalKeyParameter!));
    expect(params.externalKey).toEqual(secp256k1KeyId(EVM_PUB));
    expect(params.proof).toEqual({ scheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, signature: fromHex(fixture.signature!, 65) });
    expect(params.metadata).toEqual([]);
    // Another contract changes the canonical bytes, and the proof still recovers the key.
    const custom = io();
    expect(await runCli(['cis8-proof', '--key', 'evm', '--account', accountAddressToBase58(account), '--key-dir', dir, '--contract', '9,0'], custom)).toBe(0);
    const c = JSON.parse(custom.out) as Record<string, string>;
    expect(c.canonicalBytes).not.toBe(fixture.canonicalHex);
    expect(c.canonicalBytes).toBe(toHex(cis8EvmCanonicalMessage({ account, externalKey: secp256k1KeyId(EVM_PUB), contract: { index: 9n, subindex: 0n } })));
    expect(recover(eip191Digest(fromHex(c.canonicalBytes!)), fromHex(c.signature!, 65))).toEqual(EVM_PUB);
    expect(TESTNET_CIS8).toEqual({ index: 12801n, subindex: 0n });
  });
});
