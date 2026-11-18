/**
 * The world of the x402 `exact` tests: the real services/tab-gate (full mode, with an exact offer)
 * in front of a fake upstream, the real services/facilitator over a PGlite ledger and an in-memory
 * chain port, and the buyer's OpenTabClient. Every key is TEST-ONLY (derived from a public label).
 *
 * {@link ExactChain} is the facilitator's chain port: it verifies the sender and sponsor
 * signatures and the nonce of every submitted transaction and moves the CCD of a transfer.
 */
import {
  AccountAddress,
  type AccountInfo,
  AccountTransactionType,
  AccountTransactionV1,
  CcdAmount,
  SequenceNumber,
  type Transaction,
} from '@concordium/web-sdk';
import { PGlite } from '@electric-sql/pglite';
import {
  contractAddress,
  type ContractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  type LineView,
  sha256,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import {
  type AccountTokenState,
  type ChainPort,
  type ChainRates,
  createFacilitator,
  defaultPolicy,
  type DryRunResult,
  type Facilitator,
  Ledger,
  migrate,
  silentLogger,
  type SqlClient,
  type TokenState,
  transactionHash,
  type TxOutcome,
} from '@opentab/facilitator';
import type { HandshakeChain } from '@opentab/handshake';
import { createLocalSigners, KeyFileAccountSigner, type LocalSigners, parseWalletExport } from '@opentab/keyd';
import { type BureauPort, type RelayPort, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices, type TabGate } from '@opentab/tab-gate';
import { type ClientChain, HttpFacilitator, OpenTabClient, type OpenTabClientOptions } from '../src/index.js';

export const BUREAU: ContractAddress = contractAddress(8800n, 0n);
export const GENESIS = testnetGenesis();
export const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const ORIGIN = 'https://api.seller.example';
export const FACILITATOR_URL = 'https://facilitator.example';
export const SELLER_TOKEN = 77n;
export const TAB_ID = 4n;
export const LINE_ID = 2n;
/** Tab price of one call, microCCD. */
export const PRICE = 1_000n;
/** The gate's exact price per call, microCCD (2 CCD). */
export const EXACT_PRICE = 2_000_000n;

export interface TestAccount {
  readonly label: string;
  readonly address: string;
  readonly raw: Uint8Array;
  readonly publicKeyHex: string;
  readonly signer: KeyFileAccountSigner;
}

/** A deterministic TEST-ONLY single-key account. */
export function testAccount(label: string): TestAccount {
  const seed = sha256(utf8(`opentab client exact TEST-ONLY seed: ${label}`));
  const raw = sha256(utf8(`opentab client exact TEST-ONLY address: ${label}`));
  const copy = new Uint8Array(32);
  copy.set(raw);
  const address = AccountAddress.fromBuffer(copy.buffer).address;
  const publicKeyHex = toHex(ed25519PublicKey(seed));
  const signer = new KeyFileAccountSigner(
    parseWalletExport({
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment: 'testnet',
      value: {
        accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(seed), verifyKey: publicKeyHex } }, threshold: 1 } }, threshold: 1 },
        address,
        credentials: { 0: 'aa' },
      },
    }),
  );
  return { label, address, raw, publicKeyHex, signer };
}

function accountInfo(account: TestAccount, nonce: bigint, balance: bigint): AccountInfo {
  return {
    accountAddress: AccountAddress.fromBase58(account.address),
    accountNonce: SequenceNumber.create(nonce),
    accountAmount: CcdAmount.fromMicroCcd(balance),
    accountAvailableBalance: CcdAmount.fromMicroCcd(balance),
    accountThreshold: 1,
    accountCredentials: {
      0: {
        v: 0,
        value: {
          type: 'normal',
          contents: { credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: account.publicKeyHex } }, threshold: 1 } },
        },
      },
    },
    accountTokens: [],
  } as unknown as AccountInfo;
}

const RATES: ChainRates = {
  euroPerEnergy: { numerator: 1n, denominator: 1_000_000n },
  microCcdPerEuro: { numerator: 50_000_000n, denominator: 1n },
};

