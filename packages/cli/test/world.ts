/**
 * A small, fully signed OpenTab history for the verify kit: a seller, a credit line with its
 * attestation and CCDVRA/CCDVAA anchors, a tab, two settlements, receipts on two lanes and a
 * default report the contract would accept (it proves more than was settled), held by a fake chain
 * that serves transactions, views at blocks, balances and the bureau's module.
 *
 * The buyer's session key is ed25519 by default; `makeWorld({ buyer: 'evm' })` pins the TEST-ONLY
 * EVM key of spec/vectors instead (`eip155:84532`, the contract-types entry), and every buyer
 * signature (the openTab agreement, the closes, the vouchers) is then EIP-191 personal_sign. The
 * bureau's three upgrades of docs/deployments/testnet.json sit at blocks 4, 5 and 6, so every bureau
 * transaction of the world runs the module the record lists last, unless a test moves them
 * ({@link World.upgradesAt}).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type AgentView,
  attestationHash,
  type BureauConfig,
  closeAckFor,
  type CloseVoucherV1,
  commitmentId,
  type ConsentAttestationV1,
  type ContractAddress,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeBureauEvent,
  encodeCis8004Event,
  encodeCis8Event,
  encodeCloseAckV1,
  encodeCloseVoucherV1,
  encodeConsentAttestationV1,
  encodeExternalKeyId,
  encodeInitParams,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodeReceiptV1,
  encodeReportDefaultParams,
  encodeSellerOfParams,
  encodeSellerOfResult,
  encodeSettleTabParams,
  encodeTabAgreementV1,
  encodeTabOfParams,
  encodeTabOfResult,
  encodeVoucherV1,
  type ExternalKeyId,
  fromHex,
  type LineTermsV1,
  type LineView,
  lineCommitment,
  type ReceiptV1,
  receiptHash,
  requestHash,
  responseHash,
  secp256k1SignEip191,
  type SellerView,
  sessionKeyHash,
  sha256,
  type TabAgreementV1,
  type TabView,
  termsHash,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  TESTNET_GENESIS_HEX,
  toHex,
  utf8,
  type VoucherV1,
  vouchersHash,
  agreementHash,
} from '@opentab/codec';
import type { EvidenceBundle, ReceiptLog } from '../src/bundle.js';
import type { ContractCall, TxLookup, TxRecord, VerifyChain } from '../src/verify/chain.js';
import type { VerifyContext } from '../src/verify/common.js';
import { TESTNET_BUREAU_HISTORY } from '../src/verify/expectRules.js';

export const BUREAU = contractAddress(13064n, 0n);
export const GENESIS = fromHex(TESTNET_GENESIS_HEX, 32);
const CCD = 1_000_000n;

export const seed = (label: string): Uint8Array => sha256(utf8(`seed ${label}`));
export const account = (label: string): string => accountAddressToBase58(sha256(utf8(`account ${label}`)));
export const txHash = (label: string): string => toHex(sha256(utf8(`tx ${label}`)));
export const blockHash = (n: number): string => toHex(sha256(utf8(`block ${n}`)));

export const OWNER = account('line owner');
export const BUYER_WALLET = account('buyer wallet');
export const SELLER_OWNER = account('seller owner');
export const SELLER_WALLET = account('seller wallet');
export const ANCHOR = account('anchor');
export const BUYER_SEED = seed('buyer session');

const VECTORS = path.resolve(import.meta.dirname, '../../../spec/vectors');
const vectorFile = <T>(name: string): T => JSON.parse(readFileSync(path.join(VECTORS, name), 'utf8')) as T;

/** The TEST-ONLY EVM session secret of spec/vectors (every buyer-signed case's `evm.secret`). */
export const EVM_SECRET = fromHex(vectorFile<{ evm: { secret: string } }[]>('VoucherV1.json')[0]!.evm.secret, 32);

/** The EVM session key id of spec/vectors/contract-types.json (`ExternalKeyId/evm session key`). */
export const EVM_KEY_ID: ExternalKeyId = (() => {
  const entry = vectorFile<{ name: string; fields: { namespace: string; key_type: string; public_key: string } }[]>('contract-types.json').find((e) =>
    e.name.startsWith('ExternalKeyId/evm session key'),
  );
  if (entry === undefined) throw new Error('contract-types.json has no EVM ExternalKeyId entry');
  return { namespace: entry.fields.namespace, keyType: entry.fields.key_type, publicKey: fromHex(entry.fields.public_key, 33) };
})();

