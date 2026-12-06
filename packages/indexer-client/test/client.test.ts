import { describe, expect, it } from 'vitest';
import {
  accountSchema,
  agentSummarySchema,
  decimalSchema,
  hexSchema,
  IndexerApiError,
  IndexerClient,
  LEDGER_LINE_MAX_HASHES,
  ledgerLineSchema,
  ledgerSchema,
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
      settledCalls: '6',
      defaults: '0',
      cures: '0',
      vouchersReported: '0',
      notaryPaidRepairs: '1',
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

  it('read a ledger line with its transaction count, and one from an indexer that predates it', () => {
    const hashes = Array.from({ length: LEDGER_LINE_MAX_HASHES }, (_, i) => i.toString(16).padStart(64, '0'));
    const line = { perCallEurMicro: '12700', basis: 'Mean fee of 180 sponsored exact-payment transfers', txHashes: hashes, txCount: '180' };
    expect(ledgerLineSchema.parse(line)).toEqual(line);
    // Before txCount: the line parses without it, and the reader cannot tell a full list from a sample.
    expect(ledgerLineSchema.parse({ perCallEurMicro: '12700', basis: line.basis, txHashes: hashes.slice(0, 10) }).txCount).toBeUndefined();
    expect(ledgerLineSchema.safeParse({ ...line, txHashes: [...hashes, 'ff'.repeat(32)] }).success).toBe(false);
    expect(ledgerLineSchema.safeParse({ ...line, txCount: 180 }).success).toBe(false);
    const empty = { perCallEurMicro: null, basis: 'none yet', txHashes: [], txCount: '0' };
    expect(ledgerSchema.parse({ exact: empty, steadyStateTab: empty, firstCycleAllIn: empty }).exact.txCount).toBe('0');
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
    expect(new Headers(calls[0]?.init?.headers).get('x-forwarded-for')).toBeNull();
  });

  it('reads the open review id the indexer answers when a key has used up its requests', async () => {
    const id = '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d';
    expect(await client(() => Response.json({ reviewId: id, existing: true })).requestReview({ key: OWNER, reason: 'x' })).toEqual({ reviewId: id, existing: true });
  });

  it('passes the client address on for the calls a service makes for it, and only an IP address', async () => {
    const calls: Call[] = [];
    const standing = { key: OWNER, tier: 0, k: 0, openLimits: '0', flagUntil: null, counters: {}, history: [] };
    const c = client((url) => (url.endsWith('/explain') ? Response.json({ key: OWNER, facts: [], explanation: 'x', generatedBy: 'template' }) : url.includes('/v1/review') ? Response.json({ reviewId: '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d' }, { status: 202 }) : Response.json(standing)), calls);
    await c.standing(OWNER, { forwardedFor: '203.0.113.7' });
    await c.explain(OWNER, { forwardedFor: '2001:db8::7' });
    await c.requestReview({ key: OWNER, reason: 'x' }, { forwardedFor: '198.51.100.4' });
    expect(calls.map((call) => new Headers(call.init?.headers).get('x-forwarded-for'))).toEqual(['203.0.113.7', '2001:db8::7', '198.51.100.4']);
    for (const bad of ['1.2.3.4, 5.6.7.8', '1.2.3.4\r\nx: y', 'host.example', '']) {
      expect(() => c.standing(OWNER, { forwardedFor: bad }), bad).toThrow(TypeError);
    }
  });

  it('reads a review status: status and transaction only', async () => {
    const calls: Call[] = [];
    const id = '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d';
    const body = { status: 'resolved', txHash: 'ab'.repeat(32) };
    expect(await client(() => Response.json(body), calls).reviewStatus(id)).toEqual(body);
    expect(calls[0]?.url).toBe(`https://indexer.opentab.example/v1/review/${id}`);
    expect(await client(() => Response.json({ status: 'open', txHash: null })).reviewStatus(id)).toEqual({ status: 'open', txHash: null });
    await expect(client(() => Response.json({ ...body, status: 'Resolved!' })).reviewStatus(id)).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client(() => Response.json({ ...body, txHash: 'AB'.repeat(32) })).reviewStatus(id)).rejects.toMatchObject({ code: 'invalid_response' });
    // Anything about the request beyond its status is refused, so it cannot leak through the client.
    await expect(client(() => Response.json({ ...body, contact: 'x' })).reviewStatus(id)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('keeps the server’s Retry-After on an error', async () => {
    const limited = await client(() => Response.json({ error: 'rate_limited', message: 'too many requests' }, { status: 429, headers: { 'retry-after': '17' } }))
      .anchors()
      .catch((e: unknown) => e);
    expect(limited).toMatchObject({ status: 429, code: 'rate_limited', retryAfterMs: 17_000 });
    const none = await client(() => Response.json({ error: 'not_found', message: 'x' }, { status: 404 }))
      .anchors()
      .catch((e: unknown) => e);
    expect(none).toMatchObject({ retryAfterMs: null });
    const date = await client(() => Response.json({ error: 'chain_busy', message: 'x' }, { status: 503, headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' } }))
      .anchors()
      .catch((e: unknown) => e);
    expect(date).toMatchObject({ status: 503, retryAfterMs: null });
  });

  it('reads anchors with their height, leaf count and whether this indexer anchors, and older answers without them', async () => {
    const old = { items: [{ date: '2026-11-28', root: 'ab'.repeat(32), txHash: null }] };
    expect(await client(() => Response.json(old)).anchors()).toEqual(old);
    const now = { items: [{ ...old.items[0], asOfHeight: '51424305', leaves: 12 }], anchoring: 'off' };
    expect(await client(() => Response.json(now)).anchors()).toEqual(now);
    await expect(client(() => Response.json({ ...now, anchoring: 'maybe' })).anchors()).rejects.toMatchObject({ code: 'invalid_response' });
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
    const down = {
      status: 'down',
      database: 'down',
      follower: { height: null, tip: null, lag: null, halted: null },
      bootstrap: { cis8004: 'pending', cis8: 'pending' },
      bureauModule: { expected: 'ab'.repeat(32), live: null, matches: null, checkedAt: null },
    };
    expect(await client(() => Response.json(down, { status: 503 })).health()).toEqual(down);
    // The bureau module is part of the contract: a body without it does not match.
    const { bureauModule: _, ...old } = down;
    await expect(client(() => Response.json(old, { status: 503 })).health()).rejects.toMatchObject({ code: 'invalid_response' });
    // Its fields are checked too: module references are 64 lowercase hex characters, matches a boolean or null.
    for (const bureauModule of [
      { ...down.bureauModule, expected: 'AB'.repeat(32) },
      { ...down.bureauModule, live: 'ab'.repeat(31) },
      { ...down.bureauModule, matches: 'no' },
      { ...down.bureauModule, checkedAt: 'yesterday' },
    ]) {
      await expect(client(() => Response.json({ ...down, bureauModule }, { status: 503 })).health()).rejects.toMatchObject({ code: 'invalid_response' });
    }
    // When the node last answered the tip read; older indexers do not send it.
    const read = { ...down, follower: { ...down.follower, tipReadAt: '2026-11-29T10:00:00.000Z' } };
    expect(await client(() => Response.json(read, { status: 503 })).health()).toEqual(read);
    await expect(client(() => Response.json({ ...down, follower: { ...down.follower, tipReadAt: 'soon' } }, { status: 503 })).health()).rejects.toMatchObject({ code: 'invalid_response' });
    // The count of undecodable history events recorded and skipped; older indexers do not send it.
    const counted = { ...down, undecodable: { recorded: 2 } };
    expect(await client(() => Response.json(counted, { status: 503 })).health()).toEqual(counted);
    for (const undecodable of [{ recorded: -1 }, { recorded: 1.5 }, { recorded: '2' }, {}]) {
      await expect(client(() => Response.json({ ...down, undecodable }, { status: 503 })).health()).rejects.toMatchObject({ code: 'invalid_response' });
    }
  });

  it('reads the bureau module, its expected value and its history', async () => {
    const calls: Call[] = [];
    const body = {
      contract: '<13064,0>',
      expected: 'bb'.repeat(32),
      live: { moduleRef: 'bb'.repeat(32), height: '51040000', checkedAt: '2026-11-20T10:00:00.000Z' },
      matches: true,
      error: null,
      history: [
        { kind: 'init', moduleRef: 'aa'.repeat(32), previous: null, blockHeight: '50981655', txHash: 'cd'.repeat(32), at: '2026-11-18T17:11:03.000Z' },
        { kind: 'upgrade', moduleRef: 'bb'.repeat(32), previous: 'aa'.repeat(32), blockHeight: '51037877', txHash: 'ef'.repeat(32), at: '2026-11-20T00:25:29.000Z' },
      ],
      historyThrough: '51039990',
    };
    expect(await client(() => Response.json(body), calls).bureauModule()).toEqual(body);
    expect(calls[0]?.url).toBe('https://indexer.opentab.example/v1/bureau/module');
    for (const bad of [
      { ...body, expected: 'BB'.repeat(32) },
      { ...body, live: { ...body.live, moduleRef: 'bb'.repeat(31) } },
      { ...body, history: [{ ...body.history[1], kind: 'migrate' }] },
      { ...body, historyThrough: undefined },
    ]) {
      await expect(client(() => Response.json(bad)).bureauModule()).rejects.toMatchObject({ code: 'invalid_response' });
    }
  });
});
