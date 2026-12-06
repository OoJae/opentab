/**
 * Fakes for every port: a scripted wallet, an in-memory indexer, a verifier whose attestor really
 * signs ConsentAttestationV1 with a test key, a facilitator that builds the sponsored transaction
 * JSON the way the real one does (web-sdk Transaction.toJSON, bigints as numbers), and a node that
 * answers the verify kit's chain port from in-memory transactions and views.
 */
import {
  accountAddressToBase58,
  type AgentView,
  type ContractAddress,
  type ConsentAttestationV1,
  decodeLineTermsV1,
  decodeOpenLineParams,
  ed25519PublicKey,
  ed25519Sign,
  encodeConsentAttestationV1,
  fromHex,
  KEY_TYPE_SECP256K1_COMPRESSED,
  secp256k1PublicKey,
  SESSION_KEY_NAMESPACE,
  termsHash,
  toHex,
} from '@opentab/codec';
import type { TxLookup, TxRecord, VerifyChain } from '@useopentab/cli/browser';
import { CIS8, CIS8004 } from '@opentab/registry/browser';
import type { RegistryNode } from '../src/api/node.js';
import type { InstanceModule } from '../src/lib/moduleRefs.js';
import { VERIFIABLE_BUILD } from '../src/lib/verifiableBuild.js';
import type { AgentReads } from '../src/lib/agentReads.js';
import type { SellerCatalogs } from '../src/lib/sellerCatalogs.js';
import type { FacilitatorClient, SponsorBuildRequest, SponsorBuildResult } from '../src/api/facilitator.js';
import type {
  AgentDetail,
  BureauEvent,
  BureauEventQuery,
  BureauModule,
  IndexerClient,
  LineRecord,
  MetricsLedger,
  MetricsSummary,
  Page,
  ReviewRequest,
  SellerRecord,
  Standing,
  Explanation,
  TabRecord,
  TxDetail,
} from '../src/api/indexer.js';
import type { AttestBody, AttestResult, CreateRequestBody, CreateRequestResult, VerifierClient, VerifierConfig, VerifyResult } from '../src/api/verifier.js';
import { ApiError } from '../src/lib/http.js';
import { buyerResourceId } from '../src/lib/terms.js';
import type { RuntimeConfig } from '../src/runtimeConfig.js';
import type { Services } from '../src/services.js';
import { WalletError, type WalletPort, type WalletUpdate } from '../src/wallet/port.js';

export const NOW = Date.parse('2026-11-19T12:00:00Z');
export const BUREAU_INDEX = 13064n;

export const runtimeConfig: RuntimeConfig = {
  network: 'testnet',
  indexerUrl: 'https://indexer.opentab.example',
  facilitatorUrl: 'https://facilitator.opentab.example',
  verifierUrl: 'https://verifier.opentab.example',
  bureauIndex: BUREAU_INDEX.toString(),
  evidenceUrl: '/evidence/demo.json',
  nodeUrl: 'https://node.opentab.example:20000',
  scoutUrl: null,
};

const bytes = (fill: number, length = 32): Uint8Array => new Uint8Array(length).fill(fill);
export const addressFrom = (fill: number): string => accountAddressToBase58(bytes(fill));

export const OWNER = addressFrom(1);
export const OTHER = addressFrom(2);
export const SPONSOR = addressFrom(3);
export const AGENT_WALLET = addressFrom(4);
export const ANCHOR = addressFrom(5);

export const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

export const SESSION_SEED = bytes(0x11);
export const SESSION_PUB = ed25519PublicKey(SESSION_SEED);
export const ATTESTOR_SEED = bytes(0x22);
export const ATTESTOR_PUB = ed25519PublicKey(ATTESTOR_SEED);
export const CI_ATTESTOR_SEED = bytes(0x33);
export const CI_ATTESTOR_PUB = ed25519PublicKey(CI_ATTESTOR_SEED);
/** TEST ONLY: an EVM buyer session key (spec §1.2), bound under {@link EVM_NAMESPACE}. */
export const EVM_SESSION_SECRET = bytes(0x46);
export const EVM_SESSION_PUB = secp256k1PublicKey(EVM_SESSION_SECRET);
export const EVM_NAMESPACE = 'eip155:84532';

