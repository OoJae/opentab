import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  agentBadge,
  CIS8,
  CIS8004,
  encodeTokenAddress,
  HostedHttpError,
  HostedRegistry,
  HostedToolError,
  InvalidInputError,
  parseRetryAfter,
  RateLimitedError,
  sessionKeyId,
  tokenIdU64Bytes,
  WrongNetworkError,
  LruCache,
} from '../src/index.js';
import { hostedFixture } from './helpers.js';

type ToolHandler = (name: string, args: Record<string, unknown>) => unknown;

/** An in-memory MCP server speaking just enough JSON-RPC: initialize and tools/call. */
class MockTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  readonly #handler: ToolHandler;

  constructor(handler: ToolHandler) {
    this.#handler = handler;
  }

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    if (!('method' in message) || !('id' in message)) return; // notifications
    const reply = (result: unknown) => queueMicrotask(() => this.onmessage?.({ jsonrpc: '2.0', id: message.id, result } as JSONRPCMessage));
    if (message.method === 'initialize') {
      reply({ protocolVersion: '2024-11-05', serverInfo: { name: 'mock-registry', version: '0' }, capabilities: { tools: {} } });
      return;
    }
    if (message.method === 'tools/call') {
      const params = message.params as { name: string; arguments: Record<string, unknown> };
      this.calls.push({ name: params.name, args: params.arguments });
      try {
        const payload = await this.#handler(params.name, params.arguments);
        reply({ content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false });
      } catch (e) {
        reply({ content: [{ type: 'text', text: (e as Error).message }], isError: true });
      }
    }
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

function hostedWith(handler: ToolHandler, opts: ConstructorParameters<typeof HostedRegistry>[0] = {}) {
  const transport = new MockTransport(handler);
  const hosted = new HostedRegistry({ ...opts, transportFactory: () => transport });
  return { hosted, transport };
}

const recordedTool: ToolHandler = (name, args) => {
  if (name === 'agent_of') return args.token_id === '1004' ? hostedFixture.mcp['agent_of 1004'] : null;
  if (name === 'get_agent_wallet') return hostedFixture.mcp['get_agent_wallet 882'];
  if (name === 'owner_of_key') return hostedFixture.mcp['owner_of_key 882'];
  if (name === 'contract_info') return hostedFixture.mcp.contract_info;
  throw new Error(`unknown tool ${name}`);
};

describe('hosted MCP client (mocked transport)', () => {
  it('always sends network "testnet" and parses the recorded payloads', async () => {
    const { hosted, transport } = hostedWith(recordedTool);
    const a = await hosted.agentOf(1004n);
    expect(a).toMatchObject({
      tokenId: 1004n,
      tokenAddress: agentBadge(1004n),
      ownerAccount: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
      metadataHash: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564',
      status: 'Active',
    });
    expect(await hosted.agentOf(5n)).toBeNull();
    expect(await hosted.getAgentWallet(882n)).toBe('3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta');
    await hosted.ownerOfKey(sessionKeyId(new Uint8Array(32)));
    const info = (await hosted.contractInfo()) as Record<string, unknown>;
    // The hosted service reports the same module refs we pin.
    expect(info.cis8004_module_ref).toBe(CIS8004.moduleRef);
    expect(info.cis8_module_ref).toBe(CIS8.moduleRef);
    expect(transport.calls.length).toBe(5);
    for (const c of transport.calls) expect(c.args.network, c.name).toBe('testnet');
    expect(transport.calls[0]?.args).toEqual({ token_id: '1004', network: 'testnet' });
    expect(transport.calls[3]?.args.external_key).toEqual({ namespace: 'ccdtab:session-v1', key_type: 'ed25519', public_key_hex: '00'.repeat(32) });
    await hosted.close();
  });

  it('refuses any other network and the tools that take no network, without sending', async () => {
    const { hosted, transport } = hostedWith(recordedTool);
    await expect(hosted.callTool('agent_of', { token_id: '1', network: 'mainnet' })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(hosted.callTool('agent_of', { token_id: '1', network: 'devnet' })).rejects.toThrow(/only queries testnet/);
    await expect(hosted.callTool('token_address', { contract_index: 1, token_id: '1' })).rejects.toThrow(/takes no network/);
    await expect(hosted.callTool('parse_token_address', { token_address: 'x' })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(hosted.callTool('Bad Name')).rejects.toThrow(/bad tool name/);
    await hosted.callTool('agent_of', { token_id: '1004', network: 'testnet' });
    expect(transport.calls).toHaveLength(1);
  });

  it('rejects payloads that report another network', async () => {
    const { hosted } = hostedWith(() => ({ ...(hostedFixture.mcp['agent_of 1004'] as object), network: 'mainnet' }));
    await expect(hosted.agentOf(1004n)).rejects.toBeInstanceOf(WrongNetworkError);
  });

  it('caches results in an LRU, including nulls, and coalesces concurrent calls', async () => {
    let now = 0;
    const { hosted, transport } = hostedWith(recordedTool, { now: () => now, cacheTtlMs: 1000, cacheSize: 2 });
    await Promise.all([hosted.agentOf(1004n), hosted.agentOf(1004n), hosted.agentOf('1004')]);
    expect(transport.calls).toHaveLength(1);
    await hosted.agentOf(1004n);
    await hosted.agentOf(5n);
    await hosted.agentOf(5n);
    expect(transport.calls).toHaveLength(2);
    now = 1001; // expired
    await hosted.agentOf(1004n);
    expect(transport.calls).toHaveLength(3);
    await hosted.agentOf(6n); // evicts the least recently used entry (5)
    await hosted.agentOf(5n);
    expect(transport.calls).toHaveLength(5);
    await hosted.callTool('agent_of', { token_id: '1004' }, { cache: false });
    expect(transport.calls).toHaveLength(6);
  });

  it('surfaces tool errors and does not cache them', async () => {
    let fail = true;
    const { hosted, transport } = hostedWith((name, args) => {
      if (fail) throw new Error('`token_id` string not a valid u64');
      return recordedTool(name, args);
    });
    await expect(hosted.agentOf(1004n)).rejects.toBeInstanceOf(HostedToolError);
    fail = false;
    expect((await hosted.agentOf(1004n))?.tokenId).toBe(1004n);
    expect(transport.calls).toHaveLength(2);
  });
});

/** A fake HTTP server for the real Streamable HTTP transport and the REST route. */
function fakeHttp(script: (req: { method: string; url: string; body: any }) => Response | undefined) {
  const requests: { method: string; url: string; body: any }[] = [];
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const req = { method, url: String(input), body };
    requests.push(req);
    const scripted = script(req);
    if (scripted) return scripted;
    if (method === 'GET') return new Response(null, { status: 405 });
    if (body && !('id' in body)) return new Response(null, { status: 202 });
    if (body?.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', serverInfo: { name: 'fake', version: '0' }, capabilities: { tools: {} } },
      });
    }
    if (body?.method === 'tools/call') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: JSON.stringify(hostedFixture.mcp['agent_of 1004']) }], isError: false },
      });
    }
    return new Response('unexpected', { status: 500 });
  };
  return { fetch, requests, toolCalls: () => requests.filter((r) => r.body?.method === 'tools/call') };
}

