import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transaction } from '@concordium/web-sdk';
import { TESTNET_CAIP2 } from '@opentab/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadKeyFileSigner } from '../src/keyFileSigner.js';
import { decodeSponsoredTransaction } from '../src/tx/wire.js';
import { testAccount } from './helpers/accounts.js';
import { clientTx, closeFor, makeHarness, settleParameter } from './helpers/harness.js';

const base = {
  DATABASE_URL: 'postgres://facilitator@localhost:5432/facilitator',
  BUREAU_INDEX: '12850',
  SPONSOR_KEY_FILE: '/home/ops/opentab-keys/sponsor.export',
  RELAY_KEY_FILE: '/home/ops/opentab-keys/relay.export',
};

describe('loadConfig', () => {
  it('applies the defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ port: 8402, host: '0.0.0.0', bodyLimitBytes: 32_768, metricsPort: null });
    expect(c).not.toHaveProperty('reportToken');
    expect(c.clientLimits).toEqual({ proxyMode: 'off', perMinute: 120, burst: 60, relayPerMinute: 6, relayBurst: 6 });
    expect(c.grpc).toEqual({ host: 'grpc.testnet.concordium.com', port: 20000, tls: true, timeoutMs: 15_000 });
    expect(c.policy).toMatchObject({
      network: TESTNET_CAIP2,
      bureau: { index: 12850n, subindex: 0n },
      energyCap: 25_000n,
      energyMarginPct: 20,
      ownerDailyMicroEur: 500_000n,
      sponsorDailyMicroEur: 20_000_000n,
      redeemReservedDailyMicroEur: 8_000_000n,
      relayDailyMicroEur: 5_000_000n,
      pruneDailyMicroEur: 250_000n,
      relayOwnerDailyMicroEur: 500_000n,
      relayReservedOwners: [],
      relayReservedDailyMicroEur: 2_000_000n,
      minExactMicroCcd: 50_000n,
      exactEnergyMultiple: 2n,
      recoveryGraceMs: 120_000,
      lowFloatMicroCcd: 200_000_000n,
      pltAllowList: [],
      requirePaymentId: true,
    });
  });

  it('parses every override', () => {
    const c = loadConfig({
      ...base,
      PORT: '9000',
      GRPC_TLS: 'false',
      ENERGY_CAP: '12000',
      OWNER_DAILY_BUDGET_EUR: '0.25',
      SPONSOR_DAILY_CAP_EUR: '3',
      LOW_FLOAT_CCD: '50.5',
      PLT_ALLOWLIST: 'EURR, USDR',
      REQUIRE_PAYMENT_ID: 'false',
      REDEEM_RESERVED_DAILY_EUR: '1.5',
      RELAY_PRUNE_DAILY_CAP_EUR: '0.1',
      EXACT_MIN_CCD: '1',
      METRICS_PORT: '9402',
      RATE_LIMIT_PER_MINUTE: '30',
      RATE_LIMIT_BURST: '10',
      RELAY_RATE_LIMIT_PER_MINUTE: '0',
      // An old variable is ignored (POST /ledger/paid-calls is gone).
      REPORT_TOKEN: 'x'.repeat(32),
    });
    expect(c.port).toBe(9000);
    expect(c.grpc.tls).toBe(false);
    expect(c.policy).toMatchObject({
      energyCap: 12_000n,
      ownerDailyMicroEur: 250_000n,
      sponsorDailyMicroEur: 3_000_000n,
      lowFloatMicroCcd: 50_500_000n,
      pltAllowList: ['EURR', 'USDR'],
      requirePaymentId: false,
      redeemReservedDailyMicroEur: 1_500_000n,
      pruneDailyMicroEur: 100_000n,
      minExactMicroCcd: 1_000_000n,
    });
    expect(c.metricsPort).toBe(9402);
    expect(c.clientLimits).toMatchObject({ perMinute: 30, burst: 10, relayPerMinute: 0 });
  });

  it('parses the relay budget of each seller owner and the owners whose reports keep a reserved part', () => {
    const owner = '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG';
    const c = loadConfig({ ...base, RELAY_OWNER_DAILY_EUR: '0.4', RELAY_RESERVED_OWNERS: ` ${owner} `, RELAY_RESERVED_DAILY_EUR: '2.5' });
    expect(c.policy).toMatchObject({ relayOwnerDailyMicroEur: 400_000n, relayReservedOwners: [owner], relayReservedDailyMicroEur: 2_500_000n });
    // Without reserved owners nothing is kept back, so an owner may take half of the whole report cap.
    expect(loadConfig({ ...base, RELAY_OWNER_DAILY_EUR: '2.3' }).policy.relayOwnerDailyMicroEur).toBe(2_300_000n);
  });

  it('takes the client address the Railway way on Railway, unless TRUST_PROXY says otherwise', () => {
    expect(loadConfig({ ...base, RAILWAY_ENVIRONMENT_ID: 'env-1' }).clientLimits.proxyMode).toBe('railway');
    expect(loadConfig({ ...base, RAILWAY_PRIVATE_DOMAIN: 'facilitator.railway.internal' }).clientLimits.proxyMode).toBe('railway');
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).clientLimits.proxyMode).toBe('last-hop');
    expect(loadConfig({ ...base, TRUST_PROXY: '1', RAILWAY_ENVIRONMENT_ID: 'env-1' }).clientLimits.proxyMode).toBe('railway');
    expect(loadConfig({ ...base, TRUST_PROXY: 'last-hop', RAILWAY_ENVIRONMENT_ID: 'env-1' }).clientLimits.proxyMode).toBe('last-hop');
    expect(loadConfig({ ...base, TRUST_PROXY: 'false', RAILWAY_ENVIRONMENT_ID: 'env-1' }).clientLimits.proxyMode).toBe('off');
  });

  it('reads the build commit from OPENTAB_COMMIT, and ignores one that is not hex', () => {
    expect(loadConfig(base).commit).toBeNull();
    expect(loadConfig({ ...base, OPENTAB_COMMIT: ' 41B8883 ' }).commit).toBe('41b8883');
    expect(loadConfig({ ...base, OPENTAB_COMMIT: '$Format:%H$' }).commit).toBeNull();
    expect(loadConfig({ ...base, OPENTAB_COMMIT: 'abc' }).commit).toBeNull();
  });

  it('parses CORS_ORIGINS as a list of bare origins (none by default)', () => {
    expect(loadConfig(base).corsOrigins).toEqual([]);
    expect(loadConfig({ ...base, CORS_ORIGINS: 'https://app.opentab.example, http://localhost:5173' }).corsOrigins).toEqual([
      'https://app.opentab.example',
      'http://localhost:5173',
    ]);
  });

  it.each([
    [{ DATABASE_URL: undefined }, 'DATABASE_URL'],
    [{ DATABASE_URL: 'mysql://x' }, 'DATABASE_URL'],
    [{ BUREAU_INDEX: '-1' }, 'BUREAU_INDEX'],
    [{ BUREAU_INDEX: '18446744073709551616' }, 'BUREAU_INDEX'],
    [{ SPONSOR_KEY_FILE: 'keys/sponsor.json' }, 'SPONSOR_KEY_FILE'],
    [{ RELAY_KEY_FILE: undefined }, 'RELAY_KEY_FILE'],
    [{ OWNER_DAILY_BUDGET_EUR: '1e3' }, 'OWNER_DAILY_BUDGET_EUR'],
    [{ GRPC_TLS: 'yes' }, 'GRPC_TLS'],
    [{ ENERGY_MARGIN_PCT: '500' }, 'ENERGY_MARGIN_PCT'],
    [{ MAX_EXPIRY_SECONDS: '3600' }, 'MAX_EXPIRY_SECONDS'],
    [{ TRUST_PROXY: 'yes' }, 'TRUST_PROXY'],
    [{ METRICS_PORT: '8402' }, 'METRICS_PORT'],
    [{ REDEEM_RESERVED_DAILY_EUR: '21' }, 'REDEEM_RESERVED_DAILY_EUR'],
    [{ RELAY_PRUNE_DAILY_CAP_EUR: '6' }, 'RELAY_PRUNE_DAILY_CAP_EUR'],
    // One seller owner may take at most half of the report cap (4.75 EUR by default).
    [{ RELAY_OWNER_DAILY_EUR: '5' }, 'RELAY_OWNER_DAILY_EUR'],
    [{ RELAY_OWNER_DAILY_EUR: '1.5', RELAY_RESERVED_OWNERS: '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG' }, 'RELAY_OWNER_DAILY_EUR'],
    [{ RELAY_RESERVED_DAILY_EUR: '4.8', RELAY_RESERVED_OWNERS: '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG' }, 'RELAY_RESERVED_DAILY_EUR'],
    [{ RELAY_RESERVED_OWNERS: 'not-an-account' }, 'RELAY_RESERVED_OWNERS'],
    [{ EXACT_MIN_CCD: '-1' }, 'EXACT_MIN_CCD'],
    [{ RATE_LIMIT_BURST: '0' }, 'RATE_LIMIT_BURST'],
    [{ PLT_ALLOWLIST: 'EU RR' }, 'PLT_ALLOWLIST'],
    [{ CORS_ORIGINS: 'https://app.opentab.example/line' }, 'CORS_ORIGINS'],
    [{ CORS_ORIGINS: '*' }, 'CORS_ORIGINS'],
  ])('rejects %o', (override, name) => {
    expect(() => loadConfig({ ...base, ...override })).toThrow(name);
  });
});

