/**
 * The facilitator over the fake chain and an in-process PGlite ledger, with one line, one tab and
 * builders for the transactions clients send.
 */
import { PGlite } from '@electric-sql/pglite';
import {
  AccountAddress,
  AccountTransactionV1,
  buildBasicAccountSigner,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import {
  contractAddress,
  decodeSettleTabParams,
  ed25519PublicKey,
  encodeSettleTabParams,
  SESSION_KEY_NAMESPACE,
  testnetGenesis,
  type CloseVoucherV1,
  type ContractAddress,
  type LineView,
  type SellerView,
  type TabView,
} from '@opentab/codec';
import { defaultPolicy, type Policy } from '../../src/config.js';
import { createFacilitator, type Facilitator, type FacilitatorPorts } from '../../src/facilitator.js';
import { Ledger } from '../../src/ledger/ledger.js';
import { migrate, type SqlClient } from '../../src/ledger/sql.js';
import { silentLogger } from '../../src/metrics.js';
import { arrayBuffer, encodeTransactionV1 } from '../../src/tx/wire.js';
import { testAccount, type TestAccount } from './accounts.js';
import { FakeChain } from './fakeChain.js';

export const BUREAU: ContractAddress = contractAddress(7000n, 0n);
export const OTHER_BUREAU: ContractAddress = contractAddress(7001n, 0n);
export const TAB_ID = 1n;
export const LINE_ID = 1n;
export const SELLER_TOKEN = 20n;
export const CCD = 1_000_000n;

/** TEST-ONLY seed of the seller's session key, the key the tab snapshotted at openTab. */
export const SELLER_SESSION_SEED = new Uint8Array(32).fill(4);

export const accounts = {
  sponsor: testAccount('sponsor'),
  relay: testAccount('relay'),
  owner: testAccount('owner'),
  buyer: testAccount('buyer-wallet'),
  sellerOwner: testAccount('seller-owner'),
  seller: testAccount('seller-wallet'),
  stranger: testAccount('stranger'),
  otherSponsor: testAccount('other-sponsor'),
} as const;

let db: Promise<SqlClient> | null = null;

/** One PGlite database per test file, migrated once. */
function database(): Promise<SqlClient> {
  db ??= (async () => {
    const pg = new PGlite();
    const sql: SqlClient = {
      async query<R>(text: string, params: readonly unknown[] = []) {
        const res = await pg.query<R>(text, [...params]);
        return { rows: res.rows };
      },
      async exec(text: string) {
        await pg.exec(text);
      },
    };
    await migrate(sql);
    return sql;
  })();
  return db;
}

export function lineFixture(): LineView {
  return {
    buyerToken: 10n,
    owner: accounts.owner.raw,
    buyerWallet: accounts.buyer.raw,
    sessionKey: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: new Uint8Array(32).fill(3) },
    tier: 0,
    standingKey: { kind: 'account', account: accounts.owner.raw },
    lineLimit: 400n * CCD,
    perSellerMax: 200n * CCD,
    maxCycleMs: 3_600_000n,
    validUntil: 4_000_000_000_000n,
    openTotal: 190n * CCD,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [TAB_ID],
    termsHash: new Uint8Array(32),
    openedAt: 1_700_000_000_000n,
  };
}

export function tabFixture(): TabView {
  return {
    lineId: LINE_ID,
    sellerToken: SELLER_TOKEN,
    sellerOwner: accounts.sellerOwner.raw,
    sellerWallet: accounts.seller.raw,
    sellerKey: ed25519PublicKey(SELLER_SESSION_SEED),
    limit: 190n * CCD,
    cycleMs: 3_600_000n,
    graceMs: 600_000n,
    settleWindowMs: 3_600_000n,
    maxLanes: 4,
    openedAt: 1_700_000_000_000n,
    lanes: [0, 1, 2, 3].map(() => ({ seq: 0n, chargedCumulative: 0n })),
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

/** The tab's seller record (`sellerOf`), owned by the tab's seller owner, with session key `publicKey`. */
export function sellerFixture(publicKey: Uint8Array = ed25519PublicKey(SELLER_SESSION_SEED)): SellerView {
  return {
    owner: accounts.sellerOwner.raw,
    wallet: accounts.seller.raw,
    idp: 0,
    createdAt: 1_690_000_000_000n,
    sessionKey: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey },
    policy: {
      maxTabLimit: 200n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 3_600_000n,
      maxNewTabsPerDay: 10,
      priceScheduleHash: new Uint8Array(32),
      admitBadgeInvalid: false,
    },
    registeredAt: 1_690_000_000_000n,
    day: 0n,
    tabsToday: 0,
  };
}

export interface Harness {
  readonly chain: FakeChain;
  readonly ledger: Ledger;
  readonly sql: SqlClient;
  readonly policy: Policy;
  readonly facilitator: Facilitator;
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<Response>;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
}

export interface HarnessOptions {
  readonly policy?: Partial<Policy>;
  readonly now?: () => number;
  readonly corsOrigins?: readonly string[];
  readonly clientLimits?: FacilitatorPorts['clientLimits'];
  readonly metrics?: FacilitatorPorts['metrics'];
  /**
   * A restart: a new facilitator over this chain and the ledger as the previous one left it (the
   * ledger is not emptied and the chain is not set up again).
   */
  readonly restartOn?: FakeChain;
}

/** A fresh facilitator, fake chain and an emptied ledger (or, with `restartOn`, a restarted facilitator). */
export async function makeHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const sql = await database();
  const chain = opts.restartOn ?? new FakeChain();
  if (opts.restartOn === undefined) {
    await sql.exec('TRUNCATE sponsored_tx');
    for (const account of Object.values(accounts)) chain.addAccount(account);
    chain.lines.set(LINE_ID, lineFixture());
    chain.tabs.set(TAB_ID, tabFixture());
    chain.agentWallets.set(SELLER_TOKEN, accounts.seller.address);
    // settleTab applies the close to the tab, like the contract.
    chain.onUpdate = (receiveName, _sender, _amount, parameter) => {
      if (receiveName !== 'tab_bureau.settleTab') return;
      const { close } = decodeSettleTabParams(parameter);
      const tab = chain.tabs.get(close.tabId);
      if (tab === undefined) return;
      const lanes = tab.lanes.map((l, i) => {
        const s = close.lanes.find((x) => x.lane === i);
        return s === undefined ? l : { seq: s.seq, chargedCumulative: s.chargedCumulative };
      });
      chain.tabs.set(close.tabId, { ...tab, lanes, settledTotal: close.total, lastSettledCycle: close.cycle });
    };
  }
  const now = opts.now ?? Date.now;
  const ledger = new Ledger(sql, () => new Date(now()));
  const policy: Policy = { ...defaultPolicy(BUREAU), finalizationTimeoutMs: 5_000, ...opts.policy };
  const facilitator = createFacilitator({
    chain,
    ledger,
    sponsor: accounts.sponsor.signer,
    relay: accounts.relay.signer,
    policy,
    log: silentLogger,
    now,
    ...(opts.corsOrigins === undefined ? {} : { corsOrigins: opts.corsOrigins }),
    ...(opts.clientLimits === undefined ? {} : { clientLimits: opts.clientLimits }),
    ...(opts.metrics === undefined ? {} : { metrics: opts.metrics }),
  });
  return {
    chain,
    ledger,
    sql,
    policy,
    facilitator,
    post: (path, body, headers = {}) =>
      Promise.resolve(
        facilitator.app.request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      ),
    get: (path, headers = {}) => Promise.resolve(facilitator.app.request(path, { headers })),
  };
}

