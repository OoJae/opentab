import { describe, expect, it } from 'vitest';
import {
  accountSchema,
  agentSummarySchema,
  decimalSchema,
  hexSchema,
  IndexerApiError,
  IndexerClient,
  metricsSchema,
  ratioSchema,
  reviewRequestSchema,
  standingKeySchema,
  txDetailSchema,
} from '../src/index.js';

const OWNER = '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG';
const AGENT = {
  token: '1004',
  owner: OWNER,
  agentWallet: null,
  uri: 'https://agent.opentab.example/card.json',
  status: 'Active',
  registeredAt: '2026-11-04T23:40:17.188Z',
  updatedAt: '2026-11-05T00:32:33.188Z',
  badge: { valid: true, source: 'local', checkedAt: '2026-11-19T00:00:00.000Z', reasons: [] },
  ours: false,
};

describe('schemas', () => {
  it('accept the documented scalar forms and reject others', () => {
    expect(decimalSchema.safeParse('0').success).toBe(true);
    expect(decimalSchema.safeParse('18446744073709551615').success).toBe(true);
    for (const bad of ['01', '-1', '1.5', '', ' 1']) expect(decimalSchema.safeParse(bad).success).toBe(false);
    expect(ratioSchema.safeParse('400.00').success).toBe(true);
    expect(ratioSchema.safeParse('400').success).toBe(false);
    expect(hexSchema.safeParse('ab01').success).toBe(true);
    expect(hexSchema.safeParse('AB01').success).toBe(false);
    expect(hexSchema.safeParse('abc').success).toBe(false);
    expect(accountSchema.safeParse(OWNER).success).toBe(true);
    expect(accountSchema.safeParse('0OIl').success).toBe(false);
    expect(standingKeySchema.safeParse('ab'.repeat(32)).success).toBe(true);
    expect(standingKeySchema.safeParse('ab'.repeat(31)).success).toBe(false);
  });

  it('validate whole records', () => {
    expect(agentSummarySchema.parse(AGENT)).toEqual(AGENT);
    expect(agentSummarySchema.safeParse({ ...AGENT, status: 'Gone' }).success).toBe(false);
    expect(agentSummarySchema.safeParse({ ...AGENT, registeredAt: 'yesterday' }).success).toBe(false);
    const metrics = {
      sellers: '1',
      buyers: '1',
      lines: '1',
      tabs: '1',
      settledCycles: '2',
      settledMicroCcd: '6000000',
      defaults: '0',
      cures: '0',
      vouchersReported: '0',
      notaryRepairs: '0',
      sponsoredTx: '4',
      sponsorSpendMicroCcd: '1000',
      paidCallsPerSponsoredTx: null,
    };
    expect(metricsSchema.parse(metrics)).toEqual(metrics);
    expect(metricsSchema.safeParse({ ...metrics, sellers: 1 }).success).toBe(false);
    expect(
      txDetailSchema.safeParse({
        hash: 'ab'.repeat(32),
        blockHeight: '1',
        at: '2026-11-19T00:00:00.000Z',
        sender: OWNER,
        sponsor: null,
        costMicroCcd: '1',
        costEurMicro: null,
        events: [{ contract: '<13064,0>', kind: 'TabSettled', data: { tabId: '1', note: null } }],
        transfers: [{ from: '<13064,0>', to: OWNER, amountMicroCcd: '5' }],
      }).success,
    ).toBe(true);
  });

  it('keep review requests strict and bounded', () => {
    expect(reviewRequestSchema.safeParse({ key: OWNER, reason: 'Please review' }).success).toBe(true);
    expect(reviewRequestSchema.safeParse({ key: OWNER, reason: '   ' }).success).toBe(false);
    expect(reviewRequestSchema.safeParse({ key: OWNER, reason: 'x', extra: 1 }).success).toBe(false);
    expect(reviewRequestSchema.safeParse({ key: OWNER, reason: 'x'.repeat(2001) }).success).toBe(false);
    expect(reviewRequestSchema.safeParse({ key: OWNER, reason: 'x', contact: 'c'.repeat(201) }).success).toBe(false);
  });
});

type Call = { url: string; init: RequestInit | undefined };

function client(respond: (url: string, init?: RequestInit) => Response | Promise<Response>, calls: Call[] = [], opts: { timeoutMs?: number; maxResponseBytes?: number } = {}): IndexerClient {
  return new IndexerClient({
    baseUrl: 'https://indexer.opentab.example/',
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    },
    ...opts,
  });
}

describe('IndexerClient', () => {
  it('builds URLs with encoded segments and only the given query parameters', async () => {
    const calls: Call[] = [];
    const c = client(() => Response.json({ items: [AGENT], next: null }), calls);
    expect(c.baseUrl).toBe('https://indexer.opentab.example');
    const page = await c.agents({ status: 'Active', limit: 10 });
    expect(page.items[0]?.token).toBe('1004');
    expect(calls[0]?.url).toBe('https://indexer.opentab.example/v1/agents?status=Active&limit=10');
    const k = client(() => Response.json({ namespace: 'ns/x', keyType: 'ed25519', keyId: 'ab', owner: OWNER, status: 'Active', registeredAt: '2026-11-19T00:00:00.000Z', txHash: 'cd'.repeat(32), revokedAt: null }), calls);
    await k.cis8Key('ns/x', 'ab');
    expect(calls[1]?.url).toBe('https://indexer.opentab.example/v1/cis8/keys/ns%2Fx/ab');
    expect(() => k.cis8Key('..', 'ab')).toThrow(TypeError);
  });

  it('posts review requests as JSON', async () => {
    const calls: Call[] = [];
    const c = client(() => Response.json({ reviewId: '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d' }, { status: 202 }), calls);
    expect((await c.requestReview({ key: OWNER, reason: 'please' })).reviewId).toBe('7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ key: OWNER, reason: 'please' }));
  });

  it('maps error bodies, invalid responses, oversized bodies, timeouts and network errors', async () => {
    const err = await client(() => Response.json({ error: 'not_found', message: 'agent not found' }, { status: 404 }))
      .agent(5n)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexerApiError);
    expect(err).toMatchObject({ status: 404, code: 'not_found', message: 'agent not found' });
    await expect(client(() => new Response('<html>', { status: 502 })).agent(5n)).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client(() => new Response('oops', { status: 500 })).ledger()).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client(() => Response.json({ error: 'Bad Code', message: 'x' }, { status: 500 })).ledger()).rejects.toMatchObject({ code: 'http_error' });
    await expect(client(() => Response.json({ items: [{ ...AGENT, token: 1004 }], next: null })).agents()).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client(() => Response.json({ items: [], next: null, pad: 'x'.repeat(200) }), [], { maxResponseBytes: 100 }).agents()).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(
      client(
        (_u, init) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
          }),
        [],
        { timeoutMs: 10 },
      ).anchors(),
    ).rejects.toMatchObject({ code: 'timeout' });
    await expect(client(() => Promise.reject(new TypeError('fetch failed'))).anchors()).rejects.toMatchObject({ code: 'network_error', status: 0 });
    expect(() => new IndexerClient({ baseUrl: 'ftp://indexer.opentab.example' })).toThrow(TypeError);
  });

  it('reads health even when the service answers 503', async () => {
    const down = { status: 'down', database: 'down', follower: { height: null, tip: null, lag: null, halted: null }, bootstrap: { cis8004: 'pending', cis8: 'pending' } };
    expect(await client(() => Response.json(down, { status: 503 })).health()).toEqual(down);
  });
});