export const VRA_TX = 'a1'.repeat(32);
export const VAA_TX = 'b2'.repeat(32);
export const OPEN_TX = 'c3'.repeat(32);

export function agentDetail(overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    token: '7',
    owner: OWNER,
    agentWallet: AGENT_WALLET,
    uri: 'https://opentab.example/cards/scout.json',
    status: 'Active',
    registeredAt: '2026-11-18T10:00:00Z',
    updatedAt: '2026-11-18T10:00:00Z',
    badge: { valid: true, source: 'local', checkedAt: '2026-11-19T11:00:00Z', reasons: [] },
    ours: false,
    history: [],
    keys: [
      {
        namespace: SESSION_KEY_NAMESPACE,
        keyType: 'ed25519',
        keyId: toHex(SESSION_PUB),
        owner: OWNER,
        status: 'Active',
        registeredAt: '2026-11-18T10:05:00Z',
        txHash: 'd4'.repeat(32),
        revokedAt: null,
      },
    ],
    ...overrides,
  };
}

/** The indexer's listing of {@link EVM_SESSION_PUB}, bound Active to the owner under {@link EVM_NAMESPACE}. */
export function evmKeyListing(overrides: Partial<AgentDetail['keys'][number]> = {}): AgentDetail['keys'][number] {
  return {
    namespace: EVM_NAMESPACE,
    keyType: KEY_TYPE_SECP256K1_COMPRESSED,
    keyId: toHex(EVM_SESSION_PUB),
    owner: OWNER,
    status: 'Active',
    registeredAt: '2026-11-18T10:06:00Z',
    txHash: 'e5'.repeat(32),
    revokedAt: null,
    ...overrides,
  };
}

export const verifierConfig: VerifierConfig = {
  network: 'testnet',
  bureau: { index: BUREAU_INDEX.toString(), subindex: '0' },
  anchorAccount: ANCHOR,
  attestorKey: toHex(ATTESTOR_PUB),
  ciAttestorKey: toHex(CI_ATTESTOR_PUB),
  tiers: { individual: [0, 1], company: [0, 2] },
};

/** Records every wallet call; each method can be scripted to fail. */
export class FakeWallet implements WalletPort {
  accounts: string[] = [OWNER];
  chain: string | null = TESTNET_GENESIS;
  calls: string[] = [];
  presentationRequests: unknown[] = [];
  sponsored: { sender: string; tx: unknown }[] = [];
  updates: { sender: string; update: WalletUpdate }[] = [];
  failConnect: WalletError | null = null;
  failPresentation: WalletError | null = null;
  failSponsored: WalletError | null = null;
  failUpdate: WalletError | null = null;
  txHash = OPEN_TX;

  async connect(): Promise<string[]> {
    this.calls.push('connect');
    if (this.failConnect !== null) throw this.failConnect;
    return this.accounts;
  }

  async selectedChain(): Promise<string | null> {
    this.calls.push('selectedChain');
    return this.chain;
  }

  async requestPresentation(request: unknown): Promise<unknown> {
    this.calls.push('requestPresentation');
    this.presentationRequests.push(request);
    if (this.failPresentation !== null) throw this.failPresentation;
    return { type: ['VerifiablePresentation', 'ConcordiumVerifiablePresentationV1'], fake: true };
  }

  async sendSponsored(sender: string, tx: unknown): Promise<string> {
    this.calls.push('sendSponsored');
    this.sponsored.push({ sender, tx });
    if (this.failSponsored !== null) throw this.failSponsored;
    return this.txHash;
  }

  async sendUpdate(sender: string, update: WalletUpdate): Promise<string> {
    this.calls.push('sendUpdate');
    this.updates.push({ sender, update });
    if (this.failUpdate !== null) throw this.failUpdate;
    return this.txHash;
  }
}