/**
 * Makes every ledger row look untouched for an hour: what a restarted process sees when the
 * process that wrote them stopped long ago (a fresh reservation may still be another process's).
 */
export async function ageRows(sql: SqlClient, interval = '1 hour'): Promise<void> {
  await sql.query(`UPDATE sponsored_tx SET updated_at = updated_at - $1::interval`, [interval]);
}

/** A close voucher for the tab: `lanes` are [lane, seq, chargedCumulative]. */
export function closeFor(lanes: [number, bigint, bigint][], opts: Partial<CloseVoucherV1> = {}): CloseVoucherV1 {
  const tab = tabFixture();
  const stated = new Map(lanes.map(([lane, seq, charged]) => [lane, { seq, charged }]));
  let total = 0n;
  tab.lanes.forEach((l, i) => {
    total += stated.get(i)?.charged ?? l.chargedCumulative;
  });
  return {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    tabId: TAB_ID,
    cycle: 0,
    lanes: lanes.map(([lane, seq, charged]) => ({ lane, seq, chargedCumulative: charged, lastReceiptHash: new Uint8Array(32).fill(9) })),
    total,
    issuedAt: 1_700_000_100_000n,
    ...opts,
  };
}

export function settleParameter(close: CloseVoucherV1): Uint8Array {
  return encodeSettleTabParams({ close, buyerSig: new Uint8Array(64).fill(1), ackSig: null });
}

export interface ClientTxOptions {
  readonly sender?: TestAccount;
  readonly sponsor?: string;
  readonly contract?: ContractAddress;
  readonly receiveName?: string;
  readonly parameter: Uint8Array;
  readonly amount?: bigint;
  readonly executionEnergy?: bigint;
  readonly nonce?: bigint;
  /** Unix seconds. Default now + 300. */
  readonly expiry?: bigint;
  /** Sign with this account's key instead of the sender's. */
  readonly signWith?: TestAccount;
}

/** A client-signed sponsored UpdateContract in the hex wire form. */
export async function clientTx(chain: FakeChain, o: ClientTxOptions): Promise<string> {
  const sender = o.sender ?? accounts.buyer;
  const contract = o.contract ?? BUREAU;
  const signable = Transaction.updateContract(
    {
      amount: CcdAmount.fromMicroCcd(o.amount ?? 0n),
      address: SdkContractAddress.create(contract.index, contract.subindex),
      receiveName: ReceiveName.fromString(o.receiveName ?? 'tab_bureau.settleTab'),
      message: Parameter.fromBuffer(arrayBuffer(o.parameter)),
    },
    Energy.create(o.executionEnergy ?? 3_446n),
  )
    .addMetadata({
      sender: AccountAddress.fromBase58(sender.address),
      nonce: SequenceNumber.create(o.nonce ?? chain.nonceOf(sender.address)),
      expiry: TransactionExpiry.fromEpochSeconds(o.expiry ?? BigInt(Math.floor(Date.now() / 1000) + 300)),
    })
    .addSponsor(AccountAddress.fromBase58(o.sponsor ?? accounts.sponsor.address))
    .build();
  const signed = await Transaction.sign(signable, buildBasicAccountSigner((o.signWith ?? sender).seedHex));
  return encodeTransactionV1(Transaction.finalize(signed) as AccountTransactionV1.Type);
}

/** Parses a JSON response body. */
export async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}
