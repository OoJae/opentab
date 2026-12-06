import { type AgentView, RateLimitedError } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { BadgeCache, type BadgeCheck, chainAgentView, DataError, hostedBadgeCheck, localBadgeCheck } from '../src/index.js';
import { badge, detail, OTHER, OWNER, seeded, T0, WALLET } from './fixtures.js';

function clock() {
  const c = { ms: T0, now: () => c.ms };
  return c;
}

function counting(result: Awaited<ReturnType<BadgeCheck>>): BadgeCheck & { calls: number } {
  const f = Object.assign(
    async () => {
      f.calls++;
      return result;
    },
    { calls: 0 },
  );
  return f;
}

describe('BadgeCache', () => {
  it('serves the indexer badge when no local recomputer is configured', async () => {
    const cache = new BadgeCache({ data: seeded() });
    expect(await cache.get(5n)).toEqual({ token: '5', badge: badge(true), hosted: null });
    expect(await cache.get(99n)).toBeNull();
  });

  it('caches the local result for ttlMs and recomputes after', async () => {
    const c = clock();
    const local = counting({ badge: badge(true) });
    const cache = new BadgeCache({ data: seeded(), local, ttlMs: 1_000, now: c.now });
    await cache.get(5n);
    await cache.get(5n);
    expect(local.calls).toBe(1);
    c.ms += 1_000;
    await cache.get(5n);
    expect(local.calls).toBe(2);
  });

  it('shares one recomputation between concurrent requests', async () => {
    let release!: () => void;
    let calls = 0;
    const local: BadgeCheck = async () => {
      calls++;
      await new Promise<void>((r) => (release = r));
      return { badge: badge(false, 'local', ['card SHA-256 differs from on-chain metadata_hash']) };
    };
    const cache = new BadgeCache({ data: seeded(), local });
    const all = Promise.all([cache.get(5n), cache.get(5n), cache.get(5n)]);
    await Promise.resolve();
    release();
    const results = await all;
    expect(calls).toBe(1);
    expect(results.every((r) => r?.badge?.valid === false)).toBe(true);
  });

  it('reports a missing agent as null and forgets it', async () => {
    const local = counting(null);
    const cache = new BadgeCache({ data: seeded(), local });
    expect(await cache.get(5n)).toBeNull();
    expect(await cache.get(5n)).toBeNull();
    expect(local.calls).toBe(2);
  });

  it('keeps an existing agent with an unknown badge', async () => {
    const cache = new BadgeCache({ data: seeded(), local: async () => ({ badge: null }) });
    expect(await cache.get(5n)).toEqual({ token: '5', badge: null, hosted: null });
  });

  it('propagates DataError when the source is down', async () => {
    const data = seeded();
    data.down = true;
    await expect(new BadgeCache({ data }).get(5n)).rejects.toBeInstanceOf(DataError);
  });

  it('refreshes the hosted result in the background and serves it afterwards', async () => {
    const hosted = counting({ badge: badge(true, 'hosted') });
    const cache = new BadgeCache({ data: seeded(), local: async () => ({ badge: badge(true) }), hosted });
    expect((await cache.get(5n))?.hosted).toBeNull();
    await cache.idle();
    expect((await cache.get(5n))?.hosted).toEqual(badge(true, 'hosted'));
    expect(hosted.calls).toBe(1);
  });

  it('refreshes the hosted result again after hostedTtlMs', async () => {
    const c = clock();
    const hosted = counting({ badge: badge(true, 'hosted') });
    const cache = new BadgeCache({ data: seeded(), local: async () => ({ badge: badge(true) }), hosted, hostedTtlMs: 5_000, now: c.now });
    await cache.get(5n);
    await cache.idle();
    await cache.get(5n);
    await cache.idle();
    expect(hosted.calls).toBe(1);
    c.ms += 5_000;
    await cache.get(5n);
    await cache.idle();
    expect(hosted.calls).toBe(2);
  });

  it('honours Retry-After from the hosted service', async () => {
    const c = clock();
    let calls = 0;
    const errors: unknown[] = [];
    const cache = new BadgeCache({
      data: seeded(),
      local: async () => ({ badge: badge(true) }),
      hosted: async () => {
        calls++;
        throw new RateLimitedError(30_000);
      },
      now: c.now,
      onHostedError: (_t, e) => errors.push(e),
    });
    await cache.get(5n);
    await cache.idle();
    expect(calls).toBe(1);
    c.ms += 29_999;
    await cache.get(6n);
    await cache.idle();
    expect(calls).toBe(1);
    c.ms += 1;
    await cache.get(6n);
    await cache.idle();
    expect(calls).toBe(2);
    expect(errors[0]).toBeInstanceOf(RateLimitedError);
  });

  it('backs off after a hosted failure without Retry-After', async () => {
    const c = clock();
    let calls = 0;
    const cache = new BadgeCache({
      data: seeded(),
      local: async () => ({ badge: badge(true) }),
      hosted: async () => {
        calls++;
        throw new Error('HTTP 502');
      },
      hostedBackoffMs: 10_000,
      now: c.now,
    });
    await cache.get(5n);
    await cache.idle();
    c.ms += 9_000;
    await cache.get(5n);
    await cache.idle();
    expect(calls).toBe(1);
    c.ms += 1_000;
    await cache.get(5n);
    await cache.idle();
    expect(calls).toBe(2);
  });

  it('keeps each result with the agentWallet it was computed for, and recomputes on refresh', async () => {
    const c = clock();
    let wallet: string | null = WALLET;
    let calls = 0;
    const cache = new BadgeCache({
      data: seeded(),
      local: async () => {
        calls++;
        return { badge: badge(wallet === WALLET), agentWallet: wallet };
      },
      now: c.now,
    });
    expect(await cache.lookup(5n)).toEqual({ result: { token: '5', badge: badge(true), hosted: null }, wallet: WALLET, fromCache: false });
    wallet = OTHER;
    expect(await cache.lookup(5n)).toMatchObject({ wallet: WALLET, fromCache: true });
    expect(await cache.lookup(5n, { refresh: true })).toEqual({ result: { token: '5', badge: badge(false), hosted: null }, wallet: OTHER, fromCache: false });
    expect(await cache.get(5n)).toEqual({ token: '5', badge: badge(false), hosted: null });
    expect(calls).toBe(2);
  });

  it('records the indexer record wallet when the indexer is the source', async () => {
    const data = seeded();
    const cache = new BadgeCache({ data });
    expect((await cache.lookup(5n))?.wallet).toBe(WALLET);
    data.agentsById.set('5', detail(5n, { agentWallet: OTHER }));
    expect((await cache.lookup(5n))?.wallet).toBe(WALLET);
    expect((await cache.lookup(5n, { refresh: true }))?.wallet).toBe(OTHER);
  });

  it('evicts the oldest entry beyond maxEntries', async () => {
    const local = counting({ badge: badge(true) });
    const cache = new BadgeCache({ data: seeded(), local, maxEntries: 1 });
    await cache.get(5n);
    await cache.get(6n);
    await cache.get(5n);
    expect(local.calls).toBe(3);
  });
});

