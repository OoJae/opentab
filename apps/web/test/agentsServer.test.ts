/**
 * `GET /agents.json` (server/agents.ts): the reads a browser cannot make, with the CLI's ports
 * faked. Each read's failure is kept beside the others; CIS-8 is read only for a pinned card with an
 * OpenTab signature, and only the keys `readCardSigners` needs; one refresh at a time, cached, the
 * last answer served while the next refresh runs; the route's headers and failure answer.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeExternalKeyId, type ExternalKeyId, sha256, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import type { AgentView, SignerRegistration } from '@opentab/registry/browser';
import type { AgentRegistryReader, CardResult, HostedBadgeVerdict } from '@useopentab/cli/agents';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_READ_LIMITS, type AgentReadPorts, cachedAgentReads, isComplete, readAgents, refreshLogFields } from '../server/agents.js';
import { grpcTarget, liveAgentReads } from '../server/agentsLive.js';
import { createWebServer, routeClass } from '../server/app.js';
import { jsonLogger } from '../server/log.js';
import { AGENT_READS_FORMAT, type AgentReads, agentReadsSchema } from '../src/lib/agentReads.js';
import { AGENTS, agentWorld, bytesOf, cardFor, keyIdOf, METER, SCOUT } from './agentWorld.js';
import { OWNER, runtimeConfig } from './fakes.js';

const NOW = Date.parse('2026-11-26T08:00:00Z');

/** The CLI's reads over the agent world: the chain, the served cards, CIS-8 and the hosted verdicts. */
function fakePorts(world = agentWorld()) {
  const calls: string[] = [];
  const cis8 = new Map<string, SignerRegistration | null>();
  for (const a of AGENTS) {
    const key = encodeExternalKeyId(keyIdOf(a.tokenId));
    cis8.set(toHex(key), { status: 'Active', owner: OWNER, externalKey: key });
  }
  const state = {
    genesis: TESTNET_GENESIS_HEX,
    failAgentOf: new Set<bigint>(),
    failCard: new Map<bigint, string>(),
    failCis8: null as Error | null,
    failBadge: new Set<bigint>(),
    clock: NOW,
  };
  const viewOf = (token: bigint): AgentView | null => {
    const v = world.views.get(token);
    if (v === undefined) return null;
    return {
      tokenId: token,
      ownerAccount: OWNER,
      agentUri: v.agentUri,
      metadataHash: v.metadataHash === null ? null : toHex(v.metadataHash),
      externalReference: null,
      agentWallet: world.server.get(token)?.chain.ok ? ((world.server.get(token)!.chain as { view: { agentWallet: string } }).view.agentWallet ?? null) : null,
      status: 'Active',
      registeredAt: v.registeredAt,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
  };
  const registry: AgentRegistryReader = {
    genesis: async () => {
      calls.push('genesis');
      return state.genesis;
    },
    agentOf: async (token) => {
      calls.push(`agentOf ${token}`);
      if (state.failAgentOf.has(token)) throw new Error('node_unavailable: CIS-8004.agentOf: gave up after 12 attempts');
      return viewOf(token);
    },
    ownerOfKey: async (key: ExternalKeyId) => {
      calls.push(`ownerOfKey ${toHex(key.publicKey).slice(0, 8)}`);
      if (state.failCis8 !== null) throw state.failCis8;
      return cis8.get(toHex(encodeExternalKeyId(key))) ?? null;
    },
  };
  const ports: AgentReadPorts = {
    registry: (deadlineAt) => {
      calls.push(`registry until ${deadlineAt - NOW}`);
      return registry;
    },
    fetchCard: async (url): Promise<CardResult> => {
      calls.push(`card ${url}`);
      const token = [...world.views].find(([, v]) => v.agentUri === url)?.[0];
      if (token === undefined) return { ok: false, error: 'HTTP 404' };
      const failure = state.failCard.get(token);
      if (failure !== undefined) return { ok: false, error: failure };
      return { ok: true, body: world.cards.get(token)! };
    },
    checkBadge: async (token): Promise<HostedBadgeVerdict> => {
      calls.push(`badge ${token}`);
      if (state.failBadge.has(token)) throw new Error('the hosted registry is rate limiting (HTTP 429)');
      return { url: `https://agent-registry-mcp.concordium.com/v1/check-badge/x?network=testnet`, badgeValid: true, cardSha256: toHex(sha256(world.cards.get(token)!)), issues: [] };
    },
  };
  return { world, ports, calls, state };
}

const read = (reads: AgentReads, token: bigint) => reads.agents.find((a) => a.tokenId === token.toString())!;

describe('readAgents', () => {
  it('reads every listed agent, in the format the page parses', async () => {
    const { ports, calls } = fakePorts();
    const reads = await readAgents(ports, AGENTS, { now: () => NOW });
    expect(agentReadsSchema.parse(JSON.parse(JSON.stringify(reads)))).toEqual(reads);
    expect(reads).toMatchObject({ format: AGENT_READS_FORMAT, network: 'testnet', readAt: '2026-11-26T08:00:00.000Z', error: null });
    expect(reads.agents.map((a) => a.tokenId)).toEqual(AGENTS.map((a) => a.tokenId.toString()));
    expect(isComplete(reads)).toBe(true);
    const meter = read(reads, METER);
    expect(meter.chain).toMatchObject({ ok: true, view: { ownerAccount: OWNER, status: 'Active' } });
    expect(meter.card).toMatchObject({ ok: true });
    expect(meter.signers).toEqual({ ok: true, keys: [{ keyId: toHex(encodeExternalKeyId(keyIdOf(METER))), registration: { status: 'Active', owner: OWNER, externalKey: toHex(encodeExternalKeyId(keyIdOf(METER))) } }] });
    expect(meter.hostedBadge).toMatchObject({ ok: true, badgeValid: true });
    // One registry reader for the refresh, bounded by its deadline; one CIS-8 read per signed card.
    expect(calls.filter((c) => c.startsWith('registry'))).toEqual([`registry until ${AGENT_READ_LIMITS.deadlineMs}`]);
    expect(calls.filter((c) => c.startsWith('ownerOfKey'))).toHaveLength(7);
  });

  it('passes the card bytes on unchanged', async () => {
    const { ports, world } = fakePorts();
    const reads = await readAgents(ports, AGENTS, { now: () => NOW });
    const card = read(reads, METER).card;
    expect(card?.ok && Buffer.from(card.body, 'base64url')).toEqual(Buffer.from(world.cards.get(METER)!));
  });

  it('keeps each failed read beside the others', async () => {
    const { ports, state } = fakePorts();
    state.failAgentOf.add(SCOUT);
    state.failCard.set(METER, 'BLOCKED_ADDRESS: 10.0.0.1 is not a public address');
    state.failBadge.add(METER);
    const reads = await readAgents(ports, AGENTS, { now: () => NOW });
    expect(read(reads, SCOUT)).toMatchObject({ chain: { ok: false, error: expect.stringContaining('node_unavailable') }, card: null, signers: null, hostedBadge: { ok: true } });
    expect(read(reads, METER)).toMatchObject({
      chain: { ok: true },
      card: { ok: false, error: 'BLOCKED_ADDRESS: 10.0.0.1 is not a public address' },
      signers: null,
      hostedBadge: { ok: false, error: 'the hosted registry is rate limiting (HTTP 429)' },
    });
    expect(isComplete(reads)).toBe(false);
    expect(agentReadsSchema.safeParse(reads).success).toBe(true);
  });

  it('says when its deadline cut a card fetch, so the page leaves the card unchecked', async () => {
    const { ports } = fakePorts();
    const cut: AgentReadPorts = {
      ...ports,
      fetchCard: async (url, deadlineAt) =>
        url.includes('meter') || deadlineAt < 0 ? { ok: false, error: 'no answer within the 45 s deadline', outOfTime: true } : ports.fetchCard(url, deadlineAt),
    };
    const reads = await readAgents(cut, AGENTS, { now: () => NOW });
    expect(read(reads, METER).card).toEqual({ ok: false, error: 'no answer within the 45 s deadline', outOfTime: true });
    expect(read(reads, SCOUT).card).toMatchObject({ ok: true });
    expect(agentReadsSchema.parse(JSON.parse(JSON.stringify(reads)))).toEqual(reads);
    expect(isComplete(reads)).toBe(false);
  });

  it('reports CIS-8 that could not be read', async () => {
    const { ports, state } = fakePorts();
    state.failCis8 = new Error('node_unavailable: CIS-8.ownerOfKey 0b24ef96…: gave up');
    const reads = await readAgents(ports, AGENTS, { now: () => NOW });
    expect(read(reads, METER).signers).toEqual({ ok: false, error: 'CIS-8 could not be read: node_unavailable: CIS-8.ownerOfKey 0b24ef96…: gave up' });
  });

  it('reads CIS-8 only for a pinned card with an OpenTab signature', async () => {
    const { ports, world, calls } = fakePorts();
    // Scout's agent_uri serves an unsigned card that is pinned; Meter's serves bytes that are not its pin.
    world.pin(SCOUT, bytesOf(cardFor(SCOUT)));
    world.cards.set(METER, bytesOf({ name: 'not the pinned card' }));
    const reads = await readAgents(ports, AGENTS, { now: () => NOW });
    expect(read(reads, SCOUT).signers).toBeNull();
    expect(read(reads, METER).signers).toBeNull();
    expect(read(reads, METER).card).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.startsWith('ownerOfKey'))).toHaveLength(5);
  });

  it('fetches nothing but an https agent_uri, and no URL a request names', async () => {
    const { ports, world, calls } = fakePorts();
    const v = world.views.get(METER)!;
    world.views.set(METER, { ...v, agentUri: 'data:application/json,{}' });
    const reads = await readAgents(ports, AGENTS, { now: () => NOW });
    expect(read(reads, METER).card).toBeNull();
    expect(calls.filter((c) => c.startsWith('card '))).toHaveLength(6);
    expect(calls.filter((c) => c.startsWith('card ')).every((c) => c.startsWith('card https://'))).toBe(true);
  });

  it('reads nothing from a node that is not on testnet, or that does not answer', async () => {
    const { ports, state, calls } = fakePorts();
    state.genesis = 'ab'.repeat(32);
    expect(await readAgents(ports, AGENTS, { now: () => NOW })).toMatchObject({ error: 'the node the server reads is not on Concordium testnet', agents: [] });
    expect(calls.filter((c) => c.startsWith('agentOf') || c.startsWith('card') || c.startsWith('badge'))).toEqual([]);
    const down = fakePorts().ports;
    const unanswering: AgentReadPorts = { ...down, registry: (d) => ({ ...down.registry(d), genesis: async () => Promise.reject(new Error('UNAVAILABLE: 429')) }) };
    expect((await readAgents(unanswering, AGENTS, { now: () => NOW })).error).toBe('the node could not be read: UNAVAILABLE: 429');
  });

  it('starts no agent past the deadline', async () => {
    const { ports } = fakePorts();
    let t = NOW;
    // Each agentOf takes 20 s of the clock: three agents start before the 45 s deadline (at 0, 20
    // and 40 s); the fourth would start at 60 s, so it and the rest are not read.
    const slow: AgentReadPorts = {
      ...ports,
      registry: (d) => {
        const r = ports.registry(d);
        return { ...r, agentOf: async (token) => ((t += 20_000), r.agentOf(token)) };
      },
    };
    const reads = await readAgents(slow, AGENTS, { now: () => t, concurrency: 1 });
    expect(reads.agents.map((a) => a.chain.ok)).toEqual([true, true, true, false, false, false, false]);
    expect(reads.agents[3]?.chain).toEqual({ ok: false, error: 'not read: over the 45 s limit' });
  });

  it('logs counts only', async () => {
    const { ports, state } = fakePorts();
    state.failCard.set(METER, 'HTTP 404');
    const fields = refreshLogFields(await readAgents(ports, AGENTS, { now: () => NOW }), 1234);
    expect(fields).toEqual({ ms: 1234, agents: 7, nodeOk: true, chainFailed: 0, cardFailed: 1, signersFailed: 0, badgeFailed: 0 });
  });
});

