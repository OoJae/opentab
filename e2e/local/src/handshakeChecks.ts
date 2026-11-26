/**
 * The handshake's P1 checks in the local loop, TEST ONLY: a badge-valid A2A card for every party,
 * served over HTTP on 127.0.0.1 and pinned in the FakeBureau (`agent_uri`, `metadata_hash`), and
 * the real adapters of @opentab/handshake over them, as tab-gate's `main.ts` and the buyers wire
 * them: the card source and the badge verifier fetch through @opentab/registry's SSRF-safe fetch
 * (allowed to the card server only) and hash against the pin; the credential source reads each
 * owner's credentials (valid through 2030 unless a test says otherwise).
 */
import {
  accountAddressToBase58,
  agentTokenAddress,
  type AgentView,
  type ExternalKeyId,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  utf8,
} from '@opentab/codec';
import {
  type BadgeVerifier,
  type CardSource,
  type CredentialSource,
  registryBadgeVerifier,
  registryCardSource,
  registryCredentialSource,
} from '@opentab/handshake';
import type { FakeBureau } from './fakeBureau.js';
import type { SwitchableServer } from './loop.js';

/** The badge extension of Concordium's A2A cards (as onboarding builds it). */
const BADGE_EXTENSION_URI = 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1';
const HOSTED_CHECK_BADGE = 'https://agent-registry-mcp.concordium.com/v1/badge-check';

export interface CheckPorts {
  readonly badges: BadgeVerifier;
  readonly credentials: CredentialSource;
  readonly cards: CardSource;
}

export interface LoopCards {
  readonly server: SwitchableServer;
  /** Identity credentials (`validTo`, YYYYMM) per base58 owner account; unlisted owners hold one valid through 2030. */
  readonly credentials: Map<string, string[]>;
  /**
   * Serves the card of agent `token` declaring `a2aUrl`; with `pin` (default) the bureau pins its
   * hash. `ccdTab` adds a `urn:ccd-tab:v1` extension with these params.
   */
  pin(token: bigint, a2aUrl: string, opts?: { readonly pin?: boolean; readonly badge?: boolean; readonly ccdTab?: Readonly<Record<string, unknown>> }): void;
  /** Fresh adapters (empty caches), as `registryAdapters` builds them. */
  adapters(): CheckPorts;
}

/**
 * A card with a well-formed Concordium badge block for `agent` (unless `badge` is false), declaring
 * `a2aUrl`, and with `ccdTab` a `urn:ccd-tab:v1` extension carrying those params.
 */
export function badgeCard(agent: AgentView, a2aUrl: string, badge = true, ccdTab?: Readonly<Record<string, unknown>>): Uint8Array {
  const caip = (address: string) => `${TESTNET_CAIP2}:${address}`;
  const token = agentTokenAddress(TESTNET_CIS8004, agent.tokenId);
  const extension = {
    uri: BADGE_EXTENSION_URI,
    description: 'Verified by Concordium badge',
    required: false,
    params: {
      tokenAddress: `${TESTNET_CAIP2}/cis-2:${token}`,
      owner: { account: caip(accountAddressToBase58(agent.ownerAccount)) },
      ...(agent.agentWallet === null ? {} : { agentWallet: caip(accountAddressToBase58(agent.agentWallet)) }),
      contracts: {
        cis8004: `${TESTNET_CAIP2}:${TESTNET_CIS8004.index}.${TESTNET_CIS8004.subindex}`,
        cis8: `${TESTNET_CAIP2}:${TESTNET_CIS8.index}.${TESTNET_CIS8.subindex}`,
      },
      verify: 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.',
      verification: { service: 'Concordium Agent Registry', verifyUrl: `${HOSTED_CHECK_BADGE}/${token}` },
    },
  };
  return utf8(
    JSON.stringify({
      name: `loop agent ${agent.tokenId}`,
      description: 'TEST ONLY',
      version: '1.0.0',
      capabilities: {
        extensions: [...(badge ? [extension] : []), ...(ccdTab === undefined ? [] : [{ uri: 'urn:ccd-tab:v1', required: false, params: ccdTab }])],
      },
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [],
      supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: a2aUrl }],
    }),
  );
}

/** Serves the cards of `bureau`'s agents on `server`. */
export function loopCards(bureau: FakeBureau, server: SwitchableServer): LoopCards {
  const cards = new Map<string, Uint8Array>();
  server.setHandler((req) => {
    const body = cards.get(new URL(req.url).pathname);
    return body === undefined ? new Response('not found', { status: 404 }) : new Response(body, { headers: { 'content-type': 'application/json' } });
  });
  const credentials = new Map<string, string[]>();
  const chain = {
    agentOf: async (tokenId: bigint) => bureau.agentOf(tokenId),
    // The loop's cards are unsigned; a signed one would have its signer's CIS-8 binding read here.
    ownerOfKey: async (key: ExternalKeyId) => bureau.ownerOfKey(key),
  };
  /** `agentOf` as @opentab/registry reads it (base58 accounts, hex hash). */
  const registryAgentOf = async (tokenId: bigint | number | string) => {
    const a = bureau.agentOf(BigInt(tokenId));
    if (a === null) return null;
    return {
      tokenId: a.tokenId,
      ownerAccount: accountAddressToBase58(a.ownerAccount),
      agentUri: a.agentUri,
      metadataHash: a.metadataHash === null ? null : toHex(a.metadataHash),
      externalReference: null,
      agentWallet: a.agentWallet === null ? null : accountAddressToBase58(a.agentWallet),
      status: a.status,
      registeredAt: a.registeredAt,
      revokedAt: a.revokedAt,
      revocationReason: a.revocationReason,
      onChainMetadata: [],
    };
  };
  const accountEvidence = async (address: string) => ({
    address,
    accountIndex: 1n,
    accountThreshold: 1,
    isInitialAccount: false,
    credentials: (credentials.get(address) ?? ['203012']).map((validTo, index) => ({
      index,
      type: 'normal' as const,
      credId: index.toString(16).padStart(2, '0').repeat(48),
      ipIdentity: 0,
      policy: { createdAt: '202601', validTo },
      revocationThreshold: 1,
      arData: [],
    })),
  });
  const fetch = { testOnlyAllowOrigins: [server.url] };
  return {
    server,
    credentials,
    pin(token, a2aUrl, opts = {}) {
      const agent = bureau.agentOf(token);
      if (agent === null) throw new Error(`no agent ${token}`);
      const path = `/cards/${token}.json`;
      const bytes = badgeCard(agent, a2aUrl, opts.badge ?? true, opts.ccdTab);
      cards.set(path, bytes);
      bureau.setAgent({ ...agent, agentUri: `${server.url}${path}`, ...(opts.pin === false ? {} : { metadataHash: sha256(bytes) }) });
    },
    adapters: () => ({
      cards: registryCardSource(chain, { fetch }),
      badges: registryBadgeVerifier({ agentOf: registryAgentOf }, { fetch }),
      credentials: registryCredentialSource({ accountEvidence }),
    }),
  };
}
