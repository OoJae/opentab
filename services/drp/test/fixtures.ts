/**
 * A fake chain for DRP-1 tests: one claimant seller, two owner accounts (TEST ONLY, derived from
 * public labels) with three defaulted tabs between them, their credentials and the
 * DefaultReported transactions.
 *
 * Every value is synthetic (TEST FIXTURE). The bureau index and the CIS-8004 token ids are above
 * 9 × 10^18, so they cannot name a real contract or agent (testnet has thousands of each): a pack
 * built from this chain never points at a real operator.
 */
import {
  accountAddressToBase58,
  contractAddress,
  ed25519PublicKey,
  ed25519Sign,
  type LineView,
  type SellerView,
  sha256,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import type { AccountEvidence } from '@opentab/registry';
import type { AnchorReader, BureauTx, DrpChain, RegisteredData } from '../src/index.js';
import { type DrpCase, DRP_NONCE_LENGTH, encodeDrpAuthHeader, encodeDrpRequestV1 } from '../src/index.js';

/** Synthetic ids start here: no testnet contract index or agent token comes near it. */
export const SYNTHETIC_ID = 9_000_000_000_000_000_000n;
export const BUREAU = contractAddress(SYNTHETIC_ID, 0n);
export const GENESIS = testnetGenesis();
/** 2026-11-19T12:00:00Z */
export const NOW = Date.UTC(2026, 10, 19, 12, 0, 0);
export const SELLER_TOKEN = SYNTHETIC_ID + 12n;
export const OTHER_SELLER_TOKEN = SYNTHETIC_ID + 13n;
/** The buyer agents of owner A's line 10 and owner B's line 11. */
export const BUYER_A = SYNTHETIC_ID + 100n;
export const BUYER_B = SYNTHETIC_ID + 101n;

const seed = (label: string): Uint8Array => sha256(utf8(`opentab test-only seed: drp ${label}`));
export const SELLER_SEED = seed('seller key');
export const OTHER_SEED = seed('other key');
export const sellerKey = ed25519PublicKey(SELLER_SEED);

const accountBytes = (label: string): Uint8Array => sha256(utf8(`opentab test-only account: ${label}`));
export const ACCOUNTS = {
  sellerOwner: accountBytes('seller owner'),
  sellerWallet: accountBytes('seller wallet'),
  ownerA: accountBytes('owner A'),
  ownerB: accountBytes('owner B'),
  walletA: accountBytes('wallet A'),
  walletB: accountBytes('wallet B'),
};
export const B58 = Object.fromEntries(Object.entries(ACCOUNTS).map(([k, v]) => [k, accountAddressToBase58(v)])) as Record<keyof typeof ACCOUNTS, string>;

const h = (label: string): Uint8Array => sha256(utf8(label));
export const txHash = (label: string): string => toHex(h(`tx ${label}`));
const hex = (label: string, bytes: number): string => {
  let out = '';
  for (let i = 0; out.length < bytes * 2; i++) out += toHex(h(`${label}/${i}`));
  return out.slice(0, bytes * 2);
};

export function sellerView(owner = ACCOUNTS.sellerOwner, key = sellerKey): SellerView {
  return {
    owner,
    wallet: ACCOUNTS.sellerWallet,
    idp: 0,
    createdAt: BigInt(Date.UTC(2026, 10, 18)),
    sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: key },
    policy: {
      maxTabLimit: 500_000_000n,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 20,
      priceScheduleHash: h('prices'),
      admitBadgeInvalid: false,
    },
    registeredAt: BigInt(Date.UTC(2026, 10, 18)),
    day: 20410n,
    tabsToday: 1,
  };
}

export function lineView(owner: Uint8Array, wallet: Uint8Array, buyerToken: bigint, tier = 0): LineView {
  return {
    buyerToken,
    owner,
    buyerWallet: wallet,
    sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: h(`buyer key ${buyerToken}`) },
    tier,
    standingKey: tier === 0 ? { kind: 'account', account: owner } : { kind: 'subject', subjectKey: h('shared subject') },
    lineLimit: 500_000_000n,
    perSellerMax: 200_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(Date.UTC(2027, 0, 1)),
    openTotal: 100_000_000n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [1n],
    termsHash: h(`terms ${buyerToken}`),
    openedAt: BigInt(Date.UTC(2026, 10, 18, 10)),
  };
}