/** A buyer session key: the id a line pins and how it signs the exact bytes of a message (spec §2.0). */
export interface BuyerKey {
  readonly keyId: ExternalKeyId;
  sign(message: Uint8Array): Uint8Array;
}

export const ED25519_BUYER: BuyerKey = { keyId: ed25519KeyId(ed25519PublicKey(BUYER_SEED)), sign: (m) => ed25519Sign(m, BUYER_SEED) };
export const EVM_BUYER: BuyerKey = { keyId: EVM_KEY_ID, sign: (m) => secp256k1SignEip191(m, EVM_SECRET) };
export const SELLER_SEED = seed('seller session');
export const ATTESTOR_SEED = seed('attestor');
export const CI_ATTESTOR_SEED = seed('ci attestor');

/** Hand-encoded CBOR anchor `{ type, version: 1, hash }` as the verification service registers it. */
export function cborAnchor(type: 'CCDVRA' | 'CCDVAA', hash: Uint8Array): Uint8Array {
  const text = (s: string): number[] => [0x60 + s.length, ...utf8(s)];
  return Uint8Array.from([0xa3, ...text('type'), ...text(type), ...text('version'), 0x01, ...text('hash'), 0x58, 0x20, ...hash]);
}

function baseTx(hash: string, height: number, sender: string, patch: Partial<TxRecord> = {}): TxRecord {
  return {
    hash,
    blockHash: blockHash(height),
    blockHeight: BigInt(height),
    parentBlock: blockHash(height - 1),
    blockTime: 1_795_000_000_000n + BigInt(height) * 1000n,
    type: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 1000n,
    ok: true,
    rejectReason: null,
    rejectCode: null,
    calls: [],
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: null,
    ...patch,
  };
}

function call(receive: string, parameter: Uint8Array, events: Uint8Array[], amount = 0n, contract: ContractAddress = BUREAU): ContractCall {
  return { contract, receiveName: receive, amount, parameter, events };
}

/** The height of each block of the fake chain, by hash (blocks 0 to 200). */
const HEIGHTS = new Map<string, number>(Array.from({ length: 201 }, (_, h) => [blockHash(h), h] as const));

/** A fake node over a fixed history. Views are keyed by entrypoint, parameter and block. */
export class FakeVerifyChain implements VerifyChain {
  readonly txs = new Map<string, TxLookup>();
  readonly views = new Map<string, Uint8Array>();
  readonly balances = new Map<string, bigint>();
  /** CIS-8004 agents by `token:block` (`*` = every block). */
  readonly agents = new Map<string, AgentView | null>();
  /** The bureau's module by block (`*` = every block): the verifiable build of 26 Nov by default. */
  readonly modules = new Map<string, string>([['*', TESTNET_BUREAU_HISTORY.runs.at(-1)!.ref]]);
  /**
   * The bureau's module from a block height on, `[height, ref]` in increasing heights, for blocks
   * `modules` does not name; when set, it is used instead of `*` for blocks 0 to 200.
   */
  moduleRuns: (readonly [number, string])[] | null = null;
  genesisHex = TESTNET_GENESIS_HEX;
  calls = 0;

  async genesis(): Promise<string> {
    return this.genesisHex;
  }

  async transaction(hash: string): Promise<TxLookup> {
    this.calls++;
    return this.txs.get(hash) ?? { status: 'absent' };
  }

  async instanceBalance(contract: ContractAddress, block: string): Promise<bigint> {
    return this.balances.get(`${contract.index}:${block}`) ?? 0n;
  }

  async instanceModule(_contract: ContractAddress, block: string): Promise<string> {
    const height = HEIGHTS.get(block);
    const byHeight = this.moduleRuns === null || height === undefined ? undefined : this.moduleRuns.findLast(([from]) => from <= height)?.[1];
    const ref = this.modules.get(block) ?? byHeight ?? this.modules.get('*');
    if (ref === undefined) throw new Error(`no module at ${block}`);
    return ref;
  }

  async bureauView(entrypoint: string, parameter: Uint8Array, block?: string): Promise<Uint8Array> {
    const v = this.views.get(`${entrypoint}:${toHex(parameter)}:${block ?? 'latest'}`) ?? this.views.get(`${entrypoint}:${toHex(parameter)}:*`);
    // Option views answer None for an unknown id, like the contract.
    if (v === undefined && ['lineOf', 'tabOf', 'sellerOf'].includes(entrypoint)) return Uint8Array.of(0);
    if (v === undefined) throw new Error(`no view ${entrypoint} ${toHex(parameter)} at ${block ?? 'latest'}`);
    return v;
  }