function clock() {
  const c = { now: 1_000_000, slept: [] as number[] };
  return {
    c,
    now: () => c.now,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.now += ms;
    },
  };
}

describe('Retry-After through the real Streamable HTTP transport', () => {
  it('waits for Retry-After and retries a 429', async () => {
    let limited = 1;
    const http = fakeHttp((req) => {
      if (req.body?.method === 'tools/call' && limited-- > 0) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
      }
      return undefined;
    });
    const t = clock();
    const hosted = new HostedRegistry({ fetch: http.fetch, now: t.now, sleep: t.sleep });
    const a = await hosted.agentOf(1004n);
    expect(a?.tokenId).toBe(1004n);
    expect(t.c.slept).toEqual([2000]);
    expect(http.toolCalls()).toHaveLength(2);
    for (const r of http.toolCalls()) expect(r.body.params.arguments.network).toBe('testnet');
    expect(http.requests[0]?.url).toBe('https://agent-registry-mcp.concordium.com/mcp');
    await hosted.close();
  });

  it('fails fast while a long Retry-After window is open, without sending', async () => {
    const http = fakeHttp((req) =>
      req.body?.method === 'tools/call' ? new Response('', { status: 429, headers: { 'retry-after': '120' } }) : undefined,
    );
    const t = clock();
    const hosted = new HostedRegistry({ fetch: http.fetch, now: t.now, sleep: t.sleep, maxWaitMs: 10_000 });
    const err = await hosted.agentOf(1004n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterMs).toBe(120_000);
    const before = http.requests.length;
    await expect(hosted.agentOf(7n)).rejects.toBeInstanceOf(RateLimitedError);
    expect(http.requests.length).toBe(before);
    expect(hosted.retryAfterMs).toBe(120_000);
    t.c.now += 120_000;
    expect(hosted.retryAfterMs).toBe(0);
    expect(t.c.slept).toEqual([]);
  });

  it('gives up after maxRetries and honours an HTTP-date Retry-After', async () => {
    const t = clock();
    const date = new Date(t.c.now + 3000).toUTCString();
    const http = fakeHttp((req) =>
      req.body?.method === 'tools/call' ? new Response('', { status: 503, headers: { 'retry-after': date } }) : undefined,
    );
    const hosted = new HostedRegistry({ fetch: http.fetch, now: t.now, sleep: t.sleep, maxRetries: 1 });
    await expect(hosted.agentOf(1004n)).rejects.toBeInstanceOf(RateLimitedError);
    expect(http.toolCalls()).toHaveLength(2);
    expect(t.c.slept[0]).toBeGreaterThanOrEqual(2000);
    expect(t.c.slept[0]).toBeLessThanOrEqual(3000);
  });

  it('applies the same gate when initialize itself is rate limited', async () => {
    let first = true;
    const http = fakeHttp((req) => {
      if (req.body?.method === 'initialize' && first) {
        first = false;
        return new Response('', { status: 429, headers: { 'retry-after': '1' } });
      }
      return undefined;
    });
    const t = clock();
    const hosted = new HostedRegistry({ fetch: http.fetch, now: t.now, sleep: t.sleep });
    expect((await hosted.agentOf(1004n))?.tokenId).toBe(1004n);
    expect(t.c.slept).toEqual([1000]);
  });
});