/** A transfer the chain finalized. */
export interface SentTransfer {
  readonly hash: string;
  readonly sender: string;
  readonly sponsor: string | null;
  readonly to: string;
  readonly amount: bigint;
}

/** The facilitator's chain port, in memory. */
export class ExactChain implements ChainPort {
  readonly #accounts = new Map<string, { account: TestAccount; nonce: bigint; balance: bigint }>();
  readonly #outcomes = new Map<string, TxOutcome>();
  readonly agentWallets = new Map<bigint, string>();
  readonly sent: SentTransfer[] = [];
  /** How often a client read a nonce through {@link ExactChain.nonceOf}. */
  nonceReads = 0;

  addAccount(account: TestAccount, balance: bigint): void {
    this.#accounts.set(account.address, { account, nonce: 1n, balance });
  }

  #state(address: string) {
    const s = this.#accounts.get(address);
    if (s === undefined) throw new Error(`account ${address} does not exist`);
    return s;
  }

  nonceOf(address: string): bigint {
    this.nonceReads++;
    return this.#state(address).nonce;
  }

  balanceOf(address: string): bigint {
    return this.#state(address).balance;
  }

  async sendTransaction(tx: Transaction.Finalized): Promise<string> {
    if (tx.version !== 1) throw new Error('only sponsored version 1 transactions are expected here');
    const sender = this.#state(tx.header.sender.address);
    const unsigned = { version: 1 as const, header: tx.header, payload: tx.payload };
    if (!(await AccountTransactionV1.verifySignature(unsigned, tx.signatures.sender, accountInfo(sender.account, sender.nonce, sender.balance)))) {
      throw new Error('invalid sender signature');
    }
    const sponsorAddress = tx.header.sponsor?.address ?? null;
    if (sponsorAddress !== null) {
      const sponsor = this.#state(sponsorAddress);
      if (
        tx.signatures.sponsor === undefined ||
        !(await AccountTransactionV1.verifySignature(unsigned, tx.signatures.sponsor, accountInfo(sponsor.account, sponsor.nonce, sponsor.balance)))
      ) {
        throw new Error('invalid sponsor signature');
      }
    }
    if (tx.header.nonce.value !== sender.nonce) throw new Error(`nonce ${tx.header.nonce.value}, expected ${sender.nonce}`);
    sender.nonce += 1n;
    const payload = tx.payload;
    if (payload.type !== AccountTransactionType.Transfer) throw new Error(`unexpected transaction type ${payload.type}`);
    const amount = payload.amount.microCcdAmount;
    const to = this.#state(payload.toAddress.address);
    sender.balance -= amount;
    to.balance += amount;
    const hash = transactionHash(tx);
    this.sent.push({ hash, sender: sender.account.address, sponsor: sponsorAddress, to: to.account.address, amount });
    this.#outcomes.set(hash, {
      txHash: hash,
      blockHash: 'b'.repeat(64),
      ok: true,
      sender: sender.account.address,
      sponsor: sponsorAddress,
      feeMicroCcd: 150_000n,
      energyUsed: 3_000n,
      rejectCode: null,
      rejectReason: null,
      transfer: { to: to.account.address, amount, asset: 'CCD' },
    });
    return hash;
  }

  async dryRun(): Promise<DryRunResult> {
    return { ok: true, usedEnergy: 3_000n };
  }

  async waitForFinalization(txHash: string): Promise<TxOutcome> {
    const outcome = this.#outcomes.get(txHash);
    if (outcome === undefined) throw new Error(`unknown transaction ${txHash}`);
    return outcome;
  }

  async getAccountInfo(address: string): Promise<AccountInfo> {
    const s = this.#state(address);
    return accountInfo(s.account, s.nonce, s.balance);
  }

  async getNextAccountNonce(address: string): Promise<bigint> {
    return this.#state(address).nonce;
  }

  async getBlockChainParameters(): Promise<ChainRates> {
    return RATES;
  }

  async getAgentWallet(tokenId: bigint): Promise<string | null> {
    return this.agentWallets.get(tokenId) ?? null;
  }

  async tabOf(): Promise<TabView | null> {
    return null;
  }

  async lineOf(): Promise<LineView | null> {
    return null;
  }

  async getTokenState(): Promise<TokenState | null> {
    return null;
  }

  async getAccountTokenState(): Promise<AccountTokenState | null> {
    return null;
  }
}

