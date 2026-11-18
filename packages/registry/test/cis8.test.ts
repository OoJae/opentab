import { describe, expect, it } from 'vitest';
import {
  ATTESTOR_KEY_NAMESPACE,
  externalKeyId,
  externalKeyIdEquals,
  isKeyBoundTo,
  parseOwnerOfKeyResponse,
  registrationIsForKey,
  RegistryParseError,
  serializeExternalKeyId,
  sessionKeyId,
  SESSION_KEY_NAMESPACE,
  toHex,
} from '../src/index.js';
import { recorded } from './helpers.js';

const ACTIVE_KEY = externalKeyId('solana:devnet', 'ed25519', '34857e4061edfd2199c57641842cc08e73133691a71f2f2ead12777ea215c846');
const ACTIVE_OWNER = '4XvKUB5DupfotZED6ZCP1a1tVg3KCM65fsfq6cGUzGtX3TWsnX';
const REVOKED_KEY = externalKeyId('fetchai', 'secp256k1-compressed', '02218027c1fb12cba3a21a4110843b4e79ff56564458742d2a7c780de0d7c99afa');
const UNCOMPRESSED_7 = externalKeyId(
  'eip155:1',
  'secp256k1-uncompressed',
  '04187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539862ded8b4cadbdd615fc03ce9894f29c7b7207daec24a182f0cfd62f0d8d13cb',
);
const COMPRESSED_7 = externalKeyId('eip155:1', 'secp256k1-compressed', '03187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539');
const OWNER_7 = '3pxGzQLDuQ7aRy1Jvzz5HPwZ4kJVBstdcbEDkAtYYGCxcZQtyc';
const active = () => recorded('CIS-8.ownerOfKey', 'active (agent 882 external reference)');
const revoked = () => recorded('CIS-8.ownerOfKey', 'revoked');

describe('ExternalKeyId', () => {
  it('serializes namespace, key type and public key with u32 lengths', () => {
    expect(toHex(serializeExternalKeyId(externalKeyId('ns', 'ed25519', Uint8Array.of(0xaa, 0xbb))))).toBe(
      '020000006e73' + '0700000065643235353139' + '02000000aabb',
    );
  });

  it('builds OpenTab session keys and compares byte for byte', () => {
    const k = sessionKeyId(new Uint8Array(32).fill(7));
    expect(k.namespace).toBe(SESSION_KEY_NAMESPACE);
    expect(k.keyType).toBe('ed25519');
    expect(() => sessionKeyId(new Uint8Array(31))).toThrow();
    expect(externalKeyIdEquals(k, sessionKeyId('07'.repeat(32)))).toBe(true);
    expect(externalKeyIdEquals(k, { ...k, namespace: ATTESTOR_KEY_NAMESPACE })).toBe(false);
    expect(externalKeyIdEquals(k, { ...k, publicKey: k.publicKey.toUpperCase() })).toBe(true);
    expect(() => externalKeyId('ns', 'ed25519', 'zz')).toThrow();
  });
});

describe('ownerOfKey (recorded testnet responses)', () => {
  it('parses an active registration', () => {
    expect(parseOwnerOfKeyResponse(active())).toEqual({
      owner: ACTIVE_OWNER,
      externalKey: ACTIVE_KEY,
      proofScheme: 'solana-ed25519',
      metadata: [],
      status: 'Active',
      lastUpdated: 1790372060108n,
    });
  });

  it('parses a revoked registration with metadata (the live contract still returns it)', () => {
    const r = parseOwnerOfKeyResponse(revoked());
    expect(r?.status).toBe('Revoked');
    expect(r?.proofScheme).toBe('cosmos-secp256k1');
    expect(r?.metadata).toEqual([
      { key: 'role', value: 'spec-analyst' },
      { key: 'agent_id', value: 'aifleet:spec-analyst:11' },
      { key: 'callsign', value: 'CHART-11' },
    ]);
  });

  it('returns null for an unbound key', () => {
    expect(parseOwnerOfKeyResponse(recorded('CIS-8.ownerOfKey', 'unbound ccdtab session key'))).toBeNull();
  });

  it('returns the stored (canonical) key when queried with an uncompressed secp256k1 key', () => {
    // Agent 7's reference names the uncompressed key; CIS-8 stores and returns the compressed form.
    const reg = parseOwnerOfKeyResponse(recorded('CIS-8.ownerOfKey', 'uncompressed secp256k1 (agent 7 reference)'));
    expect(reg?.externalKey).toEqual(COMPRESSED_7);
    expect(reg?.owner).toBe(OWNER_7);
    expect(reg?.status).toBe('Active');
    expect(registrationIsForKey(reg!, UNCOMPRESSED_7)).toBe(false);
    expect(registrationIsForKey(reg!, COMPRESSED_7)).toBe(true);
    // The displacement check pins exact bytes, so the canonical match does not count.
    expect(isKeyBoundTo(reg, OWNER_7, UNCOMPRESSED_7)).toBe(false);
    expect(isKeyBoundTo(reg, OWNER_7, COMPRESSED_7)).toBe(true);
  });

  it('is strict: trailing bytes, truncation, unknown tags', () => {
    const b = active();
    expect(() => parseOwnerOfKeyResponse(Uint8Array.from([...b, 1]))).toThrow(/trailing/);
    for (let n = 0; n < b.length; n++) expect(() => parseOwnerOfKeyResponse(b.slice(0, n))).toThrow(RegistryParseError);
    expect(() => parseOwnerOfKeyResponse(Uint8Array.of(3))).toThrow(/unknown option tag/);
    const badStatus = Uint8Array.from(b);
    badStatus[b.length - 9] = 2;
    expect(() => parseOwnerOfKeyResponse(badStatus)).toThrow(/unknown status tag 2/);
  });
});

describe('displacement check (spec §3.4)', () => {
  it('accepts only an Active registration by the same owner for the byte-identical key', () => {
    const reg = parseOwnerOfKeyResponse(active());
    expect(isKeyBoundTo(reg, ACTIVE_OWNER, ACTIVE_KEY)).toBe(true);
    // Another owner (the key was displaced, or it never belonged to this owner).
    expect(isKeyBoundTo(reg, '3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta', ACTIVE_KEY)).toBe(false);
    // Same bytes under another namespace is a different key.
    expect(isKeyBoundTo(reg, ACTIVE_OWNER, { ...ACTIVE_KEY, namespace: SESSION_KEY_NAMESPACE })).toBe(false);
    expect(isKeyBoundTo(null, ACTIVE_OWNER, ACTIVE_KEY)).toBe(false);
  });

  it('rejects a revoked registration', () => {
    const reg = parseOwnerOfKeyResponse(revoked());
    expect(reg).not.toBeNull();
    expect(isKeyBoundTo(reg, reg!.owner, REVOKED_KEY)).toBe(false);
  });
});