  async registryAgent(tokenId: bigint, block: string): Promise<AgentView | null> {
    return this.agents.get(`${tokenId}:${block}`) ?? this.agents.get(`${tokenId}:*`) ?? null;
  }

  setTx(tx: TxRecord): void {
    this.txs.set(tx.hash, { status: 'finalized', tx });
  }

  /** Sets a view at a block (`*` = every block). */
  setView(entrypoint: string, parameter: Uint8Array, value: Uint8Array, block = '*'): void {
    this.views.set(`${entrypoint}:${toHex(parameter)}:${block}`, value);
  }
}

export interface World {
  chain: FakeVerifyChain;
  ctx: VerifyContext;
  config: BureauConfig;
  terms: LineTermsV1;
  attestation: ConsentAttestationV1;
  line: LineView;
  agreement: TabAgreementV1;
  tabBefore: TabView;
  tabAfter: TabView;
  close: CloseVoucherV1;
  lineId: bigint;
  tabId: bigint;
  hashes: { vra: string; vaa: string; openLine: string; openTab: string; settle: string; register: string; setWallet: string; bindKey: string; report: string; exact: string };
  /** The lane heads the default report carries: lane 0 acked to 7 CCD, lane 1 to 4 CCD, past the 8 CCD settled. */
  reportVouchers: { voucher: VoucherV1; sig: Uint8Array }[];
  /** What the report proves: Σ max(recorded, acked) = 7 + 4 CCD. */
  proven: bigint;
  receipts: ReceiptLog;
  bundle(): EvidenceBundle;
  /** Rebuilds a transaction with a patch (tampering in tests). */
  patchTx(hash: string, patch: (tx: TxRecord) => TxRecord): void;
  /** The buyer's session key: ed25519, or the EVM key of spec/vectors. */
  buyer: BuyerKey;
  /**
   * Moves the record's upgrades (docs/deployments/testnet.json `upgrades`, in order) to these block
   * heights and has the bureau run each module from its upgrade's block on (the first one before).
   */
  upgradesAt(...heights: number[]): void;
}

/**
 * A finalized `tab_bureau.upgrade` of the world's bureau to `module` (UpgradeParams with no
 * migration: the module reference, then `00`), in block `height`.
 */
export function upgradeTx(hash: string, height: number, module: string): TxRecord {
  const parameter = Uint8Array.from([...fromHex(module, 32), 0]);
  return baseTx(hash, height, account('admin'), { calls: [call('tab_bureau.upgrade', parameter, [encodeBureauEvent({ type: 'ParamsChanged', what: 3 })])] });
}

/** Signed vouchers and receipts on lanes 0 and 1 (three calls on lane 0, two on lane 1). */
export function makeCalls(tabId: bigint, buyer: BuyerKey = ED25519_BUYER): { calls: ReceiptLog['calls']; lastByLane: Map<number, ReceiptV1>; vouchers: { voucher: VoucherV1; sig: Uint8Array }[] } {
  const calls: ReceiptLog['calls'] = [];
  const lastByLane = new Map<number, ReceiptV1>();
  const vouchers: { voucher: VoucherV1; sig: Uint8Array }[] = [];
  const plan: [number, bigint][] = [
    [0, 1n * CCD],
    [1, 2n * CCD],
    [0, 1n * CCD],
    [0, 3n * CCD],
    [1, 1n * CCD],
  ];
  let t = 1_795_000_100_000n;
  for (const [lane, charged] of plan) {
    const prev = lastByLane.get(lane);
    const body = utf8(`{"n":${calls.length}}`);
    const response = utf8(`result ${calls.length}`);
    const voucher: VoucherV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId,
      lane,
      seq: (prev?.seq ?? 0n) + 1n,
      ackedCumulative: prev?.chargedCumulative ?? 0n,
      maxPrice: 3n * CCD,
      requestHash: requestHash('POST', '/v1/agents', body),
      prevReceiptHash: prev === undefined ? new Uint8Array(32) : receiptHash(prev),
      issuedAt: (t += 1000n),
    };
    const vBytes = encodeVoucherV1(voucher);
    const vSig = buyer.sign(vBytes);
    const receipt: ReceiptV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId,
      lane,
      seq: voucher.seq,
      voucherHash: commitmentId(voucher),
      responseHash: responseHash(response),
      charged,
      chargedCumulative: voucher.ackedCumulative + charged,
      issuedAt: t + 10n,
    };
    const rBytes = encodeReceiptV1(receipt);
    calls.push({
      voucher: toHex(vBytes),
      voucherSig: toHex(vSig),
      receipt: toHex(rBytes),
      receiptSig: toHex(ed25519Sign(rBytes, SELLER_SEED)),
      request: { method: 'POST', pathAndQuery: '/v1/agents', bodyHex: toHex(body) },
      responseSha256: toHex(sha256(response)),
    });
    lastByLane.set(lane, receipt);
    vouchers.push({ voucher, sig: vSig });
  }
  return { calls, lastByLane, vouchers };
}