/** A verifier whose attestor signs real attestations; `tamper*` hooks corrupt answers. */
export class FakeVerifier implements VerifierClient {
  calls: string[] = [];
  created: CreateRequestBody[] = [];
  attested: AttestBody[] = [];
  now: () => number = () => NOW;
  ci = false;
  tamperRequest: ((r: CreateRequestResult) => CreateRequestResult) | null = null;
  tamperAttestation: ((a: ConsentAttestationV1) => ConsentAttestationV1) | null = null;
  tamperResult: ((r: AttestResult) => AttestResult) | null = null;
  failVerify: ApiError | null = null;
  failAttest: ApiError | null = null;

  async config(): Promise<VerifierConfig> {
    this.calls.push('config');
    return verifierConfig;
  }

  async createRequest(body: CreateRequestBody): Promise<CreateRequestResult> {
    this.calls.push('createRequest');
    this.created.push(body);
    const terms = decodeLineTermsV1(fromHex(body.terms));
    const hash = toHex(termsHash(terms));
    const resourceId = buyerResourceId(terms.buyerToken);
    const result: CreateRequestResult = {
      verificationRequest: {
        type: 'ConcordiumVerificationRequestV1',
        context: {
          type: 'ConcordiumUnfilledContextInformationV1',
          given: [
            { label: 'Nonce', context: 'ab'.repeat(32) },
            { label: 'ConnectionID', context: body.connectionId },
            { label: 'ResourceID', context: resourceId },
            { label: 'ContextString', context: hash },
          ],
          requested: ['BlockHash'],
        },
        subjectClaims: [{ type: 'identity', source: ['accountCredential'], statements: [], issuers: ['did:ccd:testnet:idp:0'] }],
        transactionRef: VRA_TX,
      },
      termsHash: hash,
      resourceId,
      statementsHash: 'e5'.repeat(32),
      credentialType: body.credentialType,
      tier: body.tier,
      expiresAt: this.now() + 30 * 60_000,
    };
    return this.tamperRequest === null ? result : this.tamperRequest(result);
  }

  async verify(): Promise<VerifyResult> {
    this.calls.push('verify');
    if (this.failVerify !== null) throw this.failVerify;
    return { result: 'verified', auditRecordId: 'opentab-00000000-0000-4000-8000-000000000000', anchorTransactionHash: VAA_TX };
  }

  async attest(body: AttestBody): Promise<AttestResult> {
    this.calls.push('attest');
    if (this.failAttest !== null) throw this.failAttest;
    this.attested.push(body);
    const terms = decodeLineTermsV1(fromHex(body.terms));
    const tier = this.created.at(-1)?.tier ?? 0;
    let attestation: ConsentAttestationV1 = {
      genesis: terms.genesis,
      bureau: terms.bureau,
      owner: terms.owner,
      termsHash: termsHash(terms),
      vraTx: fromHex(body.vraTx),
      vaaTx: fromHex(body.vaaTx),
      statementsHash: fromHex('e5'.repeat(32)),
      tier,
      subjectKey: tier === 0 ? new Uint8Array(32) : bytes(0x44),
      validUntil: BigInt(this.now() + 60 * 60_000),
    };
    if (this.tamperAttestation !== null) attestation = this.tamperAttestation(attestation);
    const signed = encodeConsentAttestationV1(attestation);
    const seed = this.ci ? CI_ATTESTOR_SEED : ATTESTOR_SEED;
    const result: AttestResult = {
      attestation: toHex(signed),
      attestationBody: toHex(signed.subarray(18)),
      signature: toHex(ed25519Sign(signed, seed)),
      attestorKey: toHex(ed25519PublicKey(seed)),
      ci: this.ci,
      tier,
      validUntil: attestation.validUntil.toString(),
      termsHash: toHex(termsHash(terms)),
      statementsHash: 'e5'.repeat(32),
      vraTx: body.vraTx,
      vaaTx: body.vaaTx,
    };
    return this.tamperResult === null ? result : this.tamperResult(result);
  }
}

