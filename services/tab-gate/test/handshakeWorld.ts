/**
 * A handshake world for tab-gate's tests and its latency bench, TEST ONLY: a buyer's T0 line and
 * this seller on an in-memory chain (each read optionally delayed), badge-valid agent cards served
 * over real HTTP on 127.0.0.1 (each answer optionally delayed), the line owners' credentials, and
 * the real P1 adapters of @opentab/handshake over them: cards fetched through @opentab/registry's
 * SSRF-safe fetch (allowed to the local server only) and hashed against `metadata_hash`, local
 * badge recomputation, credential expiries, each with its cache.
 */
import { serve } from '@hono/node-server';
import {
  accountAddressToBase58,
  agentTokenAddress,
  type AgentView,
  ed25519KeyId,
  ed25519PublicKey,
  encodeExternalKeyId,
  encodeStandingOfParams,
  type ExternalKeyId,
  type LineView,
  type Registration,
  type SellerView,
  sha256,
  type Standing,
  type StandingKey,
  TESTNET_CIS8004,
  toHex,
  utf8,
} from '@opentab/codec';
import { a2aRoute } from '@opentab/agent-kit';
import {
  a2aHandshakeExtension,
  a2aTransport,
  gateForward,
  type HandshakeChain,
  HandshakeInitiator,
  type HandshakeTransport,
  type InitiatorConfig,
  registryBadgeVerifier,
  registryCardSource,
  registryCredentialSource,
  type TransportOptions,
} from '@opentab/handshake';
import { Hono } from 'hono';
import type { HandshakeBuyerSigner } from '@opentab/handshake';
import {
  type AgentView as RegistryAgentView,
  accountCaip10,
  agentBadge,
  BADGE_EXTENSION_URI,
  CIS8,
  CIS8004,
  contractCaip,
  HOSTED_REST_BASE,
  TESTNET_CAIP2,
} from '@opentab/registry';
import type { HandshakeChecks } from '../src/index.js';
import { BUREAU, BUYER_SEED, GENESIS, PUBLIC, SELLER_SEED, SELLER_TOKEN, T0 } from './helpers.js';

export const CCD = 1_000_000n;
export const BUYER_TOKEN = 5n;
export const LINE_ID = 2n;
export const HANDSHAKE_URL = `${PUBLIC}/.well-known/ccd-tab/handshake`;
export const SELLER_BADGE = agentTokenAddress(TESTNET_CIS8004, SELLER_TOKEN);
/** A credential valid through 2030, and one that ends with November 2026 (before the line does). */
export const VALID_TO_LATER = '203012';
export const VALID_TO_SOON = '202611';

const account = (label: string): Uint8Array => sha256(utf8(`opentab tab-gate handshake TEST-ONLY account: ${label}`));
export const BUYER_OWNER = account('buyer owner');
export const BUYER_WALLET = account('buyer wallet');
export const SELLER_OWNER = account('seller owner');
export const SELLER_WALLET = account('seller wallet');
export const BUYER_KEY = ed25519KeyId(ed25519PublicKey(BUYER_SEED));
export const SELLER_KEY = ed25519KeyId(ed25519PublicKey(SELLER_SEED));

const ZERO: Standing = Object.freeze({ k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 });
const sleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** An in-memory {@link HandshakeChain} with a delay per read. */
export class FakeHandshakeChain implements HandshakeChain {
  readonly agents = new Map<bigint, AgentView>();
  readonly keys = new Map<string, Registration>();
  readonly lines = new Map<bigint, LineView>();
  readonly sellers = new Map<bigint, SellerView>();
  readonly standings = new Map<string, Standing>();
  /** Identity credentials (`validTo`, YYYYMM) per base58 account. */
  readonly credentials = new Map<string, string[]>();
  latencyMs = 0;
  reads = 0;