describe('hostedBadgeCheck', () => {
  it('asks the hosted service for the agent badge and bounds the reasons', async () => {
    const asked: string[] = [];
    const check = hostedBadgeCheck(
      {
        checkBadge: async (b: string) => {
          asked.push(b);
          return { badgeValid: false, tokenId: 5n, tokenAddress: b, cardSha256: null, checks: {}, issues: ['x'.repeat(900), { code: 7 }, ...Array.from({ length: 80 }, () => 'y')], network: 'testnet', raw: {} };
        },
      },
      () => T0,
    );
    const r = await check(5n);
    expect(asked).toHaveLength(1);
    expect(r?.badge).toMatchObject({ valid: false, source: 'hosted', checkedAt: new Date(T0).toISOString() });
    expect(r?.badge?.reasons).toHaveLength(64);
    expect(r?.badge?.reasons[0]).toHaveLength(500);
    expect(r?.badge?.reasons[1]).toBe('{"code":7}');
  });
});

describe('localBadgeCheck', () => {
  const card = Buffer.from(JSON.stringify({ name: 'x', capabilities: { extensions: [] } })).toString('base64');
  const view = (over: Partial<AgentView> = {}): AgentView => ({
    tokenId: 5n,
    ownerAccount: OWNER,
    agentUri: `data:application/json;base64,${card}`,
    metadataHash: '00'.repeat(32),
    externalReference: null,
    agentWallet: WALLET,
    status: 'Active',
    registeredAt: BigInt(T0),
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
    ...over,
  });

  it('recomputes the badge from the chain record and the card', async () => {
    const r = await localBadgeCheck({ agentOf: async () => view() }, { now: () => T0 })(5n);
    expect(r?.badge).toMatchObject({ valid: false, source: 'local', checkedAt: new Date(T0).toISOString() });
    expect(r?.badge?.reasons).toContain('card SHA-256 differs from on-chain metadata_hash');
    expect(r?.badge?.reasons).toContain('card has no Concordium badge');
  });

  it('reports the agentWallet it read', async () => {
    expect((await localBadgeCheck({ agentOf: async () => view() })(5n))?.agentWallet).toBe(WALLET);
    expect((await localBadgeCheck({ agentOf: async () => view({ agentWallet: null }) })(5n))?.agentWallet).toBeNull();
  });

  it('answers null for a missing agent and DataError when the chain fails', async () => {
    expect(await localBadgeCheck({ agentOf: async () => null })(5n)).toBeNull();
    await expect(
      localBadgeCheck({
        agentOf: async () => {
          throw new Error('UNAVAILABLE');
        },
      })(5n),
    ).rejects.toBeInstanceOf(DataError);
  });
});

describe('chainAgentView', () => {
  const view = (agentWallet: string | null): AgentView => ({
    tokenId: 5n,
    ownerAccount: OWNER,
    agentUri: null,
    metadataHash: null,
    externalReference: null,
    agentWallet,
    status: 'Active',
    registeredAt: BigInt(T0),
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  });

  it('reads owner, agent_wallet and status from one agentOf, null without an agent, DataError when the chain fails', async () => {
    expect(await chainAgentView({ agentOf: async () => view(OTHER) })(5n)).toEqual({ owner: OWNER, agentWallet: OTHER, status: 'Active' });
    expect(await chainAgentView({ agentOf: async () => ({ ...view(null), status: 'Revoked' }) })(5n)).toEqual({ owner: OWNER, agentWallet: null, status: 'Revoked' });
    expect(await chainAgentView({ agentOf: async () => null })(5n)).toBeNull();
    await expect(
      chainAgentView({
        agentOf: async () => {
          throw new Error('UNAVAILABLE');
        },
      })(5n),
    ).rejects.toBeInstanceOf(DataError);
  });
});
