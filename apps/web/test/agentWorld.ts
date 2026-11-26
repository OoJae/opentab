/**
 * OpenTab's seven agents (docs/deployments/testnet.json, through the CLI's `listedAgents`) as a test
 * world: each a CIS-8004 record on a fake node, a card signed by its own session key (synthetic keys
 * and accounts), and the server's reads of both, every check passing until a test changes something.
 * The Bureau signs with an attestor key, as on testnet.
 */
import {
  accountAddressFromBase58,
  type AgentView,
  ATTESTOR_KEY_NAMESPACE,
  base64urlEncode,
  cardKid,
  cardProtected,
  cardSigningInput,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeExternalKeyId,
  type ExternalKeyId,
  SESSION_KEY_NAMESPACE,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  toHex,
  utf8,
  withCardSignature,
} from '@opentab/codec';
import { type ListedAgent, listedAgents } from '@useopentab/cli/browser';
import { AGENT_READS_FORMAT, type AgentRead, type AgentReads } from '../src/lib/agentReads.js';
import { addressFrom, type FakeServices, fakeServices, NOW, OWNER } from './fakes.js';

export const AGENTS: readonly ListedAgent[] = listedAgents();
export const METER = 1494n;
export const SCOUT = 1492n;
export const BUREAU = 1496n;

const agentOf = (token: bigint): ListedAgent => {
  const a = AGENTS.find((x) => x.tokenId === token);
  if (a === undefined) throw new Error(`agent ${token} is not listed`);
  return a;
};

/** Each agent's own signing seed (32 bytes). */
export const seedOf = (token: bigint): Uint8Array => sha256(utf8(`opentab test bytes: agent ${token} signing key`));
export const keyIdOf = (token: bigint): ExternalKeyId =>
  ed25519KeyId(ed25519PublicKey(seedOf(token)), agentOf(token).role === 'operator' ? ATTESTOR_KEY_NAMESPACE : SESSION_KEY_NAMESPACE);
/** Each agent's registry agentWallet: another account than the owner. */
export const walletOf = (token: bigint): string => addressFrom(Number(token % 200n) + 20);
export const hostOf = (token: bigint): string => `https://${agentOf(token).slug}.opentab.example`;

/** An agent card in the shape OpenTab's cards have (A2A v1.0, the ccd-tab extension, `services`). */
export function cardFor(token: bigint): Record<string, unknown> {
  const agent = agentOf(token);
  const host = hostOf(token);
  const seller = agent.role === 'seller';
  return {
    name: agent.name,
    description: `${agent.name}, a test agent`,
    version: '1.0.0',
    supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: `${host}/a2a/v1` }],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: 'urn:ccd-tab:v1',
          required: false,
          description: 'Pays and accepts metered calls on ccd-tab/v1 tabs',
          params: {
            binding: 'ccd-tab/v1',
            role: agent.role,
            agentWallet: `${TESTNET_CAIP2}:${walletOf(token)}`,
            ...(seller ? { handshakeBindings: ['http', 'a2a'], handshakeUrl: `${host}/.well-known/ccd-tab/handshake` } : {}),
          },
        },
      ],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{ id: 'main', name: 'Main', description: 'The test skill.', tags: ['test'] }],
    services: [{ name: 'api', endpoint: `${host}/v1` }, ...(token === METER ? [{ name: 'MCP', endpoint: `${host}/mcp`, version: '2025-11-25' }] : [])],
    registrations: [{ agentId: Number(token), agentRegistry: `${TESTNET_CAIP2}:12802.0` }],
  };
}

/** `card` with an A2A signature by `seed` under the kid of `keyId` (what keyd's signCard does). */
export function signCard(card: Record<string, unknown>, seed: Uint8Array, keyId: ExternalKeyId): Record<string, unknown> {
  const prot = cardProtected(cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId }));
  return withCardSignature(card, { protected: prot, signature: base64urlEncode(ed25519Sign(cardSigningInput(prot, card), seed)) });
}

export const bytesOf = (card: unknown): Uint8Array => utf8(JSON.stringify(card));

/** The world: the node's records, the served cards and the server's reads, all consistent. */
export interface AgentWorld {
  /** The card bytes each agent's agent_uri serves. */
  readonly cards: Map<bigint, Uint8Array>;
  /** The on-chain records (codec form), as the fake node answers them. */
  readonly views: Map<bigint, AgentView>;
  /** The server's reads, per agent (tests change them before `reads()`). */
  readonly server: Map<bigint, AgentRead>;
  /** The server's answer. */
  reads(): AgentReads;
  /** Fake services with the node's records and the server's answer. */
  services(): FakeServices;
  /** Pins `bytes` for an agent: on chain, served, and read by the server (with its CIS-8 reads). */
  pin(token: bigint, bytes: Uint8Array): void;
}

function serverRead(token: bigint, view: AgentView, body: Uint8Array): AgentRead {
  const keyId = toHex(encodeExternalKeyId(keyIdOf(token)));
  return {
    tokenId: token.toString(),
    chain: {
      ok: true,
      view: {
        ownerAccount: OWNER,
        agentWallet: walletOf(token),
        agentUri: view.agentUri,
        metadataHash: view.metadataHash === null ? null : toHex(view.metadataHash),
        status: view.status,
        registeredAt: view.registeredAt.toString(),
        revokedAt: null,
        revocationReason: null,
      },
    },
    card: { ok: true, url: view.agentUri ?? '', body: base64urlEncode(body) },
    signers: { ok: true, keys: [{ keyId, registration: { status: 'Active', owner: OWNER, externalKey: keyId } }] },
    hostedBadge: { ok: true, url: `https://agent-registry-mcp.concordium.com/v1/check-badge/b${token}?network=testnet`, badgeValid: true, cardSha256: toHex(sha256(body)), issues: [] },
  };
}

export function agentWorld(): AgentWorld {
  const cards = new Map<bigint, Uint8Array>();
  const views = new Map<bigint, AgentView>();
  const server = new Map<bigint, AgentRead>();
  const pin = (token: bigint, bytes: Uint8Array): void => {
    const view: AgentView = {
      tokenId: token,
      ownerAccount: accountAddressFromBase58(OWNER),
      agentUri: `${hostOf(token)}/cards/${toHex(sha256(bytes))}.json`,
      metadataHash: sha256(bytes),
      externalReference: null,
      agentWallet: accountAddressFromBase58(walletOf(token)),
      status: 'Active',
      registeredAt: 1_764_000_000_000n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
    cards.set(token, bytes);
    views.set(token, view);
    server.set(token, serverRead(token, view, bytes));
  };
  for (const a of AGENTS) pin(a.tokenId, bytesOf(signCard(cardFor(a.tokenId), seedOf(a.tokenId), keyIdOf(a.tokenId))));
  const reads = (): AgentReads => ({
    format: AGENT_READS_FORMAT,
    network: 'testnet',
    readAt: new Date(NOW - 60_000).toISOString(),
    error: null,
    agents: AGENTS.map((a) => server.get(a.tokenId) as AgentRead),
  });
  return {
    cards,
    views,
    server,
    reads,
    pin,
    services: () => {
      const s = fakeServices({ agentReads: async () => reads() });
      s.registry.fail = null;
      for (const [token, view] of views) s.registry.agents.set(token, view);
      return s;
    },
  };
}
