/**
 * Test fakes: an in-memory chain holding one consistent buyer and seller, seed-backed signers and
 * helpers that build signed hellos. Every key here is TEST-ONLY, derived from a public label.
 */
import {
  type AgentView,
  agentTokenAddress,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  encodeExternalKeyId,
  encodeStandingOfParams,
  type ExternalKeyId,
  type HandshakeAccept,
  type HandshakeHello,
  type HandshakeHelloWithKeyId,
  helloSigningBytes,
  jcsString,
  keccak256,
  type LineView,
  type Registration,
  type SellerView,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  sessionKeyIdHex,
  sha256,
  signAccept,
  signHello,
  type Standing,
  type StandingKey,
  type TabAgreementV1,
  TabAgreementV1Codec,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import {
  createHandshakeHandler,
  type HandshakeBuyerSigner,
  type HandshakeChain,
  type HandshakeHandlerOptions,
  HandshakeInitiator,
  HandshakeResponder,
  type HandshakeSellerSigner,
  type HandshakeTransport,
  inProcessTransport,
  type InitiatorConfig,
  type ResponderConfig,
} from '../src/index.js';

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab handshake TEST-ONLY seed: ${label}`));
}

export function bytes32(label: string): Uint8Array {
  return sha256(utf8(`opentab handshake test bytes: ${label}`));
}

/** 18 Nov 2026, 00:00:00 UTC. */
export const NOW_MS = Date.UTC(2026, 10, 18);
export const DAY = 86_400_000;

export const GENESIS = testnetGenesis();
export const BUREAU = contractAddress(9000n, 0n);
export const BUYER_TOKEN = 101n;
export const SELLER_TOKEN = 202n;
export const OTHER_SELLER_TOKEN = 303n;
export const LINE_ID = 7n;
export const BUYER_BADGE = agentTokenAddress(TESTNET_CIS8004, BUYER_TOKEN);
export const SELLER_BADGE = agentTokenAddress(TESTNET_CIS8004, SELLER_TOKEN);
export const OTHER_SELLER_BADGE = agentTokenAddress(TESTNET_CIS8004, OTHER_SELLER_TOKEN);
export const SELLER_URL = 'https://seller.example/.well-known/ccd-tab/handshake';
export const OTHER_SELLER_URL = 'https://other-seller.example/.well-known/ccd-tab/handshake';

export const BUYER_SEED = testSeed('buyer session key');
export const SELLER_SEED = testSeed('seller session key');
export const OTHER_SELLER_SEED = testSeed('other seller session key');
export const ATTACKER_SEED = testSeed('attacker key');
export const BUYER_PUB = ed25519PublicKey(BUYER_SEED);
export const SELLER_PUB = ed25519PublicKey(SELLER_SEED);
export const OTHER_SELLER_PUB = ed25519PublicKey(OTHER_SELLER_SEED);
export const BUYER_KEY = ed25519KeyId(BUYER_PUB);
export const SELLER_KEY = ed25519KeyId(SELLER_PUB);
export const OTHER_SELLER_KEY = ed25519KeyId(OTHER_SELLER_PUB);

export const BUYER_OWNER = bytes32('buyer owner account');
export const BUYER_WALLET = bytes32('buyer agent wallet');
export const SELLER_OWNER = bytes32('seller owner account');
export const SELLER_WALLET = bytes32('seller agent wallet');
export const OTHER_SELLER_OWNER = bytes32('other seller owner');
export const OTHER_SELLER_WALLET = bytes32('other seller wallet');
export const STRANGER = bytes32('stranger account');
export const SUBJECT_KEY = bytes32('T1 subject key');
export const TERMS_HASH = bytes32('seller terms document');
export const PRICE_SCHEDULE_HASH = bytes32('price schedule');

export const CCD = 1_000_000n;

/** A seed-backed buyer signer (the handshake subset of keyd's BuyerSigner). */
export class SeedBuyerSigner implements HandshakeBuyerSigner {
  readonly #seed: Uint8Array;
  readonly #key: ExternalKeyId;

  constructor(seed: Uint8Array) {
    this.#seed = seed;
    this.#key = ed25519KeyId(ed25519PublicKey(seed));
  }

  async keyId(): Promise<ExternalKeyId> {
    return this.#key;
  }
  async publicKey(): Promise<Uint8Array> {
    return this.#key.publicKey;
  }
  async signHello(hello: HandshakeHello): Promise<Uint8Array> {
    return signHello(hello, this.#seed);
  }
  async signAgreement(agreement: TabAgreementV1): Promise<Uint8Array> {
    return TabAgreementV1Codec.sign(agreement, this.#seed);
  }
}

/**
 * The TEST-ONLY EVM buyer session key of spec §2a and spec/vectors (`evm`):
 * keccak256("opentab TEST-ONLY seed: evm session key"). Never funded or bound.
 */
export const EVM_SECRET = keccak256(utf8('opentab TEST-ONLY seed: evm session key'));
export const EVM_PUB = secp256k1PublicKey(EVM_SECRET);
export const EVM_KEY = secp256k1KeyId(EVM_PUB);
export const OTHER_EVM_SECRET = keccak256(utf8('opentab TEST-ONLY seed: another evm session key'));

/** A secret-backed EVM buyer signer: EIP-191 `personal_sign` over the exact bytes, 64-byte `r‖s`. */
export class EvmBuyerSigner implements HandshakeBuyerSigner {
  readonly #secret: Uint8Array;
  readonly #key: ExternalKeyId;

  constructor(secret: Uint8Array = EVM_SECRET, namespace?: string) {
    this.#secret = secret;
    this.#key = secp256k1KeyId(secp256k1PublicKey(secret), namespace);
  }

  async keyId(): Promise<ExternalKeyId> {
    return this.#key;
  }
  async publicKey(): Promise<Uint8Array> {
    return this.#key.publicKey;
  }
  async signHello(hello: HandshakeHello | HandshakeHelloWithKeyId): Promise<Uint8Array> {
    return secp256k1SignEip191(helloSigningBytes(hello), this.#secret);
  }
  async signAgreement(agreement: TabAgreementV1): Promise<Uint8Array> {
    return secp256k1SignEip191(TabAgreementV1Codec.encode(agreement), this.#secret);
  }
}

/** A seed-backed seller signer (the handshake subset of keyd's SellerSigner). */
export class SeedSellerSigner implements HandshakeSellerSigner {
  readonly #seed: Uint8Array;
  readonly #key: ExternalKeyId;

  constructor(seed: Uint8Array) {
    this.#seed = seed;
    this.#key = ed25519KeyId(ed25519PublicKey(seed));
  }

  async keyId(): Promise<ExternalKeyId> {
    return this.#key;
  }
  async publicKey(): Promise<Uint8Array> {
    return this.#key.publicKey;
  }
  async signAccept(accept: HandshakeAccept): Promise<Uint8Array> {
    return signAccept(accept, this.#seed);
  }
  async signAgreement(agreement: TabAgreementV1): Promise<Uint8Array> {
    return TabAgreementV1Codec.sign(agreement, this.#seed);
  }
}

const ZERO_STANDING: Standing = Object.freeze({ k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 });

/** An in-memory {@link HandshakeChain}. */
export class FakeChain implements HandshakeChain {
  readonly agents = new Map<bigint, AgentView>();
  readonly keys = new Map<string, Registration>();
  readonly lines = new Map<bigint, LineView>();
  readonly sellers = new Map<bigint, SellerView>();
  readonly standings = new Map<string, Standing>();
  modulesOk = true;
  /** Simulated latency per read, in ms (0 = resolve on the next microtask). */
  latencyMs = 0;
  /** Methods that throw, to simulate node failures. */
  readonly failing = new Set<keyof HandshakeChain>();
  readonly calls: string[] = [];

  async #read<T>(method: keyof HandshakeChain, value: () => T): Promise<T> {
    this.calls.push(method);
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
    if (this.failing.has(method)) throw new Error(`fake ${method} failure`);
    return value();
  }

  setKey(registration: Registration): void {
    this.keys.set(toHex(encodeExternalKeyId(registration.externalKey)), registration);
  }
  setStanding(key: StandingKey, standing: Partial<Standing>): void {
    this.standings.set(toHex(encodeStandingOfParams(key)), { ...ZERO_STANDING, ...standing });
  }
  updateLine(patch: Partial<LineView>): void {
    this.lines.set(LINE_ID, { ...this.lines.get(LINE_ID)!, ...patch });
  }
  updateSeller(patch: Partial<SellerView>, token = SELLER_TOKEN): void {
    this.sellers.set(token, { ...this.sellers.get(token)!, ...patch });
  }
  updateAgent(token: bigint, patch: Partial<AgentView>): void {
    this.agents.set(token, { ...this.agents.get(token)!, ...patch });
  }

  agentOf(tokenId: bigint) {
    return this.#read('agentOf', () => this.agents.get(tokenId) ?? null);
  }
  ownerOfKey(key: ExternalKeyId) {
    return this.#read('ownerOfKey', () => this.keys.get(toHex(encodeExternalKeyId(key))) ?? null);
  }
  lineOf(lineId: bigint) {
    return this.#read('lineOf', () => this.lines.get(lineId) ?? null);
  }
  sellerOf(tokenId: bigint) {
    return this.#read('sellerOf', () => this.sellers.get(tokenId) ?? null);
  }
  standingOf(key: StandingKey) {
    return this.#read('standingOf', () => this.standings.get(toHex(encodeStandingOfParams(key))) ?? ZERO_STANDING);
  }
  registryModulesOk() {
    return this.#read('registryModulesOk', () => this.modulesOk);
  }
}

export function agent(tokenId: bigint, owner: Uint8Array, wallet: Uint8Array | null, uri: string | null = null): AgentView {
  return {
    tokenId,
    ownerAccount: owner,
    agentUri: uri,
    metadataHash: uri === null ? null : bytes32(`card ${tokenId}`),
    externalReference: null,
    agentWallet: wallet,
    status: 'Active',
    registeredAt: BigInt(NOW_MS - 30 * DAY),
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  };
}

export function registration(owner: Uint8Array, key: ExternalKeyId, status: Registration['status'] = 'Active'): Registration {
  return { owner, externalKey: key, proofScheme: 'solana-ed25519', metadata: [], status, lastUpdated: BigInt(NOW_MS - DAY) };
}

export function sellerRecord(owner: Uint8Array, wallet: Uint8Array, key: ExternalKeyId): SellerView {
  return {
    owner,
    wallet,
    idp: 0,
    createdAt: BigInt(NOW_MS - 365 * DAY),
    sessionKey: key,
    policy: {
      maxTabLimit: 50n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 7n * BigInt(DAY),
      maxNewTabsPerDay: 100,
      priceScheduleHash: PRICE_SCHEDULE_HASH,
      admitBadgeInvalid: false,
    },
    registeredAt: BigInt(NOW_MS - 10 * DAY),
    day: 0n,
    tabsToday: 0,
  };
}

export function lineRecord(): LineView {
  return {
    buyerToken: BUYER_TOKEN,
    owner: BUYER_OWNER,
    buyerWallet: BUYER_WALLET,
    sessionKey: BUYER_KEY,
    tier: 1,
    standingKey: { kind: 'subject', subjectKey: SUBJECT_KEY },
    lineLimit: 500n * CCD,
    perSellerMax: 100n * CCD,
    maxCycleMs: BigInt(DAY),
    validUntil: BigInt(NOW_MS + 90 * DAY),
    openTotal: 0n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: bytes32('line terms'),
    openedAt: BigInt(NOW_MS - DAY),
  };
}

/** A mutable clock in ms. */
export class Clock {
  ms = NOW_MS;
  readonly now = (): number => this.ms;
}

export interface World {
  readonly chain: FakeChain;
  readonly clock: Clock;
  readonly buyer: SeedBuyerSigner;
  readonly seller: SeedSellerSigner;
}

/** A consistent chain: a T1 buyer line 7 for agent 101, and registered sellers 202 and 303. */
export function makeWorld(): World {
  const chain = new FakeChain();
  chain.agents.set(BUYER_TOKEN, agent(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET));
  chain.agents.set(SELLER_TOKEN, agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, 'https://seller.example/card.json'));
  chain.agents.set(OTHER_SELLER_TOKEN, agent(OTHER_SELLER_TOKEN, OTHER_SELLER_OWNER, OTHER_SELLER_WALLET));
  chain.setKey(registration(BUYER_OWNER, BUYER_KEY));
  chain.setKey(registration(SELLER_OWNER, SELLER_KEY));
  chain.setKey(registration(OTHER_SELLER_OWNER, OTHER_SELLER_KEY));
  chain.lines.set(LINE_ID, lineRecord());
  chain.sellers.set(SELLER_TOKEN, sellerRecord(SELLER_OWNER, SELLER_WALLET, SELLER_KEY));
  chain.sellers.set(OTHER_SELLER_TOKEN, sellerRecord(OTHER_SELLER_OWNER, OTHER_SELLER_WALLET, OTHER_SELLER_KEY));
  return { chain, clock: new Clock(), buyer: new SeedBuyerSigner(BUYER_SEED), seller: new SeedSellerSigner(SELLER_SEED) };
}

export function responderConfig(world: World, overrides: Partial<ResponderConfig> = {}): ResponderConfig {
  return {
    chain: world.chain,
    signer: world.seller,
    genesis: GENESIS,
    bureau: BUREAU,
    sellerToken: SELLER_TOKEN,
    publicUrls: [SELLER_URL],
    termsHash: TERMS_HASH,
    now: world.clock.now,
    ...overrides,
  };
}

export function makeResponder(world: World, overrides: Partial<ResponderConfig> = {}): HandshakeResponder {
  return new HandshakeResponder(responderConfig(world, overrides));
}

export function makeTransport(
  responder: HandshakeResponder,
  options: HandshakeHandlerOptions = {},
): HandshakeTransport & { readonly sent: string[] } {
  const inner = inProcessTransport(createHandshakeHandler(responder, options));
  const sent: string[] = [];
  return {
    sent,
    post(url, body, opts) {
      sent.push(body);
      return inner.post(url, body, opts);
    },
  };
}

export function makeInitiator(world: World, transport: HandshakeTransport, overrides: Partial<InitiatorConfig> = {}): HandshakeInitiator {
  return new HandshakeInitiator({
    chain: world.chain,
    signer: world.buyer,
    genesis: GENESIS,
    bureau: BUREAU,
    buyerToken: BUYER_TOKEN,
    lineId: LINE_ID,
    transport,
    now: world.clock.now,
    ...overrides,
  });
}

/** The default request a buyer makes, with its own price caps. */
export const REQUEST = Object.freeze({
  url: SELLER_URL,
  sellerBadge: SELLER_BADGE,
  limit: 10n * CCD,
  cycleMs: 3_600_000n,
  maxLanes: 4,
  maxPricePerCall: CCD / 100n,
  cycleBudget: 2n * CCD,
});

let nonceCounter = 0;

/** A valid hello for line 7 to seller 202 at the world's current time. */
export function baseHello(world: World, patch: Partial<HandshakeHello> = {}): HandshakeHello {
  const iat = Math.floor(world.clock.ms / 1000);
  nonceCounter += 1;
  return {
    iss: { badge: BUYER_BADGE, lineId: LINE_ID.toString(), sessionKey: toHex(BUYER_PUB) },
    aud: { badge: SELLER_BADGE, url: SELLER_URL },
    terms: { limit: (10n * CCD).toString(), cycleMs: 3_600_000, maxLanes: 4 },
    nonce: `test-nonce-${nonceCounter.toString().padStart(8, '0')}`,
    iat,
    exp: iat + 30,
    ...patch,
  };
}

/** The canonical request body for `hello` signed with `seed`. */
export function helloBody(hello: HandshakeHello, seed: Uint8Array = BUYER_SEED): Uint8Array {
  return utf8(jcsString({ hello, sig: toHex(signHello(hello, seed)) }));
}

export function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** {@link makeWorld} with line 7 pinning the EVM key {@link EVM_KEY}, bound in CIS-8 to the line owner. */
export function makeEvmWorld(): World & { readonly evmBuyer: EvmBuyerSigner } {
  const world = makeWorld();
  world.chain.setKey({ ...registration(BUYER_OWNER, EVM_KEY), proofScheme: 'ethereum-personal-sign' });
  world.chain.updateLine({ sessionKey: EVM_KEY });
  return { ...world, evmBuyer: new EvmBuyerSigner() };
}

/** A valid hello for line 7 naming `key` (default {@link EVM_KEY}) by `iss.sessionKeyId`. */
export function evmHello(world: World, patch: Partial<HandshakeHelloWithKeyId> = {}, key: ExternalKeyId = EVM_KEY): HandshakeHelloWithKeyId {
  const { iss, ...rest } = baseHello(world);
  return { ...rest, iss: { badge: iss.badge, lineId: iss.lineId, sessionKeyId: sessionKeyIdHex(key) }, ...patch };
}

/** The canonical request body for `hello` with an EIP-191 signature by `secret`, or with `sig` as given. */
export function evmHelloBody(hello: HandshakeHello | HandshakeHelloWithKeyId, secret: Uint8Array = EVM_SECRET, sig?: Uint8Array): Uint8Array {
  return utf8(jcsString({ hello, sig: toHex(sig ?? secp256k1SignEip191(helloSigningBytes(hello), secret)) }));
}