/** The JSON the facilitator returns for a build, as web-sdk Transaction.toJSON with bigints as numbers. */
export function sponsoredJson(request: SponsorBuildRequest, nowSeconds: number, sponsor = SPONSOR): Record<string, unknown> {
  return {
    version: 1,
    signatures: { sender: {}, sponsor: { '0': { '0': 'aa'.repeat(64) } } },
    header: {
      sender: request.sender,
      nonce: 7,
      expiry: nowSeconds + 300,
      executionEnergyAmount: 3000,
      numSignatures: 1,
      sponsor: { account: sponsor, numSignatures: 1 },
    },
    payload: {
      type: 'update',
      amount: '0',
      address: { index: Number(request.contract.index), subindex: Number(request.contract.subindex) },
      receiveName: `tab_bureau.${request.entrypoint}`,
      message: request.parameter,
    },
  };
}

export class FakeFacilitator implements FacilitatorClient {
  requests: SponsorBuildRequest[] = [];
  now: () => number = () => NOW;
  tamper: ((json: Record<string, unknown>) => Record<string, unknown>) | null = null;
  fail: ApiError | null = null;

  async sponsorBuild(request: SponsorBuildRequest): Promise<SponsorBuildResult> {
    this.requests.push(request);
    if (this.fail !== null) throw this.fail;
    if (request.entrypoint === 'openLine') decodeOpenLineParams(fromHex(request.parameter));
    const nowSeconds = Math.floor(this.now() / 1000);
    const json = sponsoredJson(request, nowSeconds);
    return {
      sponsoredTransaction: this.tamper === null ? json : this.tamper(json),
      transaction: 'ab',
      expiry: nowSeconds + 300,
      nonce: '7',
      energy: '3790',
      sponsor: SPONSOR,
    };
  }
}

const notFound = (): ApiError => new ApiError(404, 'not_found', 'not found');

/** An in-memory indexer. Unset data answers 404. */
export class FakeIndexer implements IndexerClient {
  agents = new Map<string, AgentDetail>();
  txs = new Map<string, TxDetail>();
  tabs = new Map<string, TabRecord>();
  lines = new Map<string, LineRecord>();
  sellers = new Map<string, SellerRecord>();
  /** Every tab_bureau event, in chain order, for `bureauEvents`. */
  events: BureauEvent[] = [];
  /** The queries `bureauEvents` was asked. */
  eventQueries: BureauEventQuery[] = [];
  standings = new Map<string, Standing>();
  explanations = new Map<string, Explanation>();
  summary: MetricsSummary | null = null;
  ledger: MetricsLedger | null = null;
  reviews: ReviewRequest[] = [];
  /** `GET /v1/bureau/module`; null answers 404 (an indexer without the route). */
  module: BureauModule | null = null;
  failAll: ApiError | null = null;

  private guard(): void {
    if (this.failAll !== null) throw this.failAll;
  }

  async agent(token: string): Promise<AgentDetail> {
    this.guard();
    const a = this.agents.get(token);
    if (a === undefined) throw notFound();
    return a;
  }

  async tx(hash: string): Promise<TxDetail> {
    this.guard();
    const t = this.txs.get(hash);
    if (t === undefined) throw notFound();
    return t;
  }

  async tab(tabId: string): Promise<TabRecord> {
    this.guard();
    const t = this.tabs.get(tabId);
    if (t === undefined) throw notFound();
    return t;
  }

  async line(lineId: string): Promise<LineRecord> {
    this.guard();
    const l = this.lines.get(lineId);
    if (l === undefined) throw notFound();
    return l;
  }

  async seller(token: string): Promise<SellerRecord> {
    this.guard();
    const r = this.sellers.get(token);
    if (r === undefined) throw notFound();
    return r;
  }

  /** Pages as the indexer does, with `next` the position after the page (the indexer's cursor is opaque). */
  async bureauEvents(query: BureauEventQuery): Promise<Page<BureauEvent>> {
    this.guard();
    this.eventQueries.push(query);
    const matching = this.events.filter((e) => query.kind === undefined || e.kind === query.kind);
    const start = query.since === undefined ? 0 : Number(query.since.replace(/^at/, ''));
    const items = matching.slice(start, start + (query.limit ?? 100));
    return { items, next: items.length === 0 ? null : `at${start + items.length}` };
  }

