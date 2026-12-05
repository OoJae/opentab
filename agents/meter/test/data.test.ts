import { IndexerApiError } from '@opentab/indexer-client';
import { type AgentView, type Cis8Registration, externalKeyId } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { DataError, IndexerData, type IndexerReads, RegistryData, withFallback } from '../src/index.js';
import { detail, key, MemoryData, OWNER, seeded, standing, T0, WALLET } from './fixtures.js';

function indexer(over: Partial<IndexerReads> = {}): IndexerReads {
  const fail = async (): Promise<never> => {
    throw new IndexerApiError(404, 'not_found', 'no such record');
  };
  return {
    agents: async () => ({ items: [], next: null }),
    agent: async () => detail(5n),
    walletHistory: async () => ({ items: [] }),
    cis8Keys: async () => ({ items: [key()], next: 'c1' }),
    cis8Key: async () => key(),
    standing: fail,
    ...over,
  };
}

const view: AgentView = {
  tokenId: 5n,
  ownerAccount: OWNER,
  agentUri: 'https://cards.opentab.example/5.json',
  metadataHash: 'cd'.repeat(32),
  externalReference: null,
  agentWallet: WALLET,
  status: 'Active',
  registeredAt: BigInt(T0),
  revokedAt: null,
  revocationReason: null,
  onChainMetadata: [],
};

