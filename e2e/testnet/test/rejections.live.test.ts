/**
 * LIVE, read-only (milestone M4): dry-runs of `tab_bureau` <13064,0> entrypoints that must reject,
 * asserting the exact reject codes that contracts/tab_bureau/src/errors.rs assigns.
 *
 * Every call is a gRPC `invokeContract` (InvokeInstance): it runs the contract on the node against
 * the state of one block and commits nothing. Nothing is signed with an account key and nothing is
 * sent. The parameters are built with @opentab/codec from public data only:
 * docs/deployments/testnet-ci.json (line 0, sellers 1311 and 1312, agent 1307) and the public
 * transactions of the CI run record 2026-11-20-golden-path-003024Z, the first run on the
 * verifiable build (1d75944d…0ab0 since 26 Nov 2026; 0e9c4127…1229, the same code without a source link, before). Where a check needs an ed25519 signature, the test signs with a
 * throwaway key it generates (never one on an allow-list), or replays a signature already public
 * on chain.
 *
 * When this test was written (20 Nov 2026) every tab on chain was Closed and no standing key was
 * flagged, so the checks that need an Active tab or a flagged owner run at the blocks of that run
 * where the tab was Active or the owner flagged (the node answers InvokeInstance at any block; the
 * instance ran the current module at all of them). The rest run at the last finalized block when
 * the test starts; they assume line 0 is still Active, tab 10 still Closed and the owner not
 * flagged.
 *
 * Skipped unless LIVE=1:  pnpm --dir e2e/testnet test:live
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import {
  accountAddressFromBase58,
  ConsentAttestationV1Codec,
  contractAddress,
  contractAddressEqual,
  decodeOpenTabParams,
  decodeSpendDecision,
  decodeTabOfResult,
  ed25519PublicKey,
  ed25519Sign,
  encodeCheckSpendParams,
  encodeClearFlagParams,
  encodeCloseTabParams,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodeRegisterSellerParams,
  encodeReportDefaultParams,
  encodeTabOfParams,
  type ExternalKeyId,
  fromHex,
  KEY_TYPE_ED25519,
  type LineTermsV1,
  type SellerPolicy,
  SESSION_KEY_NAMESPACE,
  sessionKeyHash,
  type SignedVoucher,
  type SpendDecision,
  type TabAgreementV1,
  type TabView,
  termsHash,
  testnetGenesis,
  toHex,
  zeroHash,
} from '@opentab/codec';
import { GrpcVerifyChain, type TxRecord } from '@useopentab/cli';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, BUREAU } from '../src/config.js';
import { assertTestnetGenesis, testnetNode } from '../src/grpc.js';

const LIVE = process.env.LIVE === '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUN_ID = '2026-11-20-golden-path-003024Z';
const MINUTE = 60_000n;
const DAY = 86_400_000n;

// ------------------------------------------------------------------ inputs

/** Reject codes exactly as contracts/tab_bureau/src/errors.rs assigns them (`Error::X => -73NN`). */
function errorsRs(): ReadonlyMap<string, number> {
  const src = readFileSync(path.join(ROOT, 'contracts/tab_bureau/src/errors.rs'), 'utf8');
  const codes = new Map<string, number>();
  for (const m of src.matchAll(/Error::(\w+) => (-73\d\d),/g)) codes.set(m[1] as string, Number(m[2]));
  return codes;
}
const CODES = errorsRs();
function code(name: string): number {
  const c = CODES.get(name);
  if (c === undefined) throw new Error(`errors.rs has no Error::${name}`);
  return c;
}

interface CiDeployment {
  sellers: { tokenId: string; owner: string; agentWallet: string; sessionKey: { publicKey: string } }[];
  line: { lineId: string; buyerToken: string; owner: string; sessionPublicKey: string };
}
const CI = JSON.parse(readFileSync(path.join(ROOT, 'docs/deployments/testnet-ci.json'), 'utf8')) as CiDeployment;