  async #read<T>(value: () => T): Promise<T> {
    this.reads++;
    await sleep(this.latencyMs);
    return value();
  }

  bindKey(owner: Uint8Array, key: ExternalKeyId): void {
    this.keys.set(toHex(encodeExternalKeyId(key)), { owner, externalKey: key, proofScheme: 'solana-ed25519', metadata: [], status: 'Active', lastUpdated: BigInt(T0 - 86_400_000) });
  }
  agentOf(tokenId: bigint) {
    return this.#read(() => this.agents.get(tokenId) ?? null);
  }
  ownerOfKey(key: ExternalKeyId) {
    return this.#read(() => this.keys.get(toHex(encodeExternalKeyId(key))) ?? null);
  }
  lineOf(lineId: bigint) {
    return this.#read(() => this.lines.get(lineId) ?? null);
  }
  sellerOf(tokenId: bigint) {
    return this.#read(() => this.sellers.get(tokenId) ?? null);
  }
  standingOf(key: StandingKey) {
    return this.#read(() => this.standings.get(toHex(encodeStandingOfParams(key))) ?? ZERO);
  }
  registryModulesOk() {
    return this.#read(() => true);
  }
  /** getAccountInfo's credentials, as @opentab/registry's `accountEvidence` reads them. */
  accountEvidence(address: string) {
    return this.#read(() => ({
      address,
      accountIndex: 1n,
      accountThreshold: 1,
      isInitialAccount: false,
      credentials: (this.credentials.get(address) ?? []).map((validTo, index) => ({
        index,
        type: 'normal' as const,
        credId: index.toString(16).padStart(2, '0').repeat(48),
        ipIdentity: 0,
        policy: { createdAt: '202601', validTo },
        revocationThreshold: 1,
        arData: [],
      })),
    }));
  }
  /** `agentOf` as @opentab/registry reads it (base58 accounts, hex hash), for the badge verifier. */
  async registryAgentOf(tokenId: bigint): Promise<RegistryAgentView | null> {
    const a = await this.agentOf(tokenId);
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
  }
}

/**
 * An A2A card with a well-formed Concordium badge block (as onboarding builds it) for `token`,
 * declaring `a2aUrl`. `badgeOwner` lets a test name another owner than the registry's.
 */
export function agentCard(token: bigint, owner: Uint8Array, wallet: Uint8Array, a2aUrl: string, opts: { readonly badgeOwner?: Uint8Array; readonly badge?: boolean } = {}): Uint8Array {
  const badge = agentBadge(token);
  const extension = {
    uri: BADGE_EXTENSION_URI,
    description: 'Verified by Concordium badge',
    required: false,
    params: {
      tokenAddress: `${TESTNET_CAIP2}/cis-2:${badge}`,
      owner: { account: accountCaip10(accountAddressToBase58(opts.badgeOwner ?? owner)) },
      agentWallet: accountCaip10(accountAddressToBase58(wallet)),
      contracts: { cis8004: contractCaip(CIS8004.address), cis8: contractCaip(CIS8.address) },
      verify: 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.',
      verification: { service: 'Concordium Agent Registry', verifyUrl: `${HOSTED_REST_BASE}/v1/badge-check/${badge}` },
    },
  };
  return utf8(
    JSON.stringify({
      name: `test agent ${token}`,
      description: 'TEST ONLY',
      version: '1.0.0',
      capabilities: { extensions: opts.badge === false ? [] : [extension] },
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [],
      supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: a2aUrl }],
    }),
  );
}

/** Agent cards over HTTP on 127.0.0.1: `GET /cards/<token>.json`, each answer after `delayMs`. */
export interface CardServer {
  readonly url: string;
  readonly cards: Map<bigint, Uint8Array>;
  /** Tokens whose card host is down: their requests are answered 503. */
  readonly down: Set<bigint>;
  delayMs: number;
  requests: number;
  close(): Promise<void>;
}