async function ledger(): Promise<Ledger> {
  const pg = new PGlite();
  const sql: SqlClient = {
    async query<R>(text: string, params: readonly unknown[] = []) {
      return { rows: (await pg.query<R>(text, [...params])).rows };
    },
    async exec(text: string) {
      await pg.exec(text);
    },
  };
  await migrate(sql);
  return new Ledger(sql, () => new Date());
}

/** One request a client sent, as the seller saw it. */
export interface Sent {
  readonly method: string;
  readonly url: string;
  readonly paymentSignature: string | null;
  readonly status: number;
  readonly paymentResponse: string | null;
}

export interface ExactWorld {
  readonly chain: ExactChain;
  readonly facilitator: Facilitator;
  readonly gate: TabGate;
  readonly signers: LocalSigners;
  readonly buyer: TestAccount;
  readonly seller: TestAccount;
  readonly sponsor: TestAccount;
  /** Requests the client sent to the seller origin. */
  readonly sent: Sent[];
  /** Calls that reached the upstream API. */
  readonly upstream: string[];
  /** The client's fetch: the seller origin goes to the gate, `rewrite` may change its answers. */
  readonly fetch: typeof fetch;
  /** Rewrites a gate answer before the client sees it (default: unchanged). */
  rewrite: (res: Response) => Response | Promise<Response>;
  client(over?: Partial<OpenTabClientOptions>): OpenTabClient;
  close(): Promise<void>;
}

export interface WorldOptions {
  /** Offer x402 exact at the gate. Default true. */
  readonly exact?: boolean;
}

