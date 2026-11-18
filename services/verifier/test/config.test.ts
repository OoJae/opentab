import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { EEA_COUNTRIES } from '../src/policy.js';
import { parseSecret, readSecretFile, SecretFileError } from '../src/secrets.js';
import { ANCHOR, CI_OWNER } from './helpers.js';

const BASE = {
  BUREAU_CONTRACT: '<13000,0>',
  ANCHOR_ACCOUNT: ANCHOR,
  ATTESTOR_SEED_FILE: '/keys/attestor.seed',
  SUBJECT_HMAC_KEY_FILE: '/keys/subject-hmac.key',
  AUDIT_KEY_FILE: '/keys/audit.key',
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(BASE);
    expect(c).toMatchObject({
      host: '0.0.0.0',
      port: 8080,
      cvsUrl: 'http://cvs:8000',
      grpcHost: 'grpc.testnet.concordium.com',
      grpcPort: 20000,
      bureau: { index: 13000n, subindex: 0n },
      dbPath: '/data/verifier.sqlite',
      keyFiles: { attestor: '/keys/attestor.seed', ciAttestor: null, subjectHmac: '/keys/subject-hmac.key', audit: '/keys/audit.key' },
      keyd: null,
      auditRetentionMs: 90 * 86_400_000,
      requestTtlMs: 30 * 60_000,
      attestationTtlMs: 60 * 60_000,
      maxVerifyAttempts: 3,
      ciTokenSha256: null,
      ciOwners: [],
      reownProjectId: null,
      corsOrigins: [],
      trustProxy: false,
      anchorsPerDay: 500,
    });
    expect(c.policy).toEqual({ individualIdps: [0, 3, 5], companyIdps: [4], residenceCountries: EEA_COUNTRIES, companyCountries: EEA_COUNTRIES, minAge: 18 });
  });

  it('parses lists and CI settings', () => {
    const c = loadConfig({
      ...BASE,
      CI_OWNERS: ` ${CI_OWNER} `,
      CI_TOKEN_SHA256: 'ab'.repeat(32),
      INDIVIDUAL_IDPS: '0',
      RESIDENCE_COUNTRIES: 'DE,FR',
      CORS_ORIGINS: 'https://a.example,http://localhost:5173',
      TRUST_PROXY: '1',
      REOWN_PROJECT_ID: '0123456789abcdef0123456789abcdef',
    });
    expect(c.ciOwners).toEqual([CI_OWNER]);
    expect(c.ciTokenSha256).toHaveLength(32);
    expect(c.policy.individualIdps).toEqual([0]);
    expect(c.policy.residenceCountries).toEqual(['DE', 'FR']);
    expect(c.corsOrigins).toEqual(['https://a.example', 'http://localhost:5173']);
    expect(c.trustProxy).toBe(true);
  });

  it('treats empty variables as unset', () => {
    const c = loadConfig({ ...BASE, CI_ATTESTOR_SEED_FILE: '', REOWN_PROJECT_ID: ' ', VERIFIER_PORT: '' });
    expect([c.keyFiles.ciAttestor, c.reownProjectId, c.port]).toEqual([null, null, 8080]);
  });

  it('takes the attestor keys from keyd instead of seed files', () => {
    const c = loadConfig({ ...BASE, ATTESTOR_SEED_FILE: undefined, KEYD_SOCKET: '/run/opentab/keyd.sock', KEYD_CI_ATTESTOR_KEY: 'ci-attestor' });
    expect(c.keyFiles.attestor).toBeNull();
    expect(c.keyd).toEqual({ socketPath: '/run/opentab/keyd.sock', attestorKey: 'attestor', ciAttestorKey: 'ci-attestor' });
  });

  it.each([
    [{ BUREAU_CONTRACT: undefined }],
    [{ KEYD_SOCKET: '/run/opentab/keyd.sock' }],
    [{ ATTESTOR_SEED_FILE: undefined, KEYD_SOCKET: '/k.sock', CI_ATTESTOR_SEED_FILE: '/keys/ci.seed' }],
    [{ ATTESTOR_SEED_FILE: undefined, KEYD_SOCKET: '/k.sock', KEYD_ATTESTOR_KEY: 'Bad Name' }],
    [{ ANCHOR_ACCOUNT: '' }],
    [{ BUREAU_CONTRACT: 'abc' }],
    [{ ANCHOR_ACCOUNT: 'not-an-address' }],
    [{ ATTESTOR_SEED_FILE: undefined }],
    [{ VERIFIER_PORT: '70000' }],
    [{ CVS_URL: 'ftp://x' }],
    [{ CI_OWNERS: 'nope' }],
    [{ CI_TOKEN_SHA256: 'xyz' }],
    [{ RESIDENCE_COUNTRIES: 'de' }],
    [{ INDIVIDUAL_IDPS: 'x' }],
    [{ CORS_ORIGINS: 'https://a.example/path' }],
    [{ REOWN_PROJECT_ID: 'short' }],
    [{ MIN_AGE: '3' }],
  ])('rejects %j', (overrides) => {
    expect(() => loadConfig({ ...BASE, ...overrides })).toThrow(ConfigError);
  });
});

describe('secret files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verifier-secrets-'));
  const file = (name: string, contents: string | Uint8Array, mode = 0o600): string => {
    const p = join(dir, name);
    writeFileSync(p, contents);
    chmodSync(p, mode);
    return p;
  };

  it('reads 32 raw bytes or 64 hex characters (with an optional newline)', () => {
    const raw = new Uint8Array(32).fill(5);
    expect(readSecretFile(file('raw', raw), 'k')).toEqual(raw);
    expect(readSecretFile(file('hex', `${'05'.repeat(32)}\n`), 'k')).toEqual(raw);
    expect(readSecretFile(file('HEX', '05'.repeat(32).toUpperCase()), 'k')).toEqual(raw);
  });

  it('refuses group- or world-readable files, directories, wrong sizes and missing files', () => {
    expect(() => readSecretFile(file('open', '05'.repeat(32), 0o644), 'k')).toThrow(/chmod 600/);
    expect(() => readSecretFile(file('group', '05'.repeat(32), 0o640), 'k')).toThrow(SecretFileError);
    expect(() => readSecretFile(dir, 'k')).toThrow(/not a regular file/);
    expect(() => readSecretFile(file('short', '05'.repeat(31)), 'k')).toThrow(/32 raw bytes/);
    expect(() => readSecretFile(file('big', 'x'.repeat(500)), 'k')).toThrow(/too large/);
    expect(() => readSecretFile(join(dir, 'missing'), 'k')).toThrow(/cannot read/);
  });

  it('never puts the contents in the error', () => {
    try {
      parseSecret(Buffer.from('supersecretvalue-not-hex'), 'k');
    } catch (e) {
      expect(String(e)).not.toContain('supersecret');
    }
  });
});