export async function cardServer(): Promise<CardServer> {
  const cards = new Map<bigint, Uint8Array>();
  const down = new Set<bigint>();
  let server: ReturnType<typeof serve> | undefined;
  const state = { delayMs: 0, requests: 0 };
  const port = await new Promise<number>((resolve) => {
    server = serve(
      {
        hostname: '127.0.0.1',
        port: 0,
        fetch: async (req) => {
          state.requests++;
          await sleep(state.delayMs);
          const m = /^\/cards\/([0-9]+)\.json$/.exec(new URL(req.url).pathname);
          const token = m === null ? undefined : BigInt(m[1] as string);
          if (token !== undefined && down.has(token)) return new Response('unavailable', { status: 503 });
          const body = token === undefined ? undefined : cards.get(token);
          return body === undefined ? new Response('not found', { status: 404 }) : new Response(body, { headers: { 'content-type': 'application/json' } });
        },
      },
      (info) => resolve(info.port),
    );
  });
  return {
    url: `http://127.0.0.1:${port}`,
    cards,
    down,
    get delayMs() {
      return state.delayMs;
    },
    set delayMs(ms: number) {
      state.delayMs = ms;
    },
    get requests() {
      return state.requests;
    },
    set requests(n: number) {
      state.requests = n;
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (server === undefined) return resolve();
        (server as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export interface HandshakeWorld {
  readonly chain: FakeHandshakeChain;
  readonly server: CardServer;
  /** Serves `bytes` as `token`'s card; with `pin` (default) the chain pins their hash as `metadata_hash`. */
  setCard(token: bigint, bytes: Uint8Array, opts?: { readonly pin?: boolean }): void;
  /** Fresh P1 adapters (empty caches) over this world, as `registryAdapters` builds them. */
  adapters(ttlMs?: number): Required<HandshakeChecks>;
  close(): Promise<void>;
}

/** The world at the fixtures' time T0: line 2 of buyer agent 5, seller 77 at {@link PUBLIC}. */
export async function handshakeWorld(): Promise<HandshakeWorld> {
  const chain = new FakeHandshakeChain();
  const server = await cardServer();
  const now = BigInt(T0);
  const agent = (tokenId: bigint, owner: Uint8Array, wallet: Uint8Array): AgentView => ({
    tokenId,
    ownerAccount: owner,
    agentUri: null,
    metadataHash: null,
    externalReference: null,
    agentWallet: wallet,
    status: 'Active',
    registeredAt: now - 30n * 86_400_000n,
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  });
  chain.agents.set(BUYER_TOKEN, agent(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET));
  chain.agents.set(SELLER_TOKEN, agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET));
  chain.bindKey(BUYER_OWNER, BUYER_KEY);
  chain.bindKey(SELLER_OWNER, SELLER_KEY);
  chain.lines.set(LINE_ID, {
    buyerToken: BUYER_TOKEN,
    owner: BUYER_OWNER,
    buyerWallet: BUYER_WALLET,
    sessionKey: BUYER_KEY,
    tier: 0,
    standingKey: { kind: 'account', account: BUYER_OWNER },
    lineLimit: 100n * CCD,
    perSellerMax: 25n * CCD,
    maxCycleMs: 86_400_000n,
    validUntil: now + 30n * 86_400_000n,
    openTotal: 0n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: sha256(utf8('line terms')),
    openedAt: now - 3_600_000n,
  });
  chain.sellers.set(SELLER_TOKEN, {
    owner: SELLER_OWNER,
    wallet: SELLER_WALLET,
    idp: 0,
    createdAt: now - 365n * 86_400_000n,
    sessionKey: SELLER_KEY,
    policy: {
      maxTabLimit: 50n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 7n * 86_400_000n,
      maxNewTabsPerDay: 100,
      priceScheduleHash: sha256(utf8('price schedule')),
      admitBadgeInvalid: false,
    },
    registeredAt: now - 10n * 86_400_000n,
    day: 0n,
    tabsToday: 0,
  });
  chain.credentials.set(accountAddressToBase58(BUYER_OWNER), [VALID_TO_LATER]);

  const setCard = (token: bigint, bytes: Uint8Array, opts: { readonly pin?: boolean } = {}): void => {
    server.cards.set(token, bytes);
    const a = chain.agents.get(token);
    if (a === undefined) return;
    chain.agents.set(token, { ...a, agentUri: `${server.url}/cards/${token}.json`, ...(opts.pin === false ? {} : { metadataHash: sha256(bytes) }) });
  };
  setCard(BUYER_TOKEN, agentCard(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET, 'https://buyer.example/a2a/v1'));
  setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, `${PUBLIC}/a2a/v1`));

  const fetch = { testOnlyAllowOrigins: [server.url] };
  return {
    chain,
    server,
    setCard,
    adapters: (ttlMs = 300_000) => ({
      cards: registryCardSource(chain, { ttlMs, fetch }),
      badges: registryBadgeVerifier({ agentOf: (t) => chain.registryAgentOf(BigInt(t)) }, { ttlMs, fetch }),
      credentials: registryCredentialSource({ accountEvidence: (a) => chain.accountEvidence(a) }, { ttlMs }),
    }),
    close: () => server.close(),
  };
}

/** A transport into a Hono app (the gate), with extra request headers and the server `env` it sees. */
export function appTransport(
  app: { fetch(request: Request, env?: unknown): Response | Promise<Response> },
  opts: { readonly headers?: Readonly<Record<string, string>>; readonly remoteAddress?: string } = {},
): HandshakeTransport & { posts: number } {
  const env = opts.remoteAddress === undefined ? undefined : { incoming: { socket: { remoteAddress: opts.remoteAddress } } };
  const t = {
    posts: 0,
    async post(url: string, body: string) {
      t.posts++;
      const res = await app.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...opts.headers }, body }), env);
      return { status: res.status, contentType: res.headers.get('content-type'), body: new Uint8Array(await res.arrayBuffer()) };
    },
  };
  return t;
}