export function tabView(lineId: bigint, opts: { sellerToken?: bigint; reported?: bigint; settled?: bigint; status?: TabView['status'] } = {}): TabView {
  return {
    lineId,
    sellerToken: opts.sellerToken ?? SELLER_TOKEN,
    sellerOwner: ACCOUNTS.sellerOwner,
    sellerWallet: ACCOUNTS.sellerWallet,
    sellerKey,
    limit: 50_000_000n,
    cycleMs: 120_000n,
    graceMs: 60_000n,
    settleWindowMs: 60_000n,
    maxLanes: 16,
    openedAt: BigInt(Date.UTC(2026, 10, 18, 11)),
    lanes: [],
    settledTotal: opts.settled ?? 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: opts.reported ?? 30_000_000n,
    status: opts.status ?? 'Defaulted',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: h(`agreement ${lineId}`),
  };
}

export function evidence(address: string, label: string, opts: { initial?: boolean; validTo?: string } = {}): AccountEvidence {
  const policy = { createdAt: '202611', validTo: opts.validTo ?? '202711' };
  return {
    address,
    accountIndex: 4242n,
    accountThreshold: 1,
    isInitialAccount: opts.initial ?? false,
    credentials: [
      opts.initial === true
        ? { index: 0, type: 'initial', credId: hex(`${label} cred`, 48), ipIdentity: 0, policy, revocationThreshold: null, arData: [] }
        : {
            index: 0,
            type: 'normal',
            credId: hex(`${label} cred`, 48),
            ipIdentity: 0,
            policy,
            revocationThreshold: 2,
            arData: [1, 2, 3].map((ar) => ({ arIdentity: ar, encIdCredPubShare: hex(`${label} ar ${ar}`, 96) })),
          },
    ],
  };
}

/** Every value a test may assert never reaches a log line. */
export function personalStrings(chain: FakeChain): string[] {
  const out = new Set<string>(Object.values(B58));
  for (const e of chain.evidence.values()) {
    for (const c of e.credentials) {
      out.add(c.credId);
      for (const a of c.arData) out.add(a.encIdCredPubShare);
    }
  }
  return [...out];
}

export class FakeChain implements DrpChain, AnchorReader {
  readonly tabs = new Map<bigint, TabView>();
  readonly lines = new Map<bigint, LineView>();
  readonly sellers = new Map<bigint, SellerView>();
  readonly agents = new Map<bigint, { owner: string; status: 'Active' | 'Revoked' }>();
  readonly evidence = new Map<string, AccountEvidence>();
  readonly txs = new Map<string, BureauTx>();
  readonly data = new Map<string, RegisteredData>();
  readonly calls: string[] = [];
  /** When set, every read throws this. */
  failWith: Error | null = null;

  #enter(what: string): void {
    this.calls.push(what);
    if (this.failWith !== null) throw this.failWith;
  }

  async tabOf(tabId: bigint) {
    this.#enter('tabOf');
    return this.tabs.get(tabId) ?? null;
  }
  async lineOf(lineId: bigint) {
    this.#enter('lineOf');
    return this.lines.get(lineId) ?? null;
  }
  async sellerOf(token: bigint) {
    this.#enter('sellerOf');
    return this.sellers.get(token) ?? null;
  }
  async agentOf(token: bigint) {
    this.#enter('agentOf');
    return this.agents.get(token) ?? null;
  }
  async accountEvidence(address: string) {
    this.#enter('accountEvidence');
    const e = this.evidence.get(address);
    if (e === undefined) throw new Error(`getAccountInfo: no account ${address}`);
    return e;
  }
  async bureauTx(hash: string) {
    this.#enter('bureauTx');
    return this.txs.get(hash) ?? null;
  }
  async registeredData(hash: string) {
    this.#enter('registeredData');
    return this.data.get(hash) ?? null;
  }
}

