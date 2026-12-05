import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { getKvBigint, KV } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { creationHeight, resolveStartHeights } from '../src/ingest/startHeights.js';
import { labelled, parseProvenance } from '../src/provenance.js';
import { addr, SPONSOR, W_NOTARY } from './helpers/builders.js';
import { FakeChain, WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { bureauTx } from './helpers/builders.js';

const REPO = join(import.meta.dirname, '..', '..', '..');
const PROVENANCE = readFileSync(join(REPO, 'docs', 'provenance.md'), 'utf8');

describe('provenance', () => {
  it('reads the team account table of docs/provenance.md', () => {
    const p = parseProvenance(PROVENANCE);
    // The table grows as the team adds accounts; these rows must stay.
    expect(p.accounts.size).toBeGreaterThanOrEqual(17);
    expect(p.accounts.get('W_notary')).toBe(W_NOTARY);
    expect(labelled(p, 'SPONSOR')).toEqual(expect.arrayContaining([SPONSOR, '3eATHFosYU76oJmETE3PKBmmzVSYJYfFG7QEEu9Rq5dfqwvRXn']));
    expect(p.addresses.has(SPONSOR)).toBe(true);
  });

  it('fails on a malformed or missing table', () => {
    expect(() => parseProvenance('# nothing')).toThrow(/section/);
    expect(() => parseProvenance('## Team-controlled accounts\n\nno rows\n')).toThrow(/empty/);
    expect(() => parseProvenance('## Team-controlled accounts\n| `A` | `3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBX` | x |\n')).toThrow(/not a valid/);
    const dup = `## Team-controlled accounts\n| \`A\` | \`${SPONSOR}\` | x |\n| \`A\` | \`${SPONSOR}\` | x |\n`;
    expect(() => parseProvenance(dup)).toThrow(/duplicate/);
    // Rows after the next section are not team accounts.
    const later = `## Team-controlled accounts\n| \`A\` | \`${SPONSOR}\` | x |\n## Other\n| \`B\` | \`${W_NOTARY}\` | x |\n`;
    expect([...parseProvenance(later).accounts.keys()]).toEqual(['A']);
  });
});

describe('loadConfig', () => {
  const read = (p: string): string => readFileSync(p, 'utf8');
  const env = { DATABASE_URL: 'postgres://indexer@localhost/indexer' };

  it('reads defaults from the repository documents', () => {
    const c = loadConfig(env, read);
    expect(c.port).toBe(8080);
    expect(c.bureau).toEqual({ index: 13064n, subindex: 0n });
    expect(c.bureauInitTx).toBe('d20ff69f5a62869770c43a6a2c4372e9412a1ae179702bd44b17103e29371cd6');
    expect(c.sponsors).toContain(SPONSOR);
    // CI's accounts are team accounts whose label starts CI_: CI_OWNER, CI_WALLET, the CI sellers' owner, …
    expect(c.ciAccounts).toEqual(
      expect.arrayContaining(['3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP', '4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1', '3y72KbTqDiWwxMBo2uu7ytBkEzRgpoyBjLRFmPbQmogM6akNVL']),
    );
    expect(c.ciAccounts.every((a) => c.provenance.addresses.has(a))).toBe(true);
    expect(c.ciAccounts).not.toContain(SPONSOR);
    expect(c.notaryWallet).toBe(W_NOTARY);
    expect(c.anchor).toEqual({ keyFile: null, account: '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo', delayMs: 600_000 });
    expect(c.hostedIndexerUrl).toBe('https://agent-registry-indexer.concordium.com');
    expect(c.corsOrigins).toEqual([]);
    expect(c.facilitatorUrl).toBeNull();
  });

  it('applies overrides and validates them', () => {
    const c = loadConfig(
      {
        ...env,
        PORT: '9000',
        CORS_ORIGINS: 'https://opentab.example, http://localhost:5173',
        TAB_GATE_URLS: 'https://meter.opentab.example,https://notary.opentab.example',
        FACILITATOR_URL: 'https://facilitator.opentab.example',
        SPONSOR_ACCOUNTS: SPONSOR,
        HOSTED_INDEXER_URL: '',
        BUREAU_START_HEIGHT: '50981655',
        TRUST_PROXY: 'true',
      },
      read,
    );
    expect(c.port).toBe(9000);
    expect(c.corsOrigins).toEqual(['https://opentab.example', 'http://localhost:5173']);
    expect(c.tabGateUrls).toHaveLength(2);
    expect(c.sponsors).toEqual([SPONSOR]);
    expect(c.hostedIndexerUrl).toBeNull();
    expect(c.bureauStartHeight).toBe(50_981_655n);
    expect(c.trustProxy).toBe(true);
    expect(() => loadConfig({}, read)).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...env, PORT: '0' }, read)).toThrow(/PORT/);
    expect(() => loadConfig({ ...env, CORS_ORIGINS: 'https://opentab.example/path' }, read)).toThrow(/bare origins/);
    expect(() => loadConfig({ ...env, SPONSOR_ACCOUNTS: 'nope' }, read)).toThrow(/SPONSOR_ACCOUNTS/);
    expect(() => loadConfig({ ...env, FACILITATOR_URL: 'ftp://x' }, read)).toThrow(/FACILITATOR_URL/);
    expect(() => loadConfig({ ...env, GRPC_TLS: 'maybe' }, read)).toThrow(/GRPC_TLS/);
    expect(() => loadConfig(env, (p) => (p.endsWith('.json') ? '{"network":"mainnet"}' : read(p)))).toThrow();
  });

  it('reads EXPECTED_BUREAU_MODULE: a lowercase module reference, or unset/empty for no check', () => {
    const ref = '0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229';
    expect(loadConfig(env, read)).toMatchObject({ expectedBureauModule: null, bureauModuleCheckMs: 60_000 });
    expect(loadConfig({ ...env, EXPECTED_BUREAU_MODULE: '' }, read).expectedBureauModule).toBeNull();
    expect(loadConfig({ ...env, EXPECTED_BUREAU_MODULE: ref, BUREAU_MODULE_CHECK_SECONDS: '30' }, read)).toMatchObject({ expectedBureauModule: ref, bureauModuleCheckMs: 30_000 });
    for (const bad of [ref.toUpperCase(), ref.slice(2), `${ref}00`, ` ${ref}`]) {
      expect(() => loadConfig({ ...env, EXPECTED_BUREAU_MODULE: bad }, read)).toThrow(/EXPECTED_BUREAU_MODULE/);
    }
    expect(() => loadConfig({ ...env, BUREAU_MODULE_CHECK_SECONDS: '1' }, read)).toThrow(/BUREAU_MODULE_CHECK_SECONDS/);
  });

  it('reads TRUST_PROXY as a proxy mode: true is railway on Railway and last-hop elsewhere', () => {
    expect(loadConfig(env, read)).toMatchObject({ proxyMode: 'off', trustProxy: false });
    expect(loadConfig({ ...env, TRUST_PROXY: 'true' }, read).proxyMode).toBe('last-hop');
    expect(loadConfig({ ...env, TRUST_PROXY: 'true', RAILWAY_ENVIRONMENT_ID: 'e1' }, read)).toMatchObject({ proxyMode: 'railway', trustProxy: true });
    expect(loadConfig({ ...env, TRUST_PROXY: 'railway' }, read).proxyMode).toBe('railway');
    expect(loadConfig({ ...env, TRUST_PROXY: 'last-hop', RAILWAY_ENVIRONMENT_ID: 'e1' }, read).proxyMode).toBe('last-hop');
    expect(loadConfig({ ...env, TRUST_PROXY: '0', RAILWAY_ENVIRONMENT_ID: 'e1' }, read).proxyMode).toBe('off');
    expect(() => loadConfig({ ...env, TRUST_PROXY: 'yes' }, read)).toThrow(/TRUST_PROXY/);
  });

  it('reads the per-client limits, the live lookup budget, the review webhook and the follower staleness', () => {
    expect(loadConfig(env, read)).toMatchObject({
      privateRateLimitPerMinute: 3_000,
      reviewWebhookUrl: null,
      liveTx: { perClientPerMinute: 20, readsPerSecond: 1, maxPending: 4 },
      followerStaleMs: 90_000,
      sse: { maxPerClient: 5 },
    });
    const c = loadConfig(
      {
        ...env,
        PRIVATE_RATE_LIMIT_PER_MINUTE: '6000',
        REVIEW_WEBHOOK_URL: 'https://hooks.opentab.example/x',
        LIVE_TX_PER_CLIENT_PER_MINUTE: '10',
        LIVE_TX_READS_PER_SECOND: '0.5',
        LIVE_TX_MAX_PENDING: '2',
        FOLLOWER_STALE_SECONDS: '120',
        SSE_MAX_PER_CLIENT: '3',
      },
      read,
    );
    expect(c).toMatchObject({
      privateRateLimitPerMinute: 6_000,
      reviewWebhookUrl: 'https://hooks.opentab.example/x',
      liveTx: { perClientPerMinute: 10, readsPerSecond: 0.5, maxPending: 2 },
      followerStaleMs: 120_000,
      sse: { maxPerClient: 3 },
    });
    expect(() => loadConfig({ ...env, REVIEW_WEBHOOK_URL: 'ftp://x' }, read)).toThrow(/REVIEW_WEBHOOK_URL/);
    expect(() => loadConfig({ ...env, LIVE_TX_READS_PER_SECOND: '0' }, read)).toThrow(/LIVE_TX_READS_PER_SECOND/);
    expect(() => loadConfig({ ...env, FOLLOWER_STALE_SECONDS: '5' }, read)).toThrow(/FOLLOWER_STALE_SECONDS/);
  });

  it('reads CHAIN_READS_PER_SECOND: the node read budget shared by every job, 0 for none', () => {
    expect(loadConfig(env, read).chainReadsPerSecond).toBe(6.5);
    expect(loadConfig({ ...env, CHAIN_READS_PER_SECOND: '0' }, read).chainReadsPerSecond).toBe(0);
    expect(loadConfig({ ...env, CHAIN_READS_PER_SECOND: '2.5' }, read).chainReadsPerSecond).toBe(2.5);
    for (const bad of ['-1', '101', 'fast']) expect(() => loadConfig({ ...env, CHAIN_READS_PER_SECOND: bad }, read)).toThrow(/CHAIN_READS_PER_SECOND/);
  });
});