describe('IndexerData', () => {
  it('tags agents with their source and passes filters through', async () => {
    const seen: unknown[] = [];
    const d = new IndexerData(indexer({ agents: async (q) => (seen.push(q), { items: [], next: null }) }));
    expect(await d.agent(5n)).toMatchObject({ source: 'indexer', agent: { token: '5' } });
    await d.agents({ status: 'Active', limit: 3 });
    expect(seen).toEqual([{ status: 'Active', limit: 3 }]);
  });

  it('reads a 404 as no record', async () => {
    const nf = async (): Promise<never> => {
      throw new IndexerApiError(404, 'not_found', 'x');
    };
    const d = new IndexerData(indexer({ agent: nf, walletHistory: nf, cis8Key: nf }));
    expect(await d.agent(9n)).toBeNull();
    expect(await d.walletHistory(9n)).toBeNull();
    expect(await d.cis8Key({ namespace: 'n', keyType: 'ed25519', keyId: '11' })).toBeNull();
    expect(await d.standing(OWNER)).toBeNull();
  });

  it.each([
    ['a 5xx', new IndexerApiError(502, 'http_error', 'x')],
    ['a timeout', new IndexerApiError(0, 'timeout', 'x')],
    ['an invalid answer', new IndexerApiError(200, 'invalid_response', 'x')],
    ['an unexpected throw', new TypeError('boom')],
  ])('turns %s into DataError unavailable', async (_n, err) => {
    const boom = async (): Promise<never> => {
      throw err;
    };
    const d = new IndexerData(indexer({ agent: boom, agents: boom }));
    await expect(d.agent(5n)).rejects.toMatchObject({ name: 'DataError', kind: 'unavailable' });
    await expect(d.agents({})).rejects.toBeInstanceOf(DataError);
  });

  it('waits out a busy indexer (429, 503) before answering, without sleeping in tests', async () => {
    let calls = 0;
    const slept: number[] = [];
    const flaky = async () => {
      calls++;
      if (calls <= 2) throw new IndexerApiError(calls === 1 ? 429 : 503, 'rate_limited', 'busy');
      return detail(5n);
    };
    const d = new IndexerData(indexer({ agent: flaky }), { attempts: 6, baseDelayMs: 250, maxDelayMs: 8_000, sleep: async (ms) => void slept.push(ms) });
    expect(await d.agent(5n)).toMatchObject({ source: 'indexer' });
    expect(calls).toBe(3);
    expect(slept).toEqual([250, 500]);
  });

  it('gives up as unavailable once a busy spell outlasts the backoff, and never retries other errors', async () => {
    let busy = 0;
    const slept: number[] = [];
    const retry = { attempts: 6, baseDelayMs: 250, maxDelayMs: 1_000, sleep: async (ms: number) => void slept.push(ms) };
    const always429 = async (): Promise<never> => {
      busy++;
      throw new IndexerApiError(429, 'rate_limited', 'busy');
    };
    await expect(new IndexerData(indexer({ agent: always429 }), retry).agent(5n)).rejects.toMatchObject({ name: 'DataError', kind: 'unavailable' });
    expect(busy).toBe(6);
    expect(slept).toEqual([250, 500, 1_000, 1_000, 1_000]);
    let failed = 0;
    const broken = async (): Promise<never> => {
      failed++;
      throw new IndexerApiError(502, 'http_error', 'x');
    };
    await expect(new IndexerData(indexer({ agent: broken }), retry).agent(5n)).rejects.toBeInstanceOf(DataError);
    expect(failed).toBe(1);
  });

  it('shares one request between concurrent identical reads, and keeps an answer for a moment', async () => {
    let now = 0;
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      calls++;
      await gate;
      return detail(5n);
    };
    const d = new IndexerData(indexer({ agent: slow }), { cacheTtlMs: 2_000, now: () => now });
    const burst = Promise.all([d.agent(5n), d.agent(5n), d.agent(5n)]);
    release();
    expect((await burst).every((r) => r?.source === 'indexer')).toBe(true);
    expect(calls).toBe(1);
    now += 1_999;
    await d.agent(5n);
    expect(calls).toBe(1);
    now += 1;
    await d.agent(5n);
    expect(calls).toBe(2);
    // Another read is another key.
    await d.agent(6n);
    expect(calls).toBe(3);
  });

  it('keeps "no such record" like any answer, and never keeps a failure', async () => {
    let calls = 0;
    let fail = true;
    const d = new IndexerData(
      indexer({
        agent: async () => {
          calls++;
          if (fail) throw new IndexerApiError(502, 'http_error', 'x');
          throw new IndexerApiError(404, 'not_found', 'x');
        },
      }),
      { cacheTtlMs: 2_000, now: () => 0 },
    );
    await expect(d.agent(9n)).rejects.toBeInstanceOf(DataError);
    fail = false;
    expect(await d.agent(9n)).toBeNull();
    expect(await d.agent(9n)).toBeNull();
    expect(calls).toBe(2);
  });

  it("waits out the indexer's Retry-After, and gives up at once when it ends past the wait budget", async () => {
    const busy = (retryAfterMs: number) => Object.assign(new IndexerApiError(429, 'rate_limited', 'busy'), { retryAfterMs });
    const slept: number[] = [];
    const retry = { attempts: 6, baseDelayMs: 250, maxDelayMs: 8_000, maxTotalMs: 20_000, sleep: async (ms: number) => void slept.push(ms) };
    let calls = 0;
    const d = new IndexerData(
      indexer({
        agent: async () => {
          calls++;
          if (calls === 1) throw busy(3_000);
          return detail(5n);
        },
      }),
      { retry, cacheTtlMs: 0 },
    );
    expect(await d.agent(5n)).toMatchObject({ source: 'indexer' });
    expect(slept).toEqual([3_000]);
    // A window that outlasts the budget: no wait and no second request, so a lookup falls back at once.
    slept.length = 0;
    let tries = 0;
    const long = new IndexerData(
      indexer({
        agent: async () => {
          tries++;
          throw busy(45_000);
        },
      }),
      { retry, cacheTtlMs: 0 },
    );
    await expect(long.agent(5n)).rejects.toMatchObject({ name: 'DataError', kind: 'unavailable' });
    expect([tries, slept]).toEqual([1, []]);
  });

  it('does not answer a key lookup with a key of another type', async () => {
    const d = new IndexerData(indexer({ cis8Key: async () => key({ keyType: 'secp256k1' }) }));
    expect(await d.cis8Key({ namespace: 'ccdtab:session-v1', keyType: 'ed25519', keyId: '11'.repeat(32) })).toBeNull();
  });
});