describe('cachedAgentReads', () => {
  const answer = (error: string | null = null): AgentReads => ({ format: AGENT_READS_FORMAT, network: 'testnet', readAt: new Date(NOW).toISOString(), error, agents: [] });

  function counted(results: (() => Promise<AgentReads>)[]) {
    let n = 0;
    const load = async (): Promise<AgentReads> => {
      const next = results[Math.min(n, results.length - 1)]!;
      n++;
      return next();
    };
    return { load, count: () => n };
  }

  it('runs one refresh for requests that arrive together', async () => {
    let release: (r: AgentReads) => void = () => undefined;
    const { load, count } = counted([() => new Promise<AgentReads>((resolve) => (release = resolve))]);
    const get = cachedAgentReads(load, { now: () => NOW });
    const both = Promise.all([get(), get()]);
    release(answer());
    expect(await both).toEqual([answer(), answer()]);
    expect(count()).toBe(1);
  });

  it('serves a complete answer for 2 minutes, then the same answer while it refreshes', async () => {
    let t = NOW;
    const { load, count } = counted([async () => answer(), async () => ({ ...answer(), readAt: 'later' }) as AgentReads]);
    const get = cachedAgentReads(load, { now: () => t });
    await get();
    t += AGENT_READ_LIMITS.freshMs - 1;
    await get();
    expect(count()).toBe(1);
    t += 1;
    expect((await get()).readAt).toBe(answer().readAt);
    expect(count()).toBe(2);
    await Promise.resolve();
    await Promise.resolve();
    expect((await get()).readAt).toBe('later');
  });

  it('asks again sooner after an answer with a failed read', async () => {
    let t = NOW;
    const { load, count } = counted([async () => answer('the node could not be read: UNAVAILABLE'), async () => answer()]);
    const get = cachedAgentReads(load, { now: () => t });
    await get();
    t += AGENT_READ_LIMITS.retryMs;
    await get();
    expect(count()).toBe(2);
  });

  it('keeps the last answer when a refresh throws, and fails a first request whose refresh throws', async () => {
    let t = NOW;
    const { load } = counted([async () => answer(), async () => Promise.reject(new Error('boom'))]);
    const get = cachedAgentReads(load, { now: () => t });
    await get();
    t += AGENT_READ_LIMITS.freshMs;
    expect(await get()).toEqual(answer());
    await new Promise((r) => setTimeout(r, 0));
    expect(await get()).toEqual(answer());
    const failing = cachedAgentReads(async () => Promise.reject(new Error('boom')), { now: () => t });
    await expect(failing()).rejects.toThrow('boom');
  });
});