interface RunRecord {
  transactions: { hash: string; kind: string; expect?: { tabId?: string } }[];
}
const RUN = JSON.parse(readFileSync(path.join(ROOT, `e2e/runs/${RUN_ID}.json`), 'utf8')) as RunRecord;
function runTx(kind: string, tabId: string): string {
  const tx = RUN.transactions.find((t) => t.kind === kind && t.expect?.tabId === tabId);
  if (!tx) throw new Error(`${RUN_ID} has no ${kind} for tab ${tabId}`);
  return tx.hash;
}

const SELLER1 = CI.sellers[0] as CiDeployment['sellers'][number];
const LINE_ID = BigInt(CI.line.lineId);
const BUYER_TOKEN = BigInt(CI.line.buyerToken);
const CI_OWNER = CI.line.owner;
const CI_WALLET = ACCOUNTS.CI_WALLET;
const SESSION_KEY: ExternalKeyId = {
  namespace: SESSION_KEY_NAMESPACE,
  keyType: KEY_TYPE_ED25519,
  publicKey: fromHex(CI.line.sessionPublicKey, 32),
};
const SELLER1_KEY: ExternalKeyId = {
  namespace: SESSION_KEY_NAMESPACE,
  keyType: KEY_TYPE_ED25519,
  publicKey: fromHex(SELLER1.sessionKey.publicKey, 32),
};
/** A throwaway ed25519 seed for this process only (on no allow-list, never stored or printed). */
const THROWAWAY = crypto.getRandomValues(new Uint8Array(32));
const JUNK_SIG = new Uint8Array(64);

function randomNonce(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return b.reduce((acc, x) => (acc << 8n) | BigInt(x), 0n);
}

// ------------------------------------------------------------ dry runs

type Outcome =
  | { readonly tag: 'success'; readonly returnValue: Uint8Array | null; readonly energy: bigint }
  | { readonly tag: 'reject'; readonly code: number; readonly energy: bigint }
  | { readonly tag: 'failure'; readonly reason: string; readonly energy: bigint };

interface At {
  /** Block hash whose end state the call runs against. */
  readonly block: string;
  /** Short label for the results table. */
  readonly label: string;
}

interface Row {
  readonly name: string;
  readonly at: string;
  readonly entrypoint: string;
  readonly expected: string;
  readonly got: string;
}
const rows: Row[] = [];

let node: ConcordiumGRPCNodeClient;
let verify: GrpcVerifyChain;

async function dryRun(entrypoint: string, parameter: Uint8Array, at: At, opts: { invoker?: string; amount?: bigint } = {}): Promise<Outcome> {
  const res = await node.invokeContract(
    {
      contract: SdkContractAddress.create(BUREAU.index, BUREAU.subindex),
      method: ReceiveName.fromString(`tab_bureau.${entrypoint}`),
      parameter: Parameter.fromHexString(toHex(parameter)),
      amount: CcdAmount.fromMicroCcd(opts.amount ?? 0n),
      energy: Energy.create(500_000n),
      ...(opts.invoker === undefined ? {} : { invoker: AccountAddress.fromBase58(opts.invoker) }),
    },
    BlockHash.fromHexString(at.block),
  );
  const energy = res.usedEnergy.value;
  if (res.tag === 'success') {
    return { tag: 'success', energy, returnValue: res.returnValue === undefined ? null : Uint8Array.from(ReturnValue.toBuffer(res.returnValue)) };
  }
  const reason = res.reason;
  if (isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive) return { tag: 'reject', code: reason.rejectReason, energy };
  return { tag: 'failure', energy, reason: isKnown(reason) ? reason.tag : 'unknown' };
}

function describeOutcome(o: Outcome): string {
  if (o.tag === 'reject') return `${o.code} ${[...CODES].find(([, c]) => c === o.code)?.[0] ?? '?'}`;
  if (o.tag === 'success') return 'success';
  return `failure ${o.reason}`;
}