/** The seller agent's A2A endpoint, declared in the seller's card (`${PUBLIC}/a2a/v1`). */
export const A2A_URL = `${PUBLIC}/a2a/v1`;

type FetchApp = { fetch(request: Request, env?: unknown): Response | Promise<Response> };

/**
 * The seller agent's public A2A endpoint in front of a gate, as Meter and Notary serve it: agent-kit's
 * JSON-RPC route with the handshake's A2A extension, relaying each hello to the gate's handshake
 * route (`gateForward`), here in process.
 */
export function a2aFront(gate: FetchApp): Hono {
  const app = new Hono();
  const toGate = (input: string | URL | Request, init?: RequestInit): Promise<Response> => Promise.resolve(gate.fetch(new Request(input, init)));
  a2aRoute(app, {
    skills: [{ id: 'about', handle: () => ({ parts: [{ text: 'TEST ONLY seller' }] }) }],
    extensions: [a2aHandshakeExtension(gateForward({ gateUrl: 'http://gate.internal:8403', fetch: toGate as typeof fetch }))],
  });
  return app;
}

/**
 * The buyer's A2A transport into `front`, with headers a platform proxy adds (for example the
 * client's address in `X-Forwarded-For`).
 */
export function a2aFrontTransport(front: FetchApp, headers: Readonly<Record<string, string>> = {}): HandshakeTransport & { posts: number } {
  const inner = a2aTransport({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      for (const [k, v] of Object.entries(headers)) req.headers.set(k, v);
      return front.fetch(req);
    }) as typeof fetch,
  });
  const t = {
    posts: 0,
    post(url: string, body: string, opts: TransportOptions) {
      t.posts++;
      return inner.post(url, body, opts);
    },
  };
  return t;
}

/** The buyer of line 2, dialling through `transport`, with the P1 checks given. */
export function buyer(signer: HandshakeBuyerSigner, chain: HandshakeChain, transport: HandshakeTransport, now: () => number, over: Partial<InitiatorConfig> = {}): HandshakeInitiator {
  return new HandshakeInitiator({ chain, signer, genesis: GENESIS, bureau: BUREAU, buyerToken: BUYER_TOKEN, lineId: LINE_ID, transport, now, ...over });
}

/** The handshake request the buyer makes, with its own price caps. */
export const REQUEST = Object.freeze({
  url: HANDSHAKE_URL,
  sellerBadge: SELLER_BADGE,
  limit: 10n * CCD,
  cycleMs: 3_600_000n,
  maxLanes: 4,
  maxPricePerCall: CCD / 100n,
  cycleBudget: 2n * CCD,
});