describe('the live source', () => {
  it('reads the node of NODE_URL over TLS gRPC', () => {
    expect(grpcTarget('https://grpc.testnet.concordium.com:20000')).toEqual({ host: 'grpc.testnet.concordium.com', port: 20000 });
    expect(grpcTarget('https://node.opentab.example')).toEqual({ host: 'node.opentab.example', port: 443 });
    expect(() => grpcTarget('http://localhost:20000')).toThrow('NODE_URL must be https');
  });

  it('answers that it cannot read a node that is not https, without reading anything', async () => {
    const reads = await liveAgentReads('http://localhost:20000', jsonLogger(() => undefined), () => NOW)();
    expect(reads).toMatchObject({ error: 'the server reads the node over TLS gRPC: NODE_URL must be https', agents: [] });
  });
});

describe('GET /agents.json', () => {
  let dist: string;
  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'opentab-web-agents-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>OpenTab</title><div id="root"></div>');
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  const server = (agentReads: (() => Promise<AgentReads>) | null, lines: string[] = []) =>
    createWebServer({ runtime: runtimeConfig, distDir: dist, agentReads, logger: jsonLogger((l) => lines.push(l)), now: () => 0 });

  it('serves the reads as JSON for the browser to ask each time, with the security headers', async () => {
    const reads = await readAgents(fakePorts().ports, AGENTS, { now: () => NOW });
    const res = await server(async () => reads).request('/agents.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(agentReadsSchema.parse(await res.json())).toEqual(reads);
  });

  it('answers 503 when nothing could be read, and logs no detail', async () => {
    const lines: string[] = [];
    const res = await server(async () => Promise.reject(new Error('secret detail')), lines).request('/agents.json');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'agents_unavailable', message: 'The server could not read the agents. Try again shortly.' });
    expect(lines.join('\n')).not.toContain('secret detail');
    expect(lines.some((l) => l.includes('"event":"agent_reads_failed"'))).toBe(true);
  });

  it('is 404 without a source, and /agents is the app', async () => {
    const app = server(null);
    expect((await app.request('/agents.json')).status).toBe(404);
    const page = await app.request('/agents');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root">');
    expect((await app.request('/agents.json', { method: 'POST' })).status).toBe(405);
  });

  it('classifies both routes for logs', () => {
    expect(routeClass('/agents')).toBe('/agents');
    expect(routeClass('/agents.json')).toBe('/agents.json');
  });
});