/** Dry-runs `entrypoint` and expects the bureau to reject with `Error::<name>`. */
async function expectReject(
  name: string,
  errorName: string,
  entrypoint: string,
  parameter: Uint8Array,
  at: At,
  opts: { invoker?: string; amount?: bigint } = {},
): Promise<void> {
  const out = await dryRun(entrypoint, parameter, at, opts);
  const expected = `${code(errorName)} ${errorName}`;
  rows.push({ name, at: at.label, entrypoint, expected, got: describeOutcome(out) });
  expect(describeOutcome(out), name).toBe(expected);
}

async function spend(tabId: bigint, amountAfter: bigint, at: At): Promise<SpendDecision> {
  const out = await dryRun('check_spend', encodeCheckSpendParams({ tabId, amountAfter }), at);
  if (out.tag !== 'success' || out.returnValue === null) throw new Error(`check_spend failed: ${describeOutcome(out)}`);
  return decodeSpendDecision(out.returnValue);
}

async function expectSpend(name: string, tabId: bigint, amountAfter: bigint, at: At, expected: string): Promise<void> {
  const d = await spend(tabId, amountAfter, at);
  const got = d.go ? 'Go' : `NoGo(${d.code} ${d.reason})`;
  rows.push({ name, at: at.label, entrypoint: 'check_spend', expected, got });
  expect(got, name).toBe(expected);
}

async function tabAt(tabId: bigint, at: At): Promise<TabView> {
  const out = await dryRun('tabOf', encodeTabOfParams(tabId), at);
  if (out.tag !== 'success' || out.returnValue === null) throw new Error(`tabOf ${tabId} failed: ${describeOutcome(out)}`);
  const tab = decodeTabOfResult(out.returnValue);
  if (tab === null) throw new Error(`tab ${tabId} does not exist at ${at.label}`);
  return tab;
}

async function tx(hash: string): Promise<TxRecord> {
  const found = await verify.transaction(hash);
  if (found.status !== 'finalized') throw new Error(`transaction ${hash} is ${found.status}`);
  return found.tx;
}

/** The parameter and amount of the bureau call of a recorded transaction (the outermost call). */
function bureauCall(record: TxRecord, entrypoint: string): { parameter: Uint8Array; amount: bigint } {
  const calls = record.calls.filter((c) => contractAddressEqual(c.contract, BUREAU) && c.receiveName === `tab_bureau.${entrypoint}`);
  const call = calls.at(-1);
  if (!call) throw new Error(`${record.hash} has no tab_bureau.${entrypoint} call`);
  return { parameter: call.parameter, amount: call.amount };
}

// ----------------------------------------------------------- parameters

function lineTerms(nowMs: bigint, overrides: Partial<LineTermsV1> = {}): LineTermsV1 {
  return {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    buyerToken: BUYER_TOKEN,
    owner: accountAddressFromBase58(CI_OWNER),
    sessionKeyHash: sessionKeyHash(SESSION_KEY),
    lineLimit: 1_000_000n,
    perSellerMax: 500_000n,
    maxCycleMs: DAY,
    validUntil: nowMs + 7n * DAY,
    nonce: randomNonce(),
    expiry: nowMs + 15n * MINUTE,
    ...overrides,
  };
}

/** openLine with a T0 attestation signed by the throwaway key (not an allow-listed attestor). */
function openLineParams(terms: LineTermsV1, nowMs: bigint): Uint8Array {
  const attestation = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    owner: terms.owner,
    termsHash: termsHash(terms),
    vraTx: zeroHash(),
    vaaTx: zeroHash(),
    statementsHash: zeroHash(),
    tier: 0,
    subjectKey: zeroHash(),
    validUntil: nowMs + 15n * MINUTE,
  };
  return encodeOpenLineParams({
    terms,
    sessionKey: SESSION_KEY,
    attestation,
    attestorKey: ed25519PublicKey(THROWAWAY),
    attestationSig: ed25519Sign(ConsentAttestationV1Codec.encode(attestation), THROWAWAY),
  });
}