  async metricsSummary(): Promise<MetricsSummary> {
    this.guard();
    if (this.summary === null) throw notFound();
    return this.summary;
  }

  async metricsLedger(): Promise<MetricsLedger> {
    this.guard();
    if (this.ledger === null) throw notFound();
    return this.ledger;
  }

  async standing(key: string): Promise<Standing> {
    this.guard();
    const s = this.standings.get(key);
    if (s === undefined) throw notFound();
    return s;
  }

  async explain(key: string): Promise<Explanation> {
    this.guard();
    const e = this.explanations.get(key);
    if (e === undefined) throw notFound();
    return e;
  }

  async bureauModule(): Promise<BureauModule> {
    this.guard();
    if (this.module === null) throw notFound();
    return this.module;
  }

  /** The next request finds an open one for its key (the indexer answers 200 `{ reviewId, existing: true }`). */
  openReview: string | null = null;

  async requestReview(request: ReviewRequest): Promise<{ reviewId: string; existing?: true }> {
    this.guard();
    if (this.openReview !== null) return { reviewId: this.openReview, existing: true };
    this.reviews.push(request);
    return { reviewId: `rev-${this.reviews.length}` };
  }
}

/**
 * A node behind the verify kit's chain port (opentab/browser `VerifyChain`). Views are keyed by
 * entrypoint, parameter and block; an unset view or `fail` throws, as an unreachable node would.
 */
export class FakeNode implements VerifyChain {
  readonly txs = new Map<string, TxLookup>();
  readonly views = new Map<string, Uint8Array>();
  /** CIS-8004 agents by `token@block`. */
  readonly agents = new Map<string, AgentView | null>();
  /** The module an instance ran in a block: unset (the bureau's module is then not checked) unless a test sets it. */
  instanceModule?: NonNullable<VerifyChain['instanceModule']>;
  genesisHex = TESTNET_GENESIS;
  fail: Error | null = null;
  reads: string[] = [];

  private guard(read: string): void {
    this.reads.push(read);
    if (this.fail !== null) throw this.fail;
  }

  setTx(tx: TxRecord): void {
    this.txs.set(tx.hash, { status: 'finalized', tx });
  }

  setView(entrypoint: string, parameter: Uint8Array, result: Uint8Array, block: string): void {
    this.views.set(`${entrypoint}:${toHex(parameter)}@${block}`, result);
  }

  async genesis(): Promise<string> {
    this.guard('genesis');
    return this.genesisHex;
  }

  async transaction(hash: string): Promise<TxLookup> {
    this.guard(`tx ${hash}`);
    return this.txs.get(hash) ?? { status: 'absent' };
  }

  async instanceBalance(): Promise<bigint> {
    this.guard('balance');
    return 0n;
  }

  async bureauView(entrypoint: string, parameter: Uint8Array, block?: string): Promise<Uint8Array> {
    const key = `${entrypoint}:${toHex(parameter)}@${block ?? 'last'}`;
    this.guard(`view ${key}`);
    const v = this.views.get(key);
    if (v === undefined) throw new Error(`tab_bureau.${entrypoint} view failed`);
    return v;
  }

  async registryAgent(tokenId: bigint, block: string): Promise<AgentView | null> {
    const key = `${tokenId}@${block}`;
    this.guard(`agentOf ${key}`);
    const v = this.agents.get(key);
    if (v === undefined) throw new Error('CIS-8004.agentOf view failed');
    return v;
  }
}

/**
 * The node as the agents pages read it (`RegistryNode`): CIS-8004 agents by token at `block`. An
 * unset agent or `fail` throws, as an unreachable node would. Unreachable unless a test sets it up
 * (test/agentWorld.ts), so pages that show the agents read nothing else from it.
 */