describe('start heights', () => {
  let sql: Sql;
  let close: () => Promise<void>;
  beforeEach(async () => ({ sql, close } = await newDb()));
  afterEach(async () => close());

  it('resolves the bureau init block and the CIS-8 creation block once, and initialises the cursor', async () => {
    const chain = new FakeChain();
    const init = bureauTx({ label: 'init', sender: addr('deployer'), entrypoint: 'init' });
    chain.addBlock(5_000n, [init]);
    chain.tip = 6_000n;
    chain.instances.push({ contract: WATCHED.cis8, from: 1_234n });
    const h = await resolveStartHeights(sql, chain, { bureauInitTx: init.hash, cis8: WATCHED.cis8, bureauStartOverride: null, cis8StartOverride: null });
    expect(h).toEqual({ bureauStart: 5_000n, cis8Start: 1_234n });
    expect(await getKvBigint(sql, KV.followHeight)).toBe(4_999n);
    // Stored: a second start needs no chain search, and keeps the cursor.
    await sql.query(`UPDATE kv SET value = '5500' WHERE key = $1`, [KV.followHeight]);
    const calls = chain.calls.length;
    expect(await resolveStartHeights(sql, chain, { bureauInitTx: init.hash, cis8: WATCHED.cis8, bureauStartOverride: null, cis8StartOverride: null })).toEqual(h);
    expect(chain.calls.length).toBe(calls);
    expect(await getKvBigint(sql, KV.followHeight)).toBe(5_500n);
  });

  it('honours overrides and fails when the init tx is unknown or the contract is missing', async () => {
    const chain = new FakeChain();
    chain.tip = 10n;
    expect(await resolveStartHeights(sql, chain, { bureauInitTx: 'aa'.repeat(32), cis8: WATCHED.cis8, bureauStartOverride: 8n, cis8StartOverride: 2n })).toEqual({ bureauStart: 8n, cis8Start: 2n });
    const other = await newDb();
    await expect(resolveStartHeights(other.sql, chain, { bureauInitTx: 'aa'.repeat(32), cis8: WATCHED.cis8, bureauStartOverride: null, cis8StartOverride: null })).rejects.toThrow(/not finalized/);
    await other.close();
    await expect(creationHeight(chain, WATCHED.cis8, 10n)).rejects.toThrow(/does not exist/);
  });
});