/** openTab on line 0 with seller 1 and all-zero signatures. */
function openTabParams(nowMs: bigint, lineId = LINE_ID): Uint8Array {
  const agreement: TabAgreementV1 = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    lineId,
    sellerToken: BigInt(SELLER1.tokenId),
    sellerWallet: accountAddressFromBase58(SELLER1.agentWallet),
    limit: 1_000_000n,
    cycleMs: 60n * MINUTE,
    graceMs: MINUTE,
    maxLanes: 1,
    priceScheduleHash: zeroHash(),
    termsHash: zeroHash(),
    handshakeHash: zeroHash(),
    nonce: randomNonce(),
    expiry: nowMs + 10n * MINUTE,
  };
  return encodeOpenTabParams({ agreement, buyerSig: JUNK_SIG, sellerSig: JUNK_SIG });
}

function policy(overrides: Partial<SellerPolicy> = {}): SellerPolicy {
  return {
    maxTabLimit: 5_000_000n,
    minBuyerTier: 0,
    minBuyerK: 0,
    minCycleMs: MINUTE,
    maxCycleMs: 7n * DAY,
    maxNewTabsPerDay: 200,
    priceScheduleHash: zeroHash(),
    admitBadgeInvalid: false,
    ...overrides,
  };
}

/** A voucher for `tabId` with an all-zero signature (rejected before its signature is checked). */
function junkVoucher(tabId: bigint, lane: number, issuedAt: bigint): SignedVoucher {
  return {
    voucher: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      tabId,
      lane,
      seq: 1n,
      ackedCumulative: 1_000n,
      maxPrice: 1_000n,
      requestHash: zeroHash(),
      prevReceiptHash: zeroHash(),
      issuedAt,
    },
    sig: JUNK_SIG,
  };
}

// ---------------------------------------------------------------- tests

