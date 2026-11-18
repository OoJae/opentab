/**
 * TEST-ONLY world for the binding: every key and account derives from a fixed public label, so
 * anyone can recompute it; none is funded anywhere. Never use them for anything real.
 *
 * Following e2e/local's pattern, the chain is a small in-memory stand-in ({@link FakeBureau}: the
 * `tab_bureau` views, `check_spend` in the contract's order, and `settleTab` passing the attached
 * CCD straight to the tab's snapshot seller wallet), keyd runs in-process (`createLocalSigners`),
 * and the seller and buyer are the real @opentab/seller engine and @opentab/client `Tab`, wired
 * through @x402/core's own `x402ResourceServer` (behind `@x402/hono`), `x402Facilitator` and
 * `x402Client` (behind `@x402/fetch`).
 */
import { AccountAddress } from '@concordium/web-sdk';
import { type ClientChain, type FacilitatorPort, type RedeemResult, SponsoredSender, Tab } from '@opentab/client';
import {
  accountAddressToBase58,
  CloseVoucherV1Codec,
  type ContractAddress,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  type LineView,
  noGo,
  sha256,
  type SpendDecision,
  type TabView,
  TESTNET_CAIP2,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import { createLocalSigners, KeyFileAccountSigner, type LocalSigners, parseWalletExport } from '@opentab/keyd';
import {
  type BureauPort,
  SellerEngine,
  sellerConfig,
  SpendGate,
  SqliteSellerStore,
  tabCloseHandler,
  tabStatusHandler,
} from '@opentab/seller';
import { ExactConcordiumScheme as ExactConcordiumServer } from '@x402/concordium/exact/server';
import { x402Client } from '@x402/core/client';
import { x402Facilitator } from '@x402/core/facilitator';
import { type FacilitatorClient, type RoutesConfig, x402ResourceServer } from '@x402/core/server';
import type {
  Network,
  PaymentPayload,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from '@x402/core/types';
import { wrapFetchWithPayment } from '@x402/fetch';
import { paymentMiddleware, setSettlementOverrides } from '@x402/hono';
import { Hono } from 'hono';
import {
  amountDue,
  BatchSettlementConcordiumClientScheme,
  BatchSettlementConcordiumFacilitatorScheme,
  BatchSettlementConcordiumServerScheme,
  type DecodedRedeem,
  decodeRedeemTransaction,
  localFacilitatorClient,
  type RedeemPort,
  x402Redeemer,
} from '../src/index.js';

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab x402 batch-settlement TEST-ONLY seed: ${label}`));
}

export const GENESIS = testnetGenesis();
export const NETWORK = TESTNET_CAIP2 as Network;
export const BUREAU: ContractAddress = contractAddress(4242n, 0n);
export const SELLER_TOKEN = 77n;
export const BUYER_TOKEN = 5n;
export const LINE_ID = 3n;
export const TAB_ID = 9n;
export const ORIGIN = 'https://seller.example';
export const TERMS_URL = `${ORIGIN}/.well-known/ccd-tab/terms`;
/** microCCD per call. */
export const PRICE = 1_000n;
export const EXACT_PRICE = 50_000n;
export const T0 = Date.UTC(2026, 10, 18, 12);
export const CYCLE_MS = 600_000n;
export const BUYER_SEED = testSeed('buyer session key');
export const SELLER_SEED = testSeed('seller session key');
export const BUYER_PUB = ed25519PublicKey(BUYER_SEED);
export const SELLER_PUB = ed25519PublicKey(SELLER_SEED);

export class Clock {
  ms = T0;
  readonly now = (): number => this.ms;
}

export interface TestAccount {
  readonly address: string;
  readonly raw: Uint8Array;
  readonly signer: KeyFileAccountSigner;
}

/** A TEST-ONLY single-key account (keyd's key-file signer over an in-memory wallet export). */
export function testAccount(label: string): TestAccount {
  const seed = testSeed(`account ${label}`);
  const raw = sha256(utf8(`opentab x402 batch-settlement TEST-ONLY address: ${label}`));
  const copy = new Uint8Array(32);
  copy.set(raw);
  const address = AccountAddress.fromBuffer(copy.buffer).address;
  const signer = new KeyFileAccountSigner(
    parseWalletExport({
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment: 'testnet',
      value: {
        accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(seed), verifyKey: toHex(ed25519PublicKey(seed)) } }, threshold: 1 } }, threshold: 1 },
        address,
        credentials: { 0: 'aa' },
      },
    }),
  );
  return { address, raw: Uint8Array.from(copy), signer };
}

export const BUYER_OWNER = testAccount('buyer owner');
export const BUYER_WALLET = testAccount('buyer wallet');
export const SELLER_OWNER = testAccount('seller owner');
export const SELLER_WALLET = testAccount('seller wallet');
export const SPONSOR = testAccount('facilitator sponsor');

export function tabView(over: Partial<TabView> = {}): TabView {
  const maxLanes = over.maxLanes ?? 4;
  return {
    lineId: LINE_ID,
    sellerToken: SELLER_TOKEN,
    sellerOwner: SELLER_OWNER.raw,
    sellerWallet: SELLER_WALLET.raw,
    sellerKey: SELLER_PUB,
    limit: 1_000n * PRICE,
    cycleMs: CYCLE_MS,
    graceMs: 60_000n,
    settleWindowMs: 60_000n,
    maxLanes,
    openedAt: BigInt(T0 - 1_000),
    lanes: Array.from({ length: maxLanes }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: sha256(utf8('TEST-ONLY agreement')),
    ...over,
  };
}

export function lineView(over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: BUYER_TOKEN,
    owner: BUYER_OWNER.raw,
    buyerWallet: BUYER_WALLET.raw,
    sessionKey: ed25519KeyId(BUYER_PUB),
    tier: 0,
    standingKey: { kind: 'account', account: BUYER_OWNER.raw },
    lineLimit: 100_000_000n,
    perSellerMax: 50_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(T0 + 86_400_000),
    openTotal: 10_000_000n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [TAB_ID],
    termsHash: sha256(utf8('TEST-ONLY line terms')),
    openedAt: BigInt(T0 - 3_600_000),
    ...over,
  };
}

/** The subset of `tab_bureau` the binding reads, plus `settleTab` applied from a redemption transaction. */
export class FakeBureau implements BureauPort {
  readonly tabs = new Map<bigint, TabView>();
  readonly lines = new Map<bigint, LineView>();
  /** microCCD each account received from `settleTab`. */
  readonly received = new Map<string, bigint>();
  /** Transactions executed on the "chain" (only settleTab here). */
  readonly transactions: { entrypoint: string; amount: bigint; sender: string }[] = [];
  /** The contract holds nothing between transactions (spec §3.1). */
  balance = 0n;
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
    this.tabs.set(TAB_ID, tabView());
    this.lines.set(LINE_ID, lineView());
  }

  async tabOf(tabId: bigint): Promise<TabView | null> {
    return this.tabs.get(tabId) ?? null;
  }

  async lineOf(lineId: bigint): Promise<LineView | null> {
    return this.lines.get(lineId) ?? null;
  }

  async sellerOf(): Promise<null> {
    return null;
  }

  /** `check_spend`, in the contract's reason order (the registry reads always pass here). */
  async checkSpend(tabId: bigint, amountAfter: bigint): Promise<SpendDecision> {
    const tab = this.tabs.get(tabId);
    if (tab === undefined || tab.status !== 'Active' || tab.closeRequestedAt !== null) return noGo('TabNotActive');
    const line = this.lines.get(tab.lineId);
    if (line === undefined || line.status !== 'Active') return noGo('LineNotActive');
    if (BigInt(this.#now()) >= line.validUntil) return noGo('LineExpired');
    const outstanding = amountAfter > tab.settledTotal ? amountAfter - tab.settledTotal : 0n;
    return outstanding > tab.limit ? noGo('OverLimit') : { go: true };
  }

  /** `settleTab`: the buyer's close, the exact amount due, forwarded to the snapshot seller wallet in the same step. */
  settleTab(tx: DecodedRedeem): void {
    const c = tx.params.close;
    const tab = this.tabs.get(c.tabId);
    const line = tab === undefined ? undefined : this.lines.get(tab.lineId);
    if (tab === undefined || line === undefined) throw new Error('NotFound');
    if (!CloseVoucherV1Codec.verify(c, tx.params.buyerSig, line.sessionKey.publicKey)) throw new Error('BadSignature');
    const due = amountDue(tab, c);
    if (due === null || due <= 0n || due !== tx.amount) throw new Error('AmountMismatch');
    this.balance += tx.amount;
    const lanes = tab.lanes.map((l, i) => {
      const st = c.lanes.find((x) => x.lane === i);
      return st === undefined ? l : { seq: st.seq, chargedCumulative: st.chargedCumulative };
    });
    this.tabs.set(c.tabId, { ...tab, lanes, settledTotal: c.total, lastSettledCycle: c.cycle, lastSettledAt: BigInt(this.#now()), lastAcked: tx.params.ackSig !== null });
    const wallet = accountAddressToBase58(tab.sellerWallet);
    this.balance -= tx.amount;
    this.received.set(wallet, (this.received.get(wallet) ?? 0n) + tx.amount);
    this.transactions.push({ entrypoint: 'settleTab', amount: tx.amount, sender: tx.sender });
  }

  /** The buyer client's chain port. */
  clientChain(): ClientChain {
    return {
      tabOf: (tabId) => this.tabOf(tabId),
      lineOf: (lineId) => this.lineOf(lineId),
      nextNonce: async () => 7n,
      dryRun: async () => 3_000n,
    };
  }
}

/** The facilitator's `/redeem` over the fake chain (it would co-sign as sponsor, submit and wait for finalization). */
export class FakeRedeem implements RedeemPort {
  readonly calls: { tabId: bigint; transaction: string }[] = [];
  readonly #bureau: FakeBureau;
  /** Throw this instead of redeeming (once). */
  failNext: Error | null = null;

  constructor(bureau: FakeBureau) {
    this.#bureau = bureau;
  }

  async redeem(tabId: bigint, transaction: string): Promise<RedeemResult> {
    this.calls.push({ tabId, transaction });
    const failure = this.failNext;
    if (failure !== null) {
      this.failNext = null;
      throw failure;
    }
    const tx = decodeRedeemTransaction(transaction);
    this.#bureau.settleTab(tx);
    const txHash = toHex(sha256(utf8(`TEST-ONLY tx ${transaction}`)));
    return { txHash, blockHash: toHex(sha256(utf8(`TEST-ONLY block ${txHash}`))), amount: tx.amount };
  }
}

/** A stand-in for the x402 `exact` facilitator (POST /verify, /settle of services/facilitator). */
export class FakeExactFacilitator implements FacilitatorClient {
  readonly verified: PaymentPayload[] = [];
  readonly settled: PaymentPayload[] = [];

  async getSupported(): Promise<SupportedResponse> {
    return {
      kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { feePayer: SPONSOR.address, sponsor: SPONSOR.address } }],
      extensions: [],
      signers: { 'ccd:*': [SPONSOR.address] },
    };
  }

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push(payload);
    return requirements.scheme === 'exact' ? { isValid: true, payer: BUYER_WALLET.address } : { isValid: false, invalidReason: 'unsupported_scheme' };
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    this.settled.push(payload);
    return { success: true, transaction: 'e'.repeat(64), network: requirements.network, payer: BUYER_WALLET.address };
  }
}

/** A client for `exact` that signs nothing (the fake exact facilitator accepts any payload). */
export class StubExactClient implements SchemeNetworkClient {
  readonly scheme = 'exact';
  async createPaymentPayload(x402Version: number, requirements: PaymentRequirements): Promise<PaymentPayloadResult> {
    return { x402Version, payload: { signedTransaction: { stub: true, amount: requirements.amount } } };
  }
}

export const BATCH_OPTION = {
  scheme: 'batch-settlement',
  network: NETWORK,
  payTo: SELLER_WALLET.address,
  price: { amount: PRICE.toString(), asset: 'CCD' },
  maxTimeoutSeconds: 60,
} as const;

export const EXACT_OPTION = {
  scheme: 'exact',
  network: NETWORK,
  payTo: SELLER_WALLET.address,
  price: { amount: EXACT_PRICE.toString(), asset: 'CCD' },
  maxTimeoutSeconds: 300,
  extra: { sellerToken: SELLER_TOKEN.toString() },
} as const;

export const ROUTES: RoutesConfig = {
  'GET /v1/quote': { accepts: BATCH_OPTION, description: 'a quote' },
  'POST /v1/echo': { accepts: BATCH_OPTION },
  'GET /v1/dynamic': { accepts: BATCH_OPTION },
  'GET /v1/fail': { accepts: BATCH_OPTION },
  'GET /v1/mixed': { accepts: [EXACT_OPTION, BATCH_OPTION] },
};

export interface World {
  readonly clock: Clock;
  readonly bureau: FakeBureau;
  readonly signers: LocalSigners;
  readonly engine: SellerEngine;
  readonly store: SqliteSellerStore;
  readonly serverScheme: BatchSettlementConcordiumServerScheme;
  readonly facilitator: x402Facilitator;
  readonly facilitatorScheme: BatchSettlementConcordiumFacilitatorScheme;
  readonly redeem: FakeRedeem;
  readonly exact: FakeExactFacilitator;
  /** The seller's app (Hono + @x402/hono over x402ResourceServer) as a fetch. */
  readonly sellerFetch: typeof fetch;
  /** Every request that reached the seller, in order. */
  readonly seen: Request[];
  /** Rewrites the next paid request before it reaches the seller (tamper tests). */
  intercept: ((req: Request) => Request) | null;
  /** Rewrites the seller's answer to the next paid request (tamper tests). */
  interceptResponse: ((res: Response) => Promise<Response>) | null;
  close(): Promise<void>;
}

export async function makeWorld(opts: { tab?: Partial<TabView> } = {}): Promise<World> {
  const clock = new Clock();
  const bureau = new FakeBureau(clock.now);
  if (opts.tab !== undefined) bureau.tabs.set(TAB_ID, tabView(opts.tab));
  const tab = bureau.tabs.get(TAB_ID) as TabView;
  const signers = await createLocalSigners({ bureau: BUREAU, now: clock.now, buyerSeed: BUYER_SEED, sellerSeed: SELLER_SEED });
  signers.tabs.set({ tabId: TAB_ID, maxLanes: tab.maxLanes, openedAt: tab.openedAt, cycleMs: tab.cycleMs, sellerKeys: [SELLER_PUB] });

  // Seller: @opentab/seller's engine behind the x402 resource server scheme.
  const config = sellerConfig({ genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN });
  const store = new SqliteSellerStore(':memory:');
  const engine = new SellerEngine({ config, gate: new SpendGate(bureau, { now: clock.now }), store, signer: signers.seller, clock: () => BigInt(clock.now()) });
  const serverScheme = new BatchSettlementConcordiumServerScheme({ engine, termsUrl: TERMS_URL });

  // Facilitator: the batch-settlement facilitator scheme in @x402/core's x402Facilitator, /redeem faked.
  const redeem = new FakeRedeem(bureau);
  const facilitatorScheme = new BatchSettlementConcordiumFacilitatorScheme({
    genesis: GENESIS,
    bureau: BUREAU,
    views: bureau,
    redeem,
    signers: [SPONSOR.address],
    now: clock.now,
  });
  const facilitator = new x402Facilitator().register(NETWORK, facilitatorScheme);
  const exact = new FakeExactFacilitator();

  const resourceServer = new x402ResourceServer([localFacilitatorClient(facilitator), exact])
    .register(NETWORK, serverScheme)
    .register(NETWORK, new ExactConcordiumServer());
  const app = new Hono();
  app.get('/tab/:id', tabStatusHandler(engine));
  app.post('/tab/:id/close', tabCloseHandler(engine));
  app.use(paymentMiddleware(ROUTES, resourceServer));
  app.get('/v1/quote', (c) => c.json({ quote: 42, i: c.req.query('i') ?? null }));
  app.post('/v1/echo', async (c) => c.json({ echo: await c.req.json() }));
  app.get('/v1/dynamic', (c) => {
    setSettlementOverrides(c, { amount: '400' });
    return c.json({ dynamic: true });
  });
  app.get('/v1/fail', (c) => c.json({ error: 'upstream_down' }, 500));
  app.get('/v1/mixed', (c) => c.json({ mixed: true }));

  const seen: Request[] = [];
  const world: World = {
    clock,
    bureau,
    signers,
    engine,
    store,
    serverScheme,
    facilitator,
    facilitatorScheme,
    redeem,
    exact,
    seen,
    intercept: null,
    interceptResponse: null,
    sellerFetch: async (input, init) => {
      let req = new Request(input, init);
      const paid = req.headers.has('PAYMENT-SIGNATURE');
      if (world.intercept !== null && paid) {
        const rewrite = world.intercept;
        world.intercept = null;
        req = rewrite(req);
      }
      seen.push(req.clone());
      const res = await app.fetch(req);
      if (world.interceptResponse !== null && paid) {
        const rewrite = world.interceptResponse;
        world.interceptResponse = null;
        return rewrite(res);
      }
      return res;
    },
    async close() {
      await signers.keyring.close();
      store.close();
    },
  };
  return world;
}

export interface Buyer {
  readonly tab: Tab;
  readonly scheme: BatchSettlementConcordiumClientScheme;
  readonly client: x402Client;
  /** A fetch that pays through x402 (`@x402/fetch` over x402Client) with the binding's request scope. */
  readonly pay: typeof fetch;
}

/**
 * The buyer: an @opentab/client `Tab` (its redemptions go through the x402 facilitator via
 * {@link x402Redeemer}), the client scheme registered in an `x402Client`, and `@x402/fetch`.
 * `view` overrides what the buyer believes about the tab (a stale limit, for example).
 */
export function makeBuyer(w: World, opts: { view?: Partial<TabView>; schemes?: SchemeNetworkClient[] } = {}): Buyer {
  const chain = w.bureau.clientChain();
  const port: FacilitatorPort = {
    supported: async () => ({ sponsor: SPONSOR.address, relay: SPONSOR.address, bureau: BUREAU, network: NETWORK }),
    submit: async () => {
      throw new Error('not used');
    },
    redeem: x402Redeemer({ facilitator: localFacilitatorClient(w.facilitator), network: NETWORK, bureau: BUREAU, chain }).redeem,
  };
  const view = { ...(w.bureau.tabs.get(TAB_ID) as TabView), ...opts.view };
  const tab = new Tab({
    tabId: TAB_ID,
    view,
    genesis: GENESIS,
    bureau: BUREAU,
    network: NETWORK,
    origin: ORIGIN,
    signer: w.signers.buyer,
    wallet: BUYER_WALLET.signer,
    chain,
    sender: new SponsoredSender({ chain, facilitator: port, bureau: BUREAU, now: w.clock.now }),
    fetch: w.sellerFetch,
    now: w.clock.now,
    maxPricePerCall: PRICE,
  });
  const scheme = new BatchSettlementConcordiumClientScheme({ genesis: GENESIS, bureau: BUREAU, signer: w.signers.buyer, now: w.clock.now });
  scheme.addTab(tab, { origin: ORIGIN, maxPricePerCall: 10n * PRICE });
  const client = new x402Client().register(NETWORK, scheme).setSpendControls({
    allowedAssets: [{ network: NETWORK, asset: 'CCD', maxAmountPerPayment: '100000' }],
  });
  for (const s of opts.schemes ?? []) client.register(NETWORK, s);
  return { tab, scheme, client, pay: scheme.bindFetch(wrapFetchWithPayment(w.sellerFetch, client)) };
}

/** Decodes a base64 JSON header. */
export function decodeHeader(value: string | null): Record<string, unknown> {
  if (value === null) throw new Error('missing header');
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, unknown>;
}