/** The tab the gate and the client chain know about (it belongs to the buyer's line). */
export function tabView(openedAt: bigint, sellerKey: Uint8Array): TabView {
  return {
    lineId: LINE_ID,
    sellerToken: SELLER_TOKEN,
    sellerOwner: new Uint8Array(32).fill(1),
    sellerWallet: new Uint8Array(32).fill(2),
    sellerKey,
    limit: 10_000_000n,
    cycleMs: 3_600_000n,
    graceMs: 360_000n,
    settleWindowMs: 60_000n,
    maxLanes: 4,
    openedAt,
    lanes: Array.from({ length: 4 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: new Uint8Array(32),
  };
}

export async function startWorld(opts: WorldOptions = {}): Promise<ExactWorld> {
  const buyer = testAccount('buyer wallet');
  const seller = testAccount('seller wallet');
  const sponsor = testAccount('sponsor');
  const relay = testAccount('relay');
  const chain = new ExactChain();
  chain.addAccount(buyer, 100_000_000n);
  chain.addAccount(seller, 0n);
  chain.addAccount(sponsor, 1_000_000_000n);
  chain.addAccount(relay, 1_000_000_000n);
  chain.agentWallets.set(SELLER_TOKEN, seller.address);

  const facilitator = createFacilitator({
    chain,
    ledger: await ledger(),
    sponsor: sponsor.signer,
    relay: relay.signer,
    policy: { ...defaultPolicy(BUREAU), finalizationTimeoutMs: 5_000 },
    log: silentLogger,
  });
  const toFacilitator: typeof fetch = async (input, init) => facilitator.app.fetch(new Request(input, init));

  const signers = await createLocalSigners({
    bureau: BUREAU,
    buyerSeed: sha256(utf8('opentab client exact TEST-ONLY session key: buyer')),
    sellerSeed: sha256(utf8('opentab client exact TEST-ONLY session key: seller')),
  });
  const buyerKey = await signers.buyer.publicKey();
  const sellerKey = await signers.seller.publicKey();
  const openedAt = BigInt(Date.now() - 60_000);
  const tab = tabView(openedAt, sellerKey);
  const line: LineView = {
    buyerToken: 5n,
    owner: new Uint8Array(32).fill(3),
    buyerWallet: buyer.raw,
    sessionKey: ed25519KeyId(buyerKey),
    tier: 0,
    standingKey: { kind: 'account', account: new Uint8Array(32).fill(3) },
    lineLimit: 100_000_000n,
    perSellerMax: 50_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(Date.now() + 86_400_000),
    openTotal: 10_000_000n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [TAB_ID],
    termsHash: new Uint8Array(32),
    openedAt: openedAt - 3_600_000n,
  };
  signers.tabs.set({ tabId: TAB_ID, maxLanes: tab.maxLanes, openedAt, cycleMs: tab.cycleMs, sellerKeys: [sellerKey] });
  const bureau: BureauPort = {
    tabOf: async (id) => (id === TAB_ID ? tab : null),
    lineOf: async (id) => (id === LINE_ID ? line : null),
    sellerOf: async () => null,
    checkSpend: async () => ({ go: true }),
  };
  const relayPort: RelayPort = {
    relay: async () => {
      throw new Error('no reports in these tests');
    },
  };
  const store = new SqliteSellerStore(':memory:');
  const upstream: string[] = [];
  const gate = createTabGate({
    config: {
      genesis: GENESIS,
      bureau: BUREAU,
      sellerToken: SELLER_TOKEN,
      publicUrl: ORIGIN,
      payTo: seller.address,
      upstream: new URL('https://upstream.internal'),
      prices: parsePrices(`{"GET /v1/*": "${PRICE}"}`),
      mode: 'full',
    },
    signer: signers.seller,
    bureau,
    store,
    relay: relayPort,
    handshakeChain: {} as HandshakeChain,
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      upstream.push(url.pathname + url.search);
      return Response.json({ quote: url.searchParams.get('i'), n: upstream.length });
    },
    ...(opts.exact === false ? {} : { exact: { priceMicroCcd: EXACT_PRICE, feePayer: sponsor.address, facilitatorUrl: FACILITATOR_URL, fetch: toFacilitator } }),
  });

  const sent: Sent[] = [];
  const world: ExactWorld = {
    chain,
    facilitator,
    gate,
    signers,
    buyer,
    seller,
    sponsor,
    sent,
    upstream,
    rewrite: (res) => res,
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.origin === FACILITATOR_URL) return toFacilitator(req);
      if (url.origin !== ORIGIN) throw new TypeError(`no route to ${url.origin}`);
      const res = await world.rewrite(await gate.app.fetch(req));
      sent.push({
        method: req.method,
        url: req.url,
        paymentSignature: req.headers.get('PAYMENT-SIGNATURE'),
        status: res.status,
        paymentResponse: res.headers.get('PAYMENT-RESPONSE'),
      });
      return res;
    },
    client(over = {}) {
      const clientChain: ClientChain = {
        tabOf: async (id) => (id === TAB_ID ? tab : null),
        lineOf: async (id) => (id === LINE_ID ? line : null),
        nextNonce: async (address) => chain.nonceOf(address),
        dryRun: async () => 3_000n,
      };
      return new OpenTabClient({
        genesis: GENESIS,
        bureau: BUREAU,
        buyerToken: 5n,
        lineId: LINE_ID,
        signer: signers.buyer,
        wallet: buyer.signer,
        chain: clientChain,
        facilitator: new HttpFacilitator({ baseUrl: FACILITATOR_URL, fetch: world.fetch }),
        handshakeChain: {} as HandshakeChain,
        fetch: world.fetch,
        ...over,
      });
    },
    async close() {
      gate.stop();
      store.close();
      await signers.keyring.close();
    },
  };
  return world;
}

/** Decodes a base64 JSON header. */
export function decodeHeader<T>(value: string | null): T {
  return JSON.parse(Buffer.from(value ?? '', 'base64').toString('utf8')) as T;
}

/** A 402 offering exactly these accepts, as a seller would send it. */
export function paymentRequired(accepts: readonly Record<string, unknown>[], url = `${ORIGIN}/v1/quote`): Response {
  const body = { x402Version: 2, error: 'payment_required', resource: { url }, accepts };
  return new Response(JSON.stringify({ error: 'payment_required' }), {
    status: 402,
    headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(body)).toString('base64') },
  });
}