describe.skipIf(!LIVE)(`tab_bureau <13064,0> rejection dry-runs (LIVE, read-only)`, { timeout: 300_000 }, () => {
  let latest: At & { readonly timeMs: bigint };

  beforeAll(async () => {
    node = testnetNode({ timeoutMs: 30_000 });
    verify = new GrpcVerifyChain(node, BUREAU);
    await assertTestnetGenesis(node);
    const status = await node.getConsensusStatus();
    const info = await node.getBlockInfo(status.lastFinalizedBlock);
    latest = {
      block: BlockHash.toHexString(status.lastFinalizedBlock),
      label: `last finalized ${info.blockHeight}`,
      timeMs: BigInt(info.blockSlotTime.getTime()),
    };
    expect(CODES.size).toBe(36);
  }, 120_000);

  afterAll(() => {
    if (rows.length === 0) return;
    console.log(
      ['| Dry-run | Block | Entrypoint | Expected | Got |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.name} | ${r.at} | \`${r.entrypoint}\` | ${r.expected} | ${r.got} |`)].join('\n'),
    );
    if (latest) console.log(`latest block: ${latest.block} (${latest.label})`);
  });

  it('at the last finalized block: owner, attestor, expiry, domain, key, agent, parameter and amount checks', async () => {
    const now = latest.timeMs;
    await expectReject('wrong owner: openLine sent by the agent wallet, not the agent owner', 'NotAgentOwner', 'openLine', openLineParams(lineTerms(now), now), latest, { invoker: CI_WALLET });
    await expectReject('wrong owner: registerSeller of 1311 sent by an account that does not own it', 'NotAgentOwner', 'registerSeller', encodeRegisterSellerParams({ sellerToken: BigInt(SELLER1.tokenId), sessionKey: SELLER1_KEY, policy: policy() }), latest, { invoker: CI_WALLET });
    await expectReject('unknown attestor: openLine by the owner, attestation signed by a key on no allow-list', 'UnknownAttestor', 'openLine', openLineParams(lineTerms(now), now), latest, { invoker: CI_OWNER });
    await expectReject('expired message: openLine terms whose expiry has passed', 'Expired', 'openLine', openLineParams(lineTerms(now, { expiry: now - 1n }), now), latest, { invoker: CI_OWNER });
    await expectReject('wrong domain: openLine terms for another bureau address', 'WrongDomain', 'openLine', openLineParams(lineTerms(now, { bureau: contractAddress(BUREAU.index, 1n) }), now), latest, { invoker: CI_OWNER });
    await expectReject('session key hash does not match the pinned key', 'KeyNotBound', 'openLine', openLineParams(lineTerms(now, { sessionKeyHash: zeroHash() }), now), latest, { invoker: CI_OWNER });
    await expectReject('openLine for an agent token that does not exist', 'AgentNotActive', 'openLine', openLineParams(lineTerms(now, { buyerToken: 1n << 62n }), now), latest, { invoker: CI_OWNER });
    await expectReject('invalid seller policy (min_cycle_ms = 0) from the seller owner', 'SellerPolicy', 'registerSeller', encodeRegisterSellerParams({ sellerToken: BigInt(SELLER1.tokenId), sessionKey: SELLER1_KEY, policy: policy({ minCycleMs: 0n }) }), latest, { invoker: SELLER1.owner });
    await expectReject('openTab on line 0 with signatures that do not verify', 'BadSignature', 'openTab', openTabParams(now), latest, { invoker: CI_WALLET });
    await expectReject('openTab on a line that does not exist', 'NotFound', 'openTab', openTabParams(now, 1n << 40n), latest, { invoker: CI_WALLET });
    await expectReject('closeTab of a Closed tab (10) by its seller wallet', 'TabNotActive', 'closeTab', encodeCloseTabParams(10n), latest, { invoker: SELLER1.agentWallet });
    await expectReject('closeTab of a tab that does not exist', 'NotFound', 'closeTab', encodeCloseTabParams(1n << 40n), latest, { invoker: CI_WALLET });
    await expectReject('CCD attached to closeTab', 'NonZeroAmount', 'closeTab', encodeCloseTabParams(10n), latest, { invoker: CI_WALLET, amount: 1n });
    await expectReject('closeTab parameter with a trailing byte', 'ParseParams', 'closeTab', Uint8Array.from([...encodeCloseTabParams(10n), 0]), latest, { invoker: CI_WALLET });
    await expectReject('clearFlag sent by an account that is not the admin', 'Unauthorized', 'clearFlag', encodeClearFlagParams({ key: { kind: 'account', account: accountAddressFromBase58(CI_OWNER) }, evidenceHash: zeroHash() }), latest, { invoker: CI_WALLET });
  });

  it('replayed line terms are refused at the last finalized block (by their expiry first)', async () => {
    const lineTx = await tx(RUN.transactions.find((t) => t.kind === 'openLine')?.hash ?? '');
    const { parameter } = bureauCall(lineTx, 'openLine');
    await expectReject('replayed nonce: line 0 openLine parameter (public, 19 Nov) sent again', 'Expired', 'openLine', parameter, latest, { invoker: CI_OWNER });
  });

  it('while tab 10 was Active (end of its openTab block): replay, over limit, early report', async () => {
    const openA = await tx(runTx('openTab', '10'));
    const at: At = { block: openA.blockHash, label: `openTab 10 (height ${openA.blockHeight})` };
    const tab = await tabAt(10n, at);
    expect(tab.status).toBe('Active');
    const { parameter } = bureauCall(openA, 'openTab');
    expect(decodeOpenTabParams(parameter).agreement.expiry).toBeGreaterThan(openA.blockTime);
    await expectReject('replayed nonce: the same signed TabAgreementV1 sent again before its expiry', 'Replay', 'openTab', parameter, at, { invoker: CI_WALLET });
    await expectSpend('over limit: check_spend at settled_total + limit + 1', 10n, tab.settledTotal + tab.limit + 1n, at, 'NoGo(9 OverLimit)');
    await expectSpend('within limit: check_spend at settled_total + limit', 10n, tab.settledTotal + tab.limit, at, 'Go');
    await expectReject('early reportDefault: cycle 0 before its report window opens', 'TooEarly', 'reportDefault', encodeReportDefaultParams({ tabId: 10n, cycle: 0, vouchers: [], reportSig: null }), at, { invoker: SELLER1.agentWallet });
  });

  it('just before the settlement of tab 10: the attached amount must be the amount due', async () => {
    const settleA = await tx(runTx('settleTab', '10'));
    const at: At = { block: settleA.parentBlock, label: `before settleTab 10 (height ${settleA.blockHeight - 1n})` };
    const { parameter, amount } = bureauCall(settleA, 'settleTab');
    expect(amount).toBeGreaterThan(0n);
    await expectReject('attached amount = amount due + 1 µCCD (the real signed close)', 'AmountMismatch', 'settleTab', parameter, at, { invoker: CI_WALLET, amount: amount + 1n });
    await expectReject('attached amount = amount due - 1 µCCD (the real signed close)', 'AmountMismatch', 'settleTab', parameter, at, { invoker: CI_WALLET, amount: amount - 1n });
    const exact = await dryRun('settleTab', parameter, at, { invoker: CI_WALLET, amount });
    rows.push({ name: 'control: the same close with exactly the amount due', at: at.label, entrypoint: 'settleTab', expected: 'success', got: describeOutcome(exact) });
    expect(describeOutcome(exact)).toBe('success');
    const after: At = { block: settleA.blockHash, label: `settleTab 10 (height ${settleA.blockHeight})` };
    await expectReject('replayed settlement: the same close again after it settled (nothing due)', 'AmountMismatch', 'settleTab', parameter, after, { invoker: CI_WALLET, amount });
  });

  it('while the owner was flagged (end of the reportDefault block of tab 11)', async () => {
    const report = await tx(runTx('reportDefault', '11'));
    const at: At = { block: report.blockHash, label: `reportDefault 11 (height ${report.blockHeight})` };
    const tab = await tabAt(11n, at);
    expect(tab.status).toBe('Defaulted');
    await expectReject('flagged standing: openTab on line 0 while its owner is flagged', 'Flagged', 'openTab', openTabParams(report.blockTime), at, { invoker: CI_WALLET });
    await expectSpend('flagged standing: check_spend of the owner\'s other tab (10)', 10n, 1n, at, 'NoGo(4 OwnerDefaulted)');
    await expectSpend('check_spend of the Defaulted tab (11)', 11n, 1n, at, 'NoGo(1 TabNotActive)');
    const cycleEnd = tab.openedAt + tab.cycleMs;
    const seller = { invoker: SELLER1.agentWallet };
    const reportOf = (vouchers: SignedVoucher[]) => encodeReportDefaultParams({ tabId: 11n, cycle: 0, vouchers, reportSig: null });
    await expectReject('report with no new evidence (no vouchers)', 'NoDebt', 'reportDefault', reportOf([]), at, seller);
    await expectReject('voucher issued after the reported cycle', 'CycleOutOfRange', 'reportDefault', reportOf([junkVoucher(11n, 0, cycleEnd + 1n)]), at, seller);
    await expectReject('voucher on a lane the tab does not have', 'LaneOutOfRange', 'reportDefault', reportOf([junkVoucher(11n, tab.maxLanes, cycleEnd)]), at, seller);
    await expectReject('voucher of another tab', 'WrongDomain', 'reportDefault', reportOf([junkVoucher(10n, 0, cycleEnd)]), at, seller);
    await expectReject('voucher whose signature does not verify', 'BadSignature', 'reportDefault', reportOf([junkVoucher(11n, 0, cycleEnd)]), at, seller);
    await expectReject('report sent by an account that is not the seller, without a ReportV1 signature', 'Unauthorized', 'reportDefault', reportOf([]), at, { invoker: CI_WALLET });
  });
});