export class FakeRegistryNode implements RegistryNode {
  readonly agents = new Map<bigint, AgentView | null>();
  genesisHex = TESTNET_GENESIS;
  block = 'f0'.repeat(32);
  fail: Error | null = new Error('no registry node in this test');
  reads: string[] = [];

  private guard(read: string): void {
    this.reads.push(read);
    if (this.fail !== null) throw this.fail;
  }

  async genesis(): Promise<string> {
    this.guard('genesis');
    return this.genesisHex;
  }

  async lastFinalizedBlock(): Promise<string> {
    this.guard('lastFinalizedBlock');
    return this.block;
  }

  async registryAgent(tokenId: bigint, block: string): Promise<AgentView | null> {
    this.guard(`agentOf ${tokenId}@${block}`);
    if (block !== this.block) throw new Error(`read at block ${block}, not the last finalized one`);
    const v = this.agents.get(tokenId);
    if (v === undefined) throw new Error('CIS-8004.agentOf view failed');
    return v;
  }

  /** Next nonces by account, in the order reads return them (the last one repeats); unset: the read fails. */
  readonly nonces = new Map<string, bigint[]>();

  async nextAccountNonce(address: string): Promise<bigint> {
    this.reads.push(`nextAccountNonce ${address}`);
    const queue = this.nonces.get(address);
    if (queue === undefined || queue.length === 0) throw new Error('getNextAccountNonce failed');
    return (queue.length > 1 ? queue.shift() : queue[0]) as bigint;
  }

  /** Instance modules by `index,subindex`: the pinned registries and the bureau's verifiable build unless a test changes them. */
  readonly modules = new Map<string, InstanceModule>([
    ['12802,0', { moduleRef: CIS8004.moduleRef, name: 'init_CIS-8004' }],
    ['12801,0', { moduleRef: CIS8.moduleRef, name: 'init_CIS-8' }],
    [`${BUREAU_INDEX},0`, { moduleRef: VERIFIABLE_BUILD.moduleRef, name: 'init_tab_bureau' }],
  ]);

  async instanceModule(contract: ContractAddress, block?: string): Promise<InstanceModule> {
    const key = `${contract.index},${contract.subindex}`;
    this.guard(`instanceModule ${key}@${block ?? 'last'}`);
    const m = this.modules.get(key);
    if (m === undefined) throw new Error(`no instance ${key}`);
    return m;
  }
}

export interface FakeServices extends Services {
  readonly wallet: FakeWallet;
  readonly indexer: FakeIndexer;
  readonly verifier: FakeVerifier;
  readonly facilitator: FakeFacilitator;
  readonly node: FakeNode;
  readonly registry: FakeRegistryNode;
  evidence: Map<string, string>;
}

/** Services wired to fakes; time is fixed at NOW unless `now` is replaced. */
export function fakeServices(overrides: Partial<Services> = {}): FakeServices {
  const evidence = new Map<string, string>();
  const base = {
    config: runtimeConfig,
    indexer: new FakeIndexer(),
    verifier: new FakeVerifier(),
    facilitator: new FakeFacilitator(),
    wallet: new FakeWallet(),
    node: new FakeNode(),
    registry: new FakeRegistryNode(),
    // No Scout live runs unless a test sets them (test/watchLive.test.tsx).
    liveRun: null,
    // No server behind the agents pages unless a test sets one (test/agentWorld.ts).
    agentReads: async (): Promise<AgentReads> => {
      throw new ApiError(404, 'http_404', 'not found');
    },
    // No server behind /sellers' catalogs unless a test sets one (test/sellersPage.test.tsx).
    sellerCatalogs: async (): Promise<SellerCatalogs> => {
      throw new ApiError(404, 'http_404', 'not found');
    },
    evidence,
    fetchEvidence: async (url: string) => {
      const text = evidence.get(url);
      if (text === undefined) throw new ApiError(404, 'http_404', 'not found');
      return text;
    },
    now: () => NOW,
    randomBytes: (length: number) => new Uint8Array(length).fill(7),
    sleep: async () => undefined,
  };
  return { ...base, ...overrides } as FakeServices;
}

export { WalletError };