/** When the contract opens the report of `cycle` (rules.rs `report_opens_at`): its end, plus grace and settle window. */
export function reportOpensAt(tab: Pick<TabView, 'openedAt' | 'cycleMs' | 'graceMs' | 'settleWindowMs'>, cycle: number): bigint {
  return tab.openedAt + (BigInt(cycle) + 1n) * tab.cycleMs + tab.graceMs + tab.settleWindowMs;
}

/** A buyer-signed voucher for the default report (its receipt chain is not part of the receipt log). */
export function reportVoucher(tabId: bigint, lane: number, seq: bigint, ackedCumulative: bigint, issuedAt: bigint, buyer: BuyerKey = ED25519_BUYER): { voucher: VoucherV1; sig: Uint8Array } {
  const voucher: VoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId,
    lane,
    seq,
    ackedCumulative,
    maxPrice: 3n * CCD,
    requestHash: requestHash('POST', '/v1/agents', utf8(`{"lane":${lane},"seq":${seq}}`)),
    prevReceiptHash: sha256(utf8(`receipt ${lane}:${seq - 1n}`)),
    issuedAt,
  };
  return { voucher, sig: buyer.sign(encodeVoucherV1(voucher)) };
}

export function makeWorld(opts: { buyer?: 'ed25519' | 'evm' } = {}): World {
  const chain = new FakeVerifyChain();
  const lineId = 3n;
  const tabId = 7n;
  const buyer = opts.buyer === 'evm' ? EVM_BUYER : ED25519_BUYER;
  const buyerPub = buyer.keyId.publicKey;
  const sellerPub = ed25519PublicKey(SELLER_SEED);
  const sessionKey = buyer.keyId;

  // The bureau's upgrades, as docs/deployments/testnet.json lists them, before anything of the world.
  const upgrades = TESTNET_BUREAU_HISTORY.runs.slice(1);
  const upgradesAt = (...heights: number[]): void => {
    upgrades.forEach((run, i) => chain.setTx(upgradeTx(run.upgradeTx!, heights[i]!, run.ref)));
    chain.moduleRuns = TESTNET_BUREAU_HISTORY.runs.map((run, i) => [i === 0 ? 0 : heights[i - 1]!, run.ref] as const);
  };
  upgrades.forEach((run, i) => chain.setTx(upgradeTx(run.upgradeTx!, 4 + i, run.ref)));
  const config: BureauConfig = {
    genesis: GENESIS,
    cis8004: TESTNET_CIS8004,
    cis8004Module: new Uint8Array(32),
    cis8: TESTNET_CIS8,
    cis8Module: new Uint8Array(32),
    admin: accountAddressFromBase58(account('admin')),
    allowedIdps: [0],
    attestors: [ed25519PublicKey(ATTESTOR_SEED)],
    ciAttestors: [ed25519PublicKey(CI_ATTESTOR_SEED)],
    tierBase: [500n * CCD, 2000n * CCD, 5000n * CCD],
    maxSteps: 7,
    minStep: 100n * CCD,
    maxLanes: 16,
    settleWindowMs: 600_000n,
    flagTtlMs: 86_400_000n,
    minIdentityAgeMs: [0n, 0n, 0n],
  };
  chain.setView('config', new Uint8Array(), encodeInitParams(config));

  // Anchors (blocks 10, 11), then openLine (block 20).
  const hashes = {
    vra: txHash('vra'),
    vaa: txHash('vaa'),
    openLine: txHash('openLine'),
    openTab: txHash('openTab'),
    settle: txHash('settle'),
    register: txHash('register'),
    setWallet: txHash('setWallet'),
    bindKey: txHash('bindKey'),
    report: txHash('report'),
    exact: txHash('exact'),
  };
  chain.setTx(baseTx(hashes.vra, 10, ANCHOR, { type: 'registerData', registeredData: cborAnchor('CCDVRA', sha256(utf8('request'))) }));
  chain.setTx(baseTx(hashes.vaa, 11, ANCHOR, { type: 'registerData', registeredData: cborAnchor('CCDVAA', sha256(utf8('audit'))) }));

  const terms: LineTermsV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    buyerToken: 41n,
    owner: accountAddressFromBase58(OWNER),
    sessionKeyHash: sessionKeyHash(sessionKey),
    lineLimit: 400n * CCD,
    perSellerMax: 200n * CCD,
    maxCycleMs: 86_400_000n,
    validUntil: 1_800_000_000_000n,
    nonce: 5n,
    expiry: 1_795_000_900_000n,
  };
  const tHash = termsHash(terms);
  const attestation: ConsentAttestationV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    owner: terms.owner,
    termsHash: tHash,
    vraTx: fromHex(hashes.vra, 32),
    vaaTx: fromHex(hashes.vaa, 32),
    statementsHash: sha256(utf8('statements')),
    tier: 0,
    subjectKey: new Uint8Array(32),
    validUntil: 1_795_000_900_000n,
  };
  const openLine = encodeOpenLineParams({
    terms,
    sessionKey,
    attestation,
    attestorKey: ed25519PublicKey(ATTESTOR_SEED),
    attestationSig: ed25519Sign(encodeConsentAttestationV1(attestation), ATTESTOR_SEED),
  });
  const lineEvent = encodeBureauEvent({ type: 'LineOpened', lineId, commitment: lineCommitment(tHash, attestationHash(attestation)) });
  chain.setTx(baseTx(hashes.openLine, 20, OWNER, { calls: [call('tab_bureau.openLine', openLine, [lineEvent])] }));
  const line: LineView = {
    buyerToken: terms.buyerToken,
    owner: terms.owner,
    buyerWallet: accountAddressFromBase58(BUYER_WALLET),
    sessionKey,
    tier: 0,
    standingKey: { kind: 'account', account: terms.owner },
    lineLimit: terms.lineLimit,
    perSellerMax: terms.perSellerMax,
    maxCycleMs: terms.maxCycleMs,
    validUntil: terms.validUntil,
    openTotal: 100n * CCD,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [tabId],
    termsHash: tHash,
    openedAt: 1_795_000_020_000n,
  };
  chain.setView('lineOf', encodeLineOfParams(lineId), encodeLineOfResult(line));

  // openTab (block 30).
  const agreement: TabAgreementV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    lineId,
    sellerToken: 77n,
    sellerWallet: accountAddressFromBase58(SELLER_WALLET),
    limit: 100n * CCD,
    cycleMs: 3_600_000n,
    graceMs: 360_000n,
    maxLanes: 4,
    priceScheduleHash: sha256(utf8('prices')),
    termsHash: sha256(utf8('seller terms')),
    handshakeHash: sha256(utf8('handshake')),
    nonce: 9n,
    expiry: 1_795_000_999_000n,
  };
  const signedAgreement = encodeTabAgreementV1(agreement);
  const openTab = encodeOpenTabParams({ agreement, buyerSig: buyer.sign(signedAgreement), sellerSig: ed25519Sign(signedAgreement, SELLER_SEED) });
  chain.setTx(baseTx(hashes.openTab, 30, BUYER_WALLET, { sponsor: account('sponsor'), calls: [call('tab_bureau.openTab', openTab, [encodeBureauEvent({ type: 'TabOpened', tabId, lineId, sellerToken: 77n })])] }));

  const { calls, lastByLane, vouchers } = makeCalls(tabId, buyer);
  const lane0 = lastByLane.get(0)!;
  const lane1 = lastByLane.get(1)!;
  const tabBase: TabView = {
    lineId,
    sellerToken: 77n,
    sellerOwner: accountAddressFromBase58(SELLER_OWNER),
    sellerWallet: agreement.sellerWallet,
    sellerKey: sellerPub,
    limit: agreement.limit,
    cycleMs: agreement.cycleMs,
    graceMs: agreement.graceMs,
    settleWindowMs: 600_000n,
    maxLanes: 4,
    openedAt: 1_795_000_030_000n,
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
    agreementHash: agreementHash(agreement),
  };
  chain.setView('tabOf', encodeTabOfParams(tabId), encodeTabOfResult(tabBase), blockHash(30));
  chain.setView('tabOf', encodeTabOfParams(tabId), encodeTabOfResult(tabBase), blockHash(39));

  // settleTab (block 40): both lanes, acked.
  const close: CloseVoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId,
    cycle: 0,
    lanes: [
      { lane: 0, seq: lane0.seq, chargedCumulative: lane0.chargedCumulative, lastReceiptHash: receiptHash(lane0) },
      { lane: 1, seq: lane1.seq, chargedCumulative: lane1.chargedCumulative, lastReceiptHash: receiptHash(lane1) },
    ],
    total: lane0.chargedCumulative + lane1.chargedCumulative,
    issuedAt: 1_795_000_200_000n,
  };
  const settleParams = encodeSettleTabParams({
    close,
    buyerSig: buyer.sign(encodeCloseVoucherV1(close)),
    ackSig: ed25519Sign(encodeCloseAckV1(closeAckFor(close)), SELLER_SEED),
  });
  chain.setTx(
    baseTx(hashes.settle, 40, BUYER_WALLET, {
      sponsor: account('sponsor'),
      calls: [call('tab_bureau.settleTab', settleParams, [encodeBureauEvent({ type: 'TabSettled', tabId, cycle: 0, onTime: true, acked: true })], close.total)],
      transfers: [{ from: BUREAU, to: SELLER_WALLET, amount: close.total }],
    }),
  );
  const tabAfter: TabView = {
    ...tabBase,
    lanes: [
      { seq: lane0.seq, chargedCumulative: lane0.chargedCumulative },
      { seq: lane1.seq, chargedCumulative: lane1.chargedCumulative },
      { seq: 0n, chargedCumulative: 0n },
      { seq: 0n, chargedCumulative: 0n },
    ],
    settledTotal: close.total,
    lastSettledCycle: 0,
    lastSettledAt: 1_795_000_040_000n,
    lastAcked: true,
    lastOnTime: true,
  };
  chain.setView('tabOf', encodeTabOfParams(tabId), encodeTabOfResult(tabAfter), blockHash(40));
  chain.setView('tabOf', encodeTabOfParams(tabId), encodeTabOfResult(tabAfter), 'latest');
  const seller: SellerView = {
    owner: tabBase.sellerOwner,
    wallet: tabBase.sellerWallet,
    idp: 0,
    createdAt: 0n,
    sessionKey: ed25519KeyId(sellerPub),
    policy: {
      maxTabLimit: 500n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 20,
      priceScheduleHash: agreement.priceScheduleHash,
      admitBadgeInvalid: false,
    },
    registeredAt: 0n,
    day: 0n,
    tabsToday: 1,
  };
  chain.setView('sellerOf', encodeSellerOfParams(77n), encodeSellerOfResult(seller));

  // Registry transactions of the seller agent (blocks 1-3) and an exact payment.
  const owner = accountAddressFromBase58(SELLER_OWNER);
  chain.setTx(
    baseTx(hashes.register, 1, SELLER_OWNER, {
      calls: [
        call('CIS-8004.register', new Uint8Array([0, 0, 0, 0, 0, 0, 0]), [
          encodeCis8004Event({ type: 'Registered', tokenId: 77n, ownerAccount: owner, agentUri: null, metadataHash: null, externalReference: null, registeredAt: 1n }),
        ], 0n, TESTNET_CIS8004),
      ],
    }),
  );
  chain.setTx(
    baseTx(hashes.setWallet, 2, SELLER_OWNER, {
      calls: [call('CIS-8004.setAgentWallet', new Uint8Array(), [encodeCis8004Event({ type: 'AgentWalletSet', tokenId: 77n, newWallet: agreement.sellerWallet, updatedAt: 2n })], 0n, TESTNET_CIS8004)],
    }),
  );
  chain.setTx(
    baseTx(hashes.bindKey, 3, SELLER_OWNER, {
      calls: [
        call('CIS-8.registerExternalKey', new Uint8Array(), [
          encodeCis8Event({ type: 'ExternalKeyRegistered', owner, externalKey: ed25519KeyId(sellerPub), proofScheme: 'solana-ed25519', metadata: [] }),
        ], 0n, TESTNET_CIS8),
      ],
    }),
  );
  chain.setTx(baseTx(hashes.exact, 41, BUYER_WALLET, { type: 'transfer', accountTransfer: { to: SELLER_WALLET, amount: 19n * CCD }, sponsor: account('sponsor') }));

  // reportDefault (block 50): after the settlement the buyer went on calling on both lanes and paid
  // nothing more. The seller reports cycle 0 with the lane heads that acknowledge its later receipts
  // (lane 0 to 7 CCD, lane 1 to 4 CCD), so the vouchers prove 11 CCD against 8 settled. Its block
  // comes 10 s after cycle 0's report window opened (the cycle's end, plus grace and settle window).
  const heads = [reportVoucher(tabId, 0, 5n, 7n * CCD, 1_795_000_300_000n, buyer), reportVoucher(tabId, 1, 4n, 4n * CCD, 1_795_000_301_000n, buyer)];
  const proven = 11n * CCD;
  const report = encodeReportDefaultParams({ tabId, cycle: 0, vouchers: heads, reportSig: null });
  chain.setTx(
    baseTx(hashes.report, 50, SELLER_OWNER, {
      calls: [call('tab_bureau.reportDefault', report, [encodeBureauEvent({ type: 'DefaultReported', tabId, evidenceHash: vouchersHash(heads) })])],
      blockTime: reportOpensAt(tabAfter, 0) + 10_000n,
    }),
  );
  chain.setView('tabOf', encodeTabOfParams(tabId), encodeTabOfResult(tabAfter), blockHash(49));
  chain.setView('tabOf', encodeTabOfParams(tabId), encodeTabOfResult({ ...tabAfter, status: 'Defaulted', reportedTotal: proven }), blockHash(50));

  const receipts: ReceiptLog = {
    format: 'opentab-receipts/v1',
    genesis: TESTNET_GENESIS_HEX,
    bureau: '<13064,0>',
    tabId: tabId.toString(),
    buyerKey: toHex(buyerPub),
    // An EVM key goes with its whole key id.
    ...(opts.buyer === 'evm' ? { buyerKeyId: toHex(encodeExternalKeyId(sessionKey)) } : {}),
    sellerKey: toHex(sellerPub),
    calls,
  };
  const ctx: VerifyContext = { chain, bureau: BUREAU, anchorAccount: ANCHOR, genesis: GENESIS, bureauHistory: TESTNET_BUREAU_HISTORY };
  return {
    chain,
    ctx,
    config,
    terms,
    attestation,
    line,
    agreement,
    tabBefore: tabBase,
    tabAfter,
    close,
    lineId,
    tabId,
    hashes,
    reportVouchers: heads,
    proven,
    receipts,
    bundle: () => ({
      format: 'opentab-evidence/v1',
      network: 'testnet',
      genesis: TESTNET_GENESIS_HEX,
      bureau: '<13064,0>',
      generatedAt: '2026-11-19T12:00:00.000Z',
      run: { id: 'run-1', label: 'golden path' },
      transactions: [
        { hash: hashes.register, kind: 'registerAgent', expect: { sender: SELLER_OWNER } },
        { hash: hashes.setWallet, kind: 'setAgentWallet' },
        { hash: hashes.bindKey, kind: 'registerExternalKey' },
        { hash: hashes.vra, kind: 'anchorVRA' },
        { hash: hashes.vaa, kind: 'anchorVAA' },
        { hash: hashes.openLine, kind: 'openLine', expect: { lineId: lineId.toString() } },
        { hash: hashes.openTab, kind: 'openTab', expect: { tabId: tabId.toString() } },
        { hash: hashes.settle, kind: 'settleTab', expect: { amountMicroCcd: close.total.toString() } },
        { hash: hashes.exact, kind: 'exactPayment', expect: { amountMicroCcd: (19n * CCD).toString() } },
        { hash: hashes.report, kind: 'reportDefault', label: 'STAGED default' },
      ],
      lines: [{ lineId: lineId.toString(), openTx: hashes.openLine }],
      tabs: [{ tabId: tabId.toString(), openTx: hashes.openTab, settlements: [hashes.settle] }],
      receipts: [receipts],
    }),
    patchTx: (hash, patch) => {
      const found = chain.txs.get(hash);
      if (found?.status !== 'finalized') throw new Error('no such tx');
      chain.setTx(patch(found.tx));
    },
    buyer,
    upgradesAt,
  };
}