describe('RegistryData', () => {
  const reg = (over: Partial<Cis8Registration> = {}): Cis8Registration => ({
    owner: OWNER,
    externalKey: externalKeyId('ccdtab:session-v1', 'ed25519', '11'.repeat(32)),
    proofScheme: 'solana-ed25519',
    metadata: [],
    status: 'Active',
    lastUpdated: BigInt(T0),
    ...over,
  });

  it('reads agentOf as a chain agent', async () => {
    const d = new RegistryData({ agentOf: async () => view, ownerOfKey: async () => null });
    expect(await d.agent(5n)).toEqual({
      source: 'registry',
      agent: {
        token: '5',
        owner: OWNER,
        agentWallet: WALLET,
        uri: 'https://cards.opentab.example/5.json',
        metadataHash: 'cd'.repeat(32),
        status: 'Active',
        registeredAt: new Date(T0).toISOString(),
        revokedAt: null,
      },
    });
  });

  it('answers an exact key and refuses a canonical-form match of another key', async () => {
    const exact = new RegistryData({ agentOf: async () => null, ownerOfKey: async () => reg() });
    expect(await exact.cis8Key({ namespace: 'ccdtab:session-v1', keyType: 'ed25519', keyId: '11'.repeat(32) })).toMatchObject({
      source: 'registry',
      key: { owner: OWNER, status: 'Active', keyId: '11'.repeat(32), proofScheme: 'solana-ed25519' },
    });
    const other = new RegistryData({ agentOf: async () => null, ownerOfKey: async () => reg({ externalKey: externalKeyId('ccdtab:session-v1', 'ed25519', '22'.repeat(32)) }) });
    expect(await other.cis8Key({ namespace: 'ccdtab:session-v1', keyType: 'ed25519', keyId: '11'.repeat(32) })).toBeNull();
  });

  it('maps chain failures to DataError unavailable', async () => {
    const d = new RegistryData({
      agentOf: async () => {
        throw new Error('UNAVAILABLE');
      },
      ownerOfKey: async () => {
        throw new Error('UNAVAILABLE');
      },
    });
    await expect(d.agent(5n)).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(d.cis8Key({ namespace: 'n', keyType: 'ed25519', keyId: '11' })).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('withFallback', () => {
  const chain = new RegistryData({ agentOf: async () => view, ownerOfKey: async () => null });

  it('uses the primary while it answers', async () => {
    const d = withFallback(seeded(), chain);
    expect((await d.agent(5n))?.source).toBe('indexer');
  });

  it('falls back for single lookups only when the primary is unavailable', async () => {
    const primary = seeded();
    primary.down = true;
    const d = withFallback(primary, chain);
    expect((await d.agent(5n))?.source).toBe('registry');
    expect(await d.cis8Key({ namespace: 'n', keyType: 'ed25519', keyId: '11' })).toBeNull();
    await expect(d.agents({})).rejects.toBeInstanceOf(DataError);
    await expect(d.walletHistory(5n)).rejects.toBeInstanceOf(DataError);
    await expect(d.cis8Keys({})).rejects.toBeInstanceOf(DataError);
    await expect(d.standing(OWNER)).rejects.toBeInstanceOf(DataError);
  });

  it('does not fall back on other errors, nor when there is no fallback', async () => {
    const primary = new MemoryData();
    primary.agent = async () => {
      throw new DataError('unsupported', 'x');
    };
    await expect(withFallback(primary, chain).agent(5n)).rejects.toMatchObject({ kind: 'unsupported' });
    const down = seeded();
    down.down = true;
    expect(withFallback(down, null)).toBe(down);
  });

  it('keeps the primary answer for standing', async () => {
    const p = seeded();
    p.standings.set(WALLET, standing({ key: WALLET }));
    expect(await withFallback(p, chain).standing(WALLET)).toMatchObject({ key: WALLET });
  });
});
