/**
 * Test fixtures: TEST-ONLY accounts derived from public labels, agent records, cards (a valid A2A
 * v1.0 card with the badge, and broken ones), and fakes for the chain, the card fetch and the
 * hosted MCP builders.
 */
import { createHash } from 'node:crypto';
import { encodeAgentCard } from '@opentab/agent-kit';
import { encodeSetAgentUriParams, localBadge } from '@opentab/onboard';
import { accountToBase58, type AgentView, type CardFetch, type Cis8Registration, type ExternalKeyId, serializeExternalKeyId } from '@opentab/registry';
import { fromHex, toHex } from '@opentab/codec';
import type { CardFetcher, NotaryChain } from '../src/index.js';

export function testAccount(label: string): string {
  return accountToBase58(new Uint8Array(createHash('sha256').update(`opentab notary TEST-ONLY account: ${label}`).digest()));
}

export const OWNER = testAccount('owner');
export const WALLET = testAccount('wallet');
export const OTHER = testAccount('other');
export const TOKEN = 5n;
export const T0 = Date.UTC(2026, 10, 19, 12);
export const HOST = 'https://cards.team.example';
export const AGENT_URI = `${HOST}/agent.json`;

export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A valid A2A v1.0 card for TOKEN, with the badge naming WALLET. */
export function goodCardJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  const badge = localBadge({ tokenId: TOKEN, owner: OWNER, agentWallet: WALLET });
  return {
    name: 'Probe',
    description: 'Answers questions about probes.',
    supportedInterfaces: [{ url: 'https://agent.team.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: { streaming: false, extensions: [badge.extension] },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{ id: 'probe', name: 'Probe', description: 'Probes things.', tags: ['probe'] }],
    registrations: badge.registrations,
    ...over,
  };
}

export function goodCardBytes(over: Record<string, unknown> = {}): Uint8Array {
  return encodeAgentCard(goodCardJson(over));
}

/** An A2A v0.3 card with a legacy badge, an http URL and a credentialed URL. */
export function legacyCardJson(): Record<string, unknown> {
  return {
    protocolVersion: '0.3.0',
    name: 'Old probe',
    description: 'Old',
    url: 'http://agent.team.example/a2a',
    preferredTransport: 'JSONRPC',
    additionalInterfaces: [{ url: 'https://agent.team.example/grpc', transport: 'grpc' }],
    documentation_url: 'https://user:pw@docs.team.example/probe',
    capabilities: { streaming: false },
    default_input_modes: ['text/plain'],
    skills: [{ id: 'probe', name: 'Probe', description: '' }],
    concordium: { tokenAddress: 'x' },
    signatures: [{ protected: 'e30', signature: 'c2ln' }],
  };
}

export function agentView(over: Partial<AgentView> = {}): AgentView {
  return {
    tokenId: TOKEN,
    ownerAccount: OWNER,
    agentUri: AGENT_URI,
    metadataHash: sha(goodCardBytes()),
    externalReference: null,
    agentWallet: WALLET,
    status: 'Active',
    registeredAt: BigInt(T0),
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
    ...over,
  };
}

/** A chain with one agent (or none) and CIS-8 key bindings; `down` makes reads fail. */
export class FakeChain implements NotaryChain {
  agent: AgentView | null = agentView();
  /** CIS-8 registrations by serialized key id (hex). */
  readonly keys = new Map<string, Cis8Registration>();
  down = false;
  reads = 0;

  async agentOf(token: bigint): Promise<AgentView | null> {
    this.reads++;
    if (this.down) throw new Error('UNAVAILABLE');
    return this.agent !== null && token === this.agent.tokenId ? this.agent : null;
  }

  async ownerOfKey(key: ExternalKeyId): Promise<Cis8Registration | null> {
    this.reads++;
    if (this.down) throw new Error('UNAVAILABLE');
    return this.keys.get(toHex(serializeExternalKeyId(key))) ?? null;
  }
}

/** Card hosting by URI; unknown URIs fail like an unreachable host. */
export class FakeHost {
  readonly files = new Map<string, Uint8Array>([[AGENT_URI, goodCardBytes()]]);
  readonly fetched: string[] = [];

  readonly fetch: CardFetcher = async (uri): Promise<CardFetch> => {
    this.fetched.push(uri);
    const body = this.files.get(uri);
    return body === undefined ? { ok: false, uri, error: 'fetch failed: ENOTFOUND' } : { ok: true, uri, status: 200, body };
  };
}

/** The hosted MCP builders, answering like the live service (or as told). */
export class FakeMcp {
  mode: 'ok' | 'down' | 'wrong_badge' | 'wrong_param' = 'ok';
  readonly calls: string[] = [];

  async buildAgentBadge(a: { cardJson: string; owner: string; tokenId: bigint; agentWallet: string }): Promise<string> {
    this.calls.push('build_agent_badge');
    if (this.mode === 'down') throw new Error('HTTP 503');
    const badge = localBadge({ tokenId: a.tokenId, owner: a.owner, agentWallet: this.mode === 'wrong_badge' ? a.owner : a.agentWallet });
    const card = JSON.parse(a.cardJson) as Record<string, unknown>;
    return JSON.stringify({ protocolVersion: '0.3.0', ...card, capabilities: { extensions: [badge.extension] }, registrations: badge.registrations });
  }

  async buildSetAgentUri(a: { tokenId: bigint; agentUri: string; metadataHashHex: string; sender: string }): Promise<string> {
    this.calls.push('build_set_agent_uri');
    if (this.mode === 'down') throw new Error('HTTP 503');
    const hex = toHex(encodeSetAgentUriParams({ tokenId: a.tokenId, agentUri: a.agentUri, metadataHash: fromHex(a.metadataHashHex, 32) }));
    return this.mode === 'wrong_param' ? `${hex}00` : hex.toUpperCase();
  }
}