describe('loadKeyFileSigner', () => {
  let dir: string;
  const account = testAccount('key-file');
  const exportJson = (environment = 'testnet', keys: Record<number, { signKey: string; verifyKey: string }> = { 0: { signKey: account.seedHex, verifyKey: account.publicKeyHex } }) =>
    JSON.stringify({
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment,
      value: { accountKeys: { keys: { 0: { keys, threshold: 1 } }, threshold: 1 }, address: account.address, credentials: { 0: 'aa' } },
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'facilitator-keyfile-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(name: string, content: string, mode = 0o600): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, content);
    await chmod(path, mode);
    return path;
  }

  it('loads a Browser Wallet export and signs as sender and as sponsor', async () => {
    const signer = await loadKeyFileSigner(await file('ok.export', exportJson()));
    expect(signer.address).toBe(account.address);
    const h = await makeHarness();
    // A sponsored transaction naming this account as sponsor: the signature verifies on the fake node.
    h.chain.addAccount(account);
    const tx = decodeSponsoredTransaction(await clientTx(h.chain, { sponsor: account.address, parameter: settleParameter(closeFor([[0, 1n, 1n]])), amount: 1n }));
    const sig = await signer.signAsSponsor(tx.signable);
    expect(Object.keys(sig)).toEqual(['0']);
    const hash = await h.chain.sendTransaction(Transaction.finalize(Transaction.addSponsorSignature(tx.signable, sig)));
    expect(h.chain.outcomes.get(hash)?.sponsor).toBe(account.address);
    await expect(signer.signAsSender(tx.signable)).rejects.toThrow(`not ${account.address}`);
  });

  it('refuses a relative path, a readable file, another network and a multi-key account', async () => {
    await expect(loadKeyFileSigner('relative.export')).rejects.toThrow('absolute');
    await expect(loadKeyFileSigner(await file('open.export', exportJson(), 0o644))).rejects.toThrow('chmod go-rwx');
    await expect(loadKeyFileSigner(await file('mainnet.export', exportJson('mainnet')))).rejects.toThrow('mainnet');
    const two = { 0: { signKey: account.seedHex, verifyKey: account.publicKeyHex }, 1: { signKey: account.seedHex, verifyKey: account.publicKeyHex } };
    await expect(loadKeyFileSigner(await file('two.export', exportJson('testnet', two)))).rejects.toThrow('single-key');
    await expect(loadKeyFileSigner(await file('junk.export', '{"nope":1}'))).rejects.toThrow();
  });
});