/** A report transaction for `tabId` at `height`. */
export function reportTx(label: string, tabId: bigint, height: bigint): BureauTx {
  return {
    txHash: txHash(label),
    blockHash: toHex(h(`block ${label}`)),
    blockHeight: height,
    at: Date.UTC(2026, 10, 18, 12) + Number(height),
    events: [
      { type: 'TabSettled', tabId: 999n, cycle: 0, onTime: true, acked: true },
      { type: 'DefaultReported', tabId, evidenceHash: h(`evidence ${label}`) },
    ],
  };
}

/**
 * The claimant seller (SELLER_TOKEN) has three defaulted tabs: 1 and 2 on owner A's line 10, 3 on
 * owner B's line 11. Tab 4 belongs to OTHER_SELLER_TOKEN.
 */
export function world(): { chain: FakeChain; caseFile: DrpCase } {
  const chain = new FakeChain();
  chain.sellers.set(SELLER_TOKEN, sellerView());
  chain.sellers.set(OTHER_SELLER_TOKEN, sellerView(ACCOUNTS.walletB, ed25519PublicKey(OTHER_SEED)));
  chain.lines.set(10n, lineView(ACCOUNTS.ownerA, ACCOUNTS.walletA, BUYER_A));
  chain.lines.set(11n, lineView(ACCOUNTS.ownerB, ACCOUNTS.walletB, BUYER_B));
  chain.tabs.set(1n, tabView(10n));
  chain.tabs.set(2n, tabView(10n, { reported: 20_000_000n, settled: 5_000_000n }));
  chain.tabs.set(3n, tabView(11n));
  chain.tabs.set(4n, tabView(11n, { sellerToken: OTHER_SELLER_TOKEN }));
  chain.agents.set(BUYER_A, { owner: B58.ownerA, status: 'Active' });
  chain.agents.set(BUYER_B, { owner: B58.ownerB, status: 'Revoked' });
  chain.evidence.set(B58.ownerA, evidence(B58.ownerA, 'A'));
  chain.evidence.set(B58.ownerB, evidence(B58.ownerB, 'B'));
  for (const [label, tab, height] of [
    ['r1', 1n, 100n],
    ['r2', 2n, 101n],
    ['r3', 3n, 102n],
    ['r4', 4n, 103n],
  ] as const) {
    chain.txs.set(txHash(label), reportTx(label, tab, height));
  }
  const caseFile: DrpCase = {
    format: 'DRP-1/case',
    claimantSellerToken: SELLER_TOKEN.toString(),
    defaults: [
      { tabId: '3', reportTx: txHash('r3') },
      { tabId: '1', reportTx: txHash('r1') },
      { tabId: '2', reportTx: txHash('r2') },
    ],
  };
  return { chain, caseFile };
}

/** A signed claimant request header for `body`. */
export function signedHeader(
  body: Uint8Array,
  opts: { seed?: Uint8Array; sellerToken?: bigint; issuedAt?: number; nonce?: Uint8Array; genesis?: Uint8Array; bureauIndex?: bigint; bodyHash?: Uint8Array } = {},
): string {
  const request = encodeDrpRequestV1({
    genesis: opts.genesis ?? GENESIS,
    bureau: contractAddress(opts.bureauIndex ?? BUREAU.index, 0n),
    sellerToken: opts.sellerToken ?? SELLER_TOKEN,
    bodyHash: opts.bodyHash ?? sha256(body),
    nonce: opts.nonce ?? crypto.getRandomValues(new Uint8Array(DRP_NONCE_LENGTH)),
    issuedAt: BigInt(opts.issuedAt ?? NOW),
  });
  return encodeDrpAuthHeader(request, ed25519Sign(request, opts.seed ?? SELLER_SEED));
}

export const KEY_1 = sha256(utf8('drp test pack key 1'));
export const KEY_2 = sha256(utf8('drp test pack key 2'));