describe('REST check-badge', () => {
  const badge = agentBadge(1004n);
  const recordedVerdict = hostedFixture.rest[`check-badge/${badge}`];

  it('GETs /v1/check-badge/<badge>?network=testnet and parses the verdict', async () => {
    const http = fakeHttp(() => Response.json(recordedVerdict));
    const hosted = new HostedRegistry({ fetch: http.fetch });
    const v = await hosted.checkBadge(badge);
    expect(http.requests).toEqual([{ method: 'GET', url: `https://agent-registry-mcp.concordium.com/v1/check-badge/${badge}?network=testnet`, body: undefined }]);
    expect(v.badgeValid).toBe(true);
    expect(v.tokenId).toBe(1004n);
    expect(v.cardSha256).toBe('3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564');
    expect(v.checks.hash_matches_on_chain).toBe(true);
    await hosted.checkBadge(badge);
    expect(http.requests).toHaveLength(1); // cached
  });

  it('validates the badge locally before any request', async () => {
    const http = fakeHttp(() => Response.json(recordedVerdict));
    const hosted = new HostedRegistry({ fetch: http.fetch });
    const mainnetBadge = encodeTokenAddress({ index: 10082n, subindex: 0n }, tokenIdU64Bytes(5n));
    await expect(hosted.checkBadge(mainnetBadge)).rejects.toThrow(/testnet CIS-8004/);
    await expect(hosted.checkBadge('../../admin')).rejects.toThrow();
    await expect(hosted.checkBadge('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d')).rejects.toThrow();
    await expect(hosted.checkAccountBadges('JyP9YLib1wYgFmztkcKJL')).rejects.toThrow(/not an account/);
    expect(http.requests).toHaveLength(0);
  });

  it('retries 429s after Retry-After and reports HTTP errors', async () => {
    let n = 0;
    const http = fakeHttp(() =>
      n++ === 0 ? new Response('{"error":"rate_limited"}', { status: 429, headers: { 'retry-after': '1' } }) : Response.json(recordedVerdict),
    );
    const t = clock();
    const hosted = new HostedRegistry({ fetch: http.fetch, now: t.now, sleep: t.sleep });
    expect((await hosted.checkBadge(badge)).badgeValid).toBe(true);
    expect(t.c.slept).toEqual([1000]);

    const missing = fakeHttp(() => Response.json({ error: 'not_found', message: 'no agent' }, { status: 404 }));
    const h2 = new HostedRegistry({ fetch: missing.fetch });
    const err = await h2.checkBadge(agentBadge(999999999n)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostedHttpError);
    expect((err as HostedHttpError).status).toBe(404);
    expect((err as Error).message).toMatch(/no agent/);
  });

  it('rejects a verdict for another network or another badge', async () => {
    const other = fakeHttp(() => Response.json({ ...(recordedVerdict as object), network: 'mainnet' }));
    await expect(new HostedRegistry({ fetch: other.fetch }).checkBadge(badge)).rejects.toBeInstanceOf(WrongNetworkError);
    const swapped = fakeHttp(() => Response.json({ ...(recordedVerdict as object), token_address: agentBadge(1n) }));
    await expect(new HostedRegistry({ fetch: swapped.fetch }).checkBadge(badge)).rejects.toThrow(/answered for/);
  });
});

describe('Retry-After parsing and the LRU', () => {
  it('parses delta-seconds and HTTP-dates, caps and ignores junk', () => {
    const now = Date.UTC(2026, 10, 18, 12, 0, 0);
    expect(parseRetryAfter('0', now)).toBe(0);
    expect(parseRetryAfter(' 5 ', now)).toBe(5000);
    expect(parseRetryAfter('Wed, 18 Nov 2026 12:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Wed, 18 Nov 2026 11:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('999999999', now)).toBe(3_600_000);
    expect(parseRetryAfter('-1', now)).toBeUndefined();
    expect(parseRetryAfter('1.5', now)).toBeUndefined();
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });

  it('evicts least recently used entries and expires by TTL', () => {
    let now = 0;
    const lru = new LruCache<number>({ max: 2, ttlMs: 100, now: () => now });
    lru.set('a', 1);
    lru.set('b', 2);
    expect(lru.get('a')).toBe(1); // a is now most recent
    lru.set('c', 3); // evicts b
    expect(lru.has('b')).toBe(false);
    expect(lru.get('a')).toBe(1);
    now = 100;
    expect(lru.get('a')).toBeUndefined();
    expect(lru.size).toBe(1);
    expect(() => new LruCache({ max: 0, ttlMs: 1 })).toThrow();
  });
});
