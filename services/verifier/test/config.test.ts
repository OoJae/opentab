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
      corsOrigins: [],
      proxyMode: 'none',
      createPerClientPerHour: 10,
      createPerClientPerDay: 40,
      createPerOwnerPerHour: 20,
      createPerTermsPerHour: 5,
      anchorsPerDay: 500,
      anchorsReservedForNewOwners: 100,
      offeredTiers: [0],
      cvsHealthUrl: null,
      anchorLowFloatMicroCcd: 200_000_000n,
      metricsTokenSha256: null,
      commit: null,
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
    });
    expect(c.ciOwners).toEqual([CI_OWNER]);
    expect(c.ciTokenSha256).toHaveLength(32);
    expect(c.policy.individualIdps).toEqual([0]);
    expect(c.policy.residenceCountries).toEqual(['DE', 'FR']);
    expect(c.corsOrigins).toEqual(['https://a.example', 'http://localhost:5173']);
    // TRUST_PROXY=1 outside Railway is the self-hosted Caddy front.
    expect(c.proxyMode).toBe('caddy');
  });

  it('keys clients on Railway\'s headers when TRUST_PROXY=1 runs on Railway, or when named', () => {
    expect(loadConfig({ ...BASE, TRUST_PROXY: '1', RAILWAY_PROJECT_ID: 'p' }).proxyMode).toBe('railway');
    expect(loadConfig({ ...BASE, TRUST_PROXY: '1', RAILWAY_SERVICE_ID: ' ' }).proxyMode).toBe('caddy');
    expect(loadConfig({ ...BASE, TRUST_PROXY: 'railway' }).proxyMode).toBe('railway');
    expect(loadConfig({ ...BASE, TRUST_PROXY: 'caddy', RAILWAY_PROJECT_ID: 'p' }).proxyMode).toBe('caddy');
    expect(loadConfig({ ...BASE, TRUST_PROXY: 'none', RAILWAY_PROJECT_ID: 'p' }).proxyMode).toBe('none');
    expect(loadConfig({ ...BASE, TRUST_PROXY: '0', RAILWAY_PROJECT_ID: 'p' }).proxyMode).toBe('none');
    expect(loadConfig({ ...BASE, TRUST_PROXY: '1', RAILWAY_PRIVATE_DOMAIN: 'verifier.railway.internal' }).proxyMode).toBe('railway');
  });

  it('accepts the TRUST_PROXY names the indexer and the Bureau use for the same rules', () => {
    const mode = (TRUST_PROXY: string, extra: Record<string, string> = {}) => loadConfig({ ...BASE, TRUST_PROXY, ...extra }).proxyMode;
    expect([mode('last-hop'), mode('off'), mode('false'), mode('true')]).toEqual(['caddy', 'none', 'none', 'caddy']);
    expect(mode('true', { RAILWAY_ENVIRONMENT_ID: 'e' })).toBe('railway');
  });

  it('reads the build commit as a label, leaving out one that is not a commit hash', () => {
    expect(loadConfig({ ...BASE, OPENTAB_COMMIT: ' 41B8883 ' }).commit).toBe('41b8883');
    expect(loadConfig({ ...BASE, OPENTAB_COMMIT: 'a'.repeat(40) }).commit).toBe('a'.repeat(40));
    for (const bad of ['41b888', 'main', 'g'.repeat(40), 'a'.repeat(65)]) expect(loadConfig({ ...BASE, OPENTAB_COMMIT: bad }).commit).toBeNull();
  });

  it('offers T0 only unless OFFERED_TIERS names more', () => {
    expect(loadConfig(BASE).offeredTiers).toEqual([0]);
    expect(loadConfig({ ...BASE, OFFERED_TIERS: '2, 0,2' }).offeredTiers).toEqual([0, 2]);
    expect(loadConfig({ ...BASE, OFFERED_TIERS: '0,1,2' }).offeredTiers).toEqual([0, 1, 2]);
  });

  it('reads the readiness and metrics settings', () => {
    const c = loadConfig({
      ...BASE,
      CVS_HEALTH_URL: 'http://cvs.railway.internal:8001/health',
      ANCHOR_LOW_FLOAT_CCD: '12.5',
      METRICS_TOKEN_SHA256: 'cd'.repeat(32),
      CREATE_PER_OWNER_PER_HOUR: '7',
      CREATE_PER_TERMS_PER_HOUR: '3',
      CREATE_PER_CLIENT_PER_DAY: '25',
      ANCHORS_RESERVED_FOR_NEW_OWNERS: '0',
    });
    expect([c.createPerClientPerDay, c.anchorsReservedForNewOwners]).toEqual([25, 0]);
    // The reserve must leave anchors open to everyone.
    expect(() => loadConfig({ ...BASE, ANCHORS_PER_DAY: '100', ANCHORS_RESERVED_FOR_NEW_OWNERS: '100' })).toThrow('ANCHORS_RESERVED_FOR_NEW_OWNERS');
    expect(c.cvsHealthUrl).toBe('http://cvs.railway.internal:8001/health');
    expect(c.anchorLowFloatMicroCcd).toBe(12_500_000n);
    expect(c.metricsTokenSha256).toHaveLength(32);
    expect([c.createPerOwnerPerHour, c.createPerTermsPerHour]).toEqual([7, 3]);
    expect(loadConfig({ ...BASE, ANCHOR_LOW_FLOAT_CCD: '0' }).anchorLowFloatMicroCcd).toBe(0n);
  });

  it('treats empty variables as unset', () => {
    const c = loadConfig({ ...BASE, CI_ATTESTOR_SEED_FILE: '', VERIFIER_PORT: '' });
    expect([c.keyFiles.ciAttestor, c.port]).toEqual([null, 8080]);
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
    [{ MIN_AGE: '3' }],
    [{ TRUST_PROXY: 'yes' }],
    [{ TRUST_PROXY: 'Railway' }],
    [{ OFFERED_TIERS: '3' }],
    [{ OFFERED_TIERS: 'T1' }],
    [{ ANCHOR_LOW_FLOAT_CCD: '-1' }],
    [{ ANCHOR_LOW_FLOAT_CCD: '1.2345678' }],
    [{ ANCHOR_LOW_FLOAT_CCD: 'lots' }],
    [{ METRICS_TOKEN_SHA256: 'xyz' }],
    [{ CVS_HEALTH_URL: 'ftp://cvs/health' }],
    [{ CREATE_PER_OWNER_PER_HOUR: '0' }],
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
