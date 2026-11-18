/**
 * Live, read-only checks against Concordium TESTNET and the hosted registry service.
 * Run with: LIVE=1 pnpm exec vitest run test/live.test.ts
 *
 * Nothing here sends a transaction: only gRPC reads (GetConsensusInfo, GetInstanceInfo,
 * InvokeInstance dry-runs of view entrypoints, GetAccountInfo) and HTTPS GETs.
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  agentBadge,
  createTestnetGrpcClient,
  HostedRegistry,
  RateLimitedError,
  recomputeBadge,
  registrationIsForKey,
  RegistryReader,
  TESTNET_GENESIS,
  type AgentView,
} from '../src/index.js';

const LIVE = process.env.LIVE === '1';
const TIMEOUT = 60_000;

/** A spread of real agents: badge-valid, separate wallet + CIS-8 reference, revoked, recent. */
const AGENTS = [0n, 7n, 44n, 882n, 1004n, 1252n];
const INITIAL_ACCOUNT = '3sPayiQEQHrJUpwYUAnYCLWUTkk3JvEW5x6Vn6mD4raBgPAuSp';

describe.skipIf(!LIVE)('live testnet reads', () => {
  const client = createTestnetGrpcClient({ timeoutMs: 20_000 });
  const reader = new RegistryReader(client);
  const hosted = new HostedRegistry({ maxWaitMs: 15_000 });
  const views = new Map<bigint, AgentView | null>();

  afterAll(async () => {
    await hosted.close();
  });

  it('talks to testnet and the registries still run the pinned modules', async () => {
    await reader.assertTestnet();
    const status = await client.getConsensusStatus();
    expect(status.genesisBlock).toBeDefined();
    const report = await reader.assertModules();
    expect(report.ok).toBe(true);
    expect(TESTNET_GENESIS).toMatch(/^4221332d/);
  }, TIMEOUT);

  it('reads real agents end to end with the strict parsers', async () => {
    for (const id of AGENTS) {
      const v = await reader.agentOf(id);
      views.set(id, v);
      expect(v, `agent ${id}`).not.toBeNull();
      expect(v?.tokenId).toBe(id);
      const wallet = await reader.getAgentWallet(id);
      expect(wallet, `wallet of ${id}`).toBe(v?.agentWallet ?? null);
      expect(await reader.getAgentWalletNonce(id), `nonce of ${id}`).not.toBeNull();
      for (const m of v?.onChainMetadata ?? []) {
        expect(await reader.getMetadata(id, m.key), `metadata ${id}.${m.key}`).toBe(m.value);
      }
    }
    expect(await reader.agentOf(18_000_000_000_000_000_000n)).toBeNull();
    expect(views.get(44n)?.status).toBe('Revoked');
  }, TIMEOUT);

  it('reads CIS-8 registrations for agents that carry an external reference', async () => {
    let checked = 0;
    for (const [id, v] of views) {
      const ref = v?.externalReference;
      if (!v || !ref) continue;
      const reg = await reader.ownerOfKey(ref.key);
      if (reg) {
        // The registration may be stored under a canonical form of the key (secp256k1 compressed);
        // only a byte-identical, Active registration counts as bound.
        const exact = registrationIsForKey(reg, ref.key);
        expect(exact || ref.key.keyType === 'secp256k1-uncompressed', `agent ${id}`).toBe(true);
        expect(await reader.isKeyBoundTo(reg.owner, ref.key)).toBe(reg.status === 'Active' && exact);
      }
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  }, TIMEOUT);

  it('reads credential evidence for an owner and for an initial account', async () => {
    const owner = views.get(1004n)?.ownerAccount;
    expect(owner).toBeDefined();
    const e = await reader.accountEvidence(owner as string);
    expect(e.address).toBe(owner);
    expect(e.credentials.length).toBeGreaterThan(0);
    for (const c of e.credentials) {
      expect(c.credId).toMatch(/^[0-9a-f]{96}$/);
      expect(c.policy.validTo).toMatch(/^[0-9]{6}$/);
      if (c.type === 'normal') expect(c.arData.length).toBeGreaterThanOrEqual(c.revocationThreshold ?? 1);
    }
    expect((await reader.accountEvidence(INITIAL_ACCOUNT)).isInitialAccount).toBe(true);
  }, TIMEOUT);

  it('agrees with the hosted MCP (network=testnet) on the same agents', async (ctx) => {
    try {
      for (const id of [1004n, 882n]) {
        const local = views.get(id);
        const remote = await hosted.agentOf(id);
        expect(remote?.tokenAddress).toBe(agentBadge(id));
        expect(remote?.ownerAccount).toBe(local?.ownerAccount);
        expect(remote?.agentUri).toBe(local?.agentUri);
        expect(remote?.metadataHash).toBe(local?.metadataHash);
        expect(remote?.agentWallet).toBe(local?.agentWallet);
        expect(remote?.status).toBe(local?.status);
      }
      const info = (await hosted.contractInfo()) as Record<string, unknown>;
      expect(info.network).toBe('testnet');
      expect(info.cis8004_module_ref).toBe(reader.cis8004.moduleRef);
    } catch (e) {
      if (e instanceof RateLimitedError) ctx.skip();
      throw e;
    }
  }, TIMEOUT);

  it('recomputes a badge locally and matches the hosted check-badge', async (ctx) => {
    const local = await recomputeBadge(reader, 1004n);
    expect(local.checks.on_chain_agent_found).toBe(true);
    expect(local.checks.card_fetched).toBe(true);
    let remote;
    try {
      remote = await hosted.checkBadge(local.badge);
    } catch (e) {
      if (e instanceof RateLimitedError) ctx.skip();
      throw e;
    }
    expect(remote.tokenId).toBe(1004n);
    expect(local.checks.hash_matches_on_chain).toBe(remote.checks.hash_matches_on_chain);
    expect(local.badgeValid).toBe(remote.badgeValid);
    if (local.checks.hash_matches_on_chain) expect(local.card?.sha256).toBe(remote.cardSha256);
    // The registry wallet of 1004 is its owner, and its card says the same.
    expect(local.walletMatches).toBe(local.card?.wallet === local.onChain?.agentWallet && local.card?.wallet !== null);
  }, TIMEOUT);
});
