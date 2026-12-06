/**
 * A synthetic bundle in the shape of the extended golden-path record
 * (e2e/runs/2026-11-20-golden-path-extended-082242Z.json): an openLine refused on chain with -7316
 * `Flagged` while its owner was flagged, two settlements of a cap line (one without a CloseAck and
 * no CapStepped, one with a CloseAck and CapStepped k = 1) and a DRP-1 anchor with the root the
 * bundle expects. Every key, account and hash is made up; the chain answers come from a FakeNode
 * that holds the same records `opentab verify demo` reads from a node.
 */
import {
  accountAddressFromBase58,
  ascii,
  concatBytes,
  type ContractAddress,
  contractAddress,
  type ConsentAttestationV1,
  ed25519Sign,
  encodeBureauEvent,
  encodeConsentAttestationV1,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOpenLineParams,
  encodeSettleTabParams,
  encodeStanding,
  encodeStandingOfParams,
  encodeTabOfParams,
  encodeTabOfResult,
  fromHex,
  type LineTermsV1,
  SESSION_KEY_NAMESPACE,
  sessionKeyHash,
  sha256,
  type Standing,
  termsHash,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import type { EvidenceBundle } from '@useopentab/cli/bundle';
import { TESTNET_BUREAU_HISTORY, TESTNET_DRP_ANCHOR_ACCOUNTS, type TxRecord } from '@useopentab/cli/browser';
import type { TxDetail } from '../src/api/indexer.js';
import { addressFrom, BUREAU_INDEX, CI_ATTESTOR_PUB, CI_ATTESTOR_SEED, type FakeIndexer, type FakeNode, OWNER, SESSION_PUB, SESSION_SEED, SPONSOR, TESTNET_GENESIS } from './fakes.js';

export const BUREAU: ContractAddress = contractAddress(BUREAU_INDEX, 0n);
export const FLAGGED = -7316;

/** The second agent's wallet (sends the cap line's settlements) and seller 3's wallet. */
export const PROBE_WALLET = addressFrom(6);
export const SELLER3_WALLET = addressFrom(7);

export const REJECTED_OPEN_LINE = '1a'.repeat(32);
export const SETTLE_UNACKED = '2b'.repeat(32);
export const SETTLE_ACKED = '3c'.repeat(32);
export const DRP_ANCHOR = '4d'.repeat(32);
export const DRP_ROOT = toHex(sha256(utf8('synthetic DRP-1 pack root')));
const CCD = 1_000_000n;

export const blockHash = (n: number): string => toHex(sha256(utf8(`block ${n}`)));
export const blockTime = (n: number): bigint => 1_795_000_000_000n + BigInt(n) * 1000n;

/** The cap line (line 1) and the blocks the transactions landed in. */
export const CAP_LINE = 1n;
const REJECT_BLOCK = 300;
const UNACKED_BLOCK = 200;
const ACKED_BLOCK = 250;
const DRP_BLOCK = 320;

function baseTx(hash: string, height: number, sender: string, patch: Partial<TxRecord>): TxRecord {
  return {
    hash,
    blockHash: blockHash(height),
    blockHeight: BigInt(height),
    parentBlock: blockHash(height - 1),
    blockTime: blockTime(height),
    type: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 20n * CCD,
    ok: true,
    rejectReason: null,
    rejectCode: null,
    rejectedCall: null,
    calls: [],
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: null,
    ...patch,
  };
}

/** The first block of the bureau's recorded upgrades here: before every transaction of the run. */
export const UPGRADE_BLOCK = 10;

/**
 * The bureau's upgrades as docs/deployments/testnet.json lists them (TESTNET_BUREAU_HISTORY), one
 * per block from {@link UPGRADE_BLOCK}: the per-block module check places each module by them.
 */
export function bureauUpgrades(): TxRecord[] {
  return TESTNET_BUREAU_HISTORY.runs.slice(1).map((run, i) =>
    baseTx(run.upgradeTx ?? '', UPGRADE_BLOCK + i, OWNER, {
      calls: [{ contract: BUREAU, receiveName: 'tab_bureau.upgrade', amount: 0n, parameter: Uint8Array.from([...fromHex(run.ref, 32), 0]), events: [] }],
    }),
  );
}

/** The module the record says the bureau runs after its last upgrade (every block of the run here). */
export const CURRENT_BUREAU_MODULE = TESTNET_BUREAU_HISTORY.runs.at(-1)?.ref ?? '';

/** The openLine parameter CI_OWNER sent for its second agent (token 1318) with a CI attestation. */
export function openLineParameter(owner = OWNER): Uint8Array {
  const sessionKey = { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: SESSION_PUB };
  const terms: LineTermsV1 = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    buyerToken: 1318n,
    owner: accountAddressFromBase58(owner),
    sessionKeyHash: sessionKeyHash(sessionKey),
    lineLimit: 100n * CCD,
    perSellerMax: 100n * CCD,
    maxCycleMs: 86_400_000n,
    validUntil: blockTime(REJECT_BLOCK) + 30n * 86_400_000n,
    nonce: 7n,
    expiry: blockTime(REJECT_BLOCK) + 600_000n,
  };
  const attestation: ConsentAttestationV1 = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    owner: accountAddressFromBase58(owner),
    termsHash: termsHash(terms),
    vraTx: new Uint8Array(32),
    vaaTx: new Uint8Array(32),
    statementsHash: new Uint8Array(32),
    tier: 0,
    subjectKey: new Uint8Array(32),
    validUntil: blockTime(REJECT_BLOCK) + 3_600_000n,
  };
  return encodeOpenLineParams({
    terms,
    sessionKey,
    attestation,
    attestorKey: CI_ATTESTOR_PUB,
    attestationSig: ed25519Sign(encodeConsentAttestationV1(attestation), CI_ATTESTOR_SEED),
  });
}

export function rejectedOpenLine(patch: Partial<TxRecord> = {}): TxRecord {
  return baseTx(REJECTED_OPEN_LINE, REJECT_BLOCK, OWNER, {
    type: 'failed',
    costMicroCcd: 23_450_249n,
    ok: false,
    rejectReason: 'RejectedReceive',
    rejectCode: FLAGGED,
    rejectedCall: { contract: BUREAU, receiveName: 'tab_bureau.openLine', parameter: openLineParameter() },
    ...patch,
  });
}

function settleParameter(tabId: bigint, acked: boolean): Uint8Array {
  return encodeSettleTabParams({
    close: { genesis: testnetGenesis(), bureau: BUREAU, tabId, cycle: 0, lanes: [], total: 100n * CCD, issuedAt: blockTime(ACKED_BLOCK) },
    buyerSig: ed25519Sign(utf8(`close ${tabId}`), SESSION_SEED),
    ackSig: acked ? ed25519Sign(utf8(`ack ${tabId}`), SESSION_SEED) : null,
  });
}

/** settleTab of tab 13 (no CloseAck, no CapStepped) or tab 14 (CloseAck, CapStepped for line 1, k = 1). */
export function settlement(acked: boolean, stepped: { lineId: bigint; k: number } | null = acked ? { lineId: CAP_LINE, k: 1 } : null): TxRecord {
  const tabId = acked ? 14n : 13n;
  const events = [encodeBureauEvent({ type: 'TabSettled', tabId, cycle: 0, onTime: true, acked })];
  if (stepped !== null) events.push(encodeBureauEvent({ type: 'CapStepped', lineId: stepped.lineId, k: stepped.k }));
  return baseTx(acked ? SETTLE_ACKED : SETTLE_UNACKED, acked ? ACKED_BLOCK : UNACKED_BLOCK, PROBE_WALLET, {
    sponsor: SPONSOR,
    calls: [{ contract: BUREAU, receiveName: 'tab_bureau.settleTab', amount: 100n * CCD, parameter: settleParameter(tabId, acked), events }],
    transfers: [{ from: BUREAU, to: SELLER3_WALLET, amount: 100n * CCD }],
  });
}

/** A pinned DRP-1 anchor account (TESTNET_DRP_ANCHOR_ACCOUNTS: ANCHOR_DRP), the only senders the page accepts. */
export const DRP_SENDER = TESTNET_DRP_ANCHOR_ACCOUNTS[0] as string;

/** The DRP-1 anchor: RegisterData `"OTDRP1" ‖ root` from a pinned DRP-1 anchor account. */
export function drpAnchor(root = DRP_ROOT, sender = DRP_SENDER, prefix = 'OTDRP1'): TxRecord {
  return baseTx(DRP_ANCHOR, DRP_BLOCK, sender, {
    type: 'registerData',
    costMicroCcd: 3_694_521n,
    registeredData: concatBytes(ascii(prefix), fromHex(root, 32)),
  });
}

export function standing(patch: Partial<Standing> = {}): Standing {
  return { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0, ...patch };
}

const ownerKey = () => encodeStandingOfParams({ kind: 'account', account: accountAddressFromBase58(OWNER) });

/** The owner's standing at the block before the refused openLine (flagged unless told otherwise). */
export function setOwnerStandingBeforeRejection(node: FakeNode, s: Standing = standing({ openDefaults: 2, flagUntil: blockTime(REJECT_BLOCK) + 3_600_000n, defaultsTotal: 2 })): void {
  node.setView('standingOf', ownerKey(), encodeStanding(s), blockHash(REJECT_BLOCK - 1));
}

/** tab 14 on line 1, the line's standing key (the owner account) and its k after the acked settlement. */
export function setCapLineViews(node: FakeNode, kAfter = 1): void {
  const at = blockHash(ACKED_BLOCK);
  node.setView(
    'tabOf',
    encodeTabOfParams(14n),
    encodeTabOfResult({
      lineId: CAP_LINE,
      sellerToken: 1317n,
      sellerOwner: accountAddressFromBase58(SPONSOR),
      sellerWallet: accountAddressFromBase58(SELLER3_WALLET),
      sellerKey: new Uint8Array(32).fill(9),
      limit: 100n * CCD,
      cycleMs: 86_400_000n,
      graceMs: 8_640_000n,
      settleWindowMs: 3_600_000n,
      maxLanes: 1,
      openedAt: blockTime(ACKED_BLOCK - 10),
      lanes: [{ seq: 1n, chargedCumulative: 100n * CCD }],
      settledTotal: 100n * CCD,
      lastSettledCycle: 0,
      lastSettledAt: blockTime(ACKED_BLOCK),
      lastAcked: true,
      lastOnTime: true,
      reportedTotal: 0n,
      status: 'Active',
      closeRequestedAt: null,
      curedAt: null,
      agreementHash: new Uint8Array(32).fill(4),
    }),
    at,
  );
  node.setView(
    'lineOf',
    encodeLineOfParams(CAP_LINE),
    encodeLineOfResult({
      buyerToken: 1318n,
      owner: accountAddressFromBase58(OWNER),
      buyerWallet: accountAddressFromBase58(PROBE_WALLET),
      sessionKey: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: SESSION_PUB },
      tier: 0,
      standingKey: { kind: 'account', account: accountAddressFromBase58(OWNER) },
      lineLimit: 100n * CCD,
      perSellerMax: 100n * CCD,
      maxCycleMs: 86_400_000n,
      validUntil: blockTime(ACKED_BLOCK) + 30n * 86_400_000n,
      openTotal: 100n * CCD,
      ci: true,
      status: 'Active',
      steppedBy: [accountAddressFromBase58(SPONSOR)],
      openTabs: [14n],
      termsHash: new Uint8Array(32).fill(5),
      openedAt: blockTime(ACKED_BLOCK - 20),
    }),
    at,
  );
  node.setView('standingOf', ownerKey(), encodeStanding(standing({ k: kAfter, onTimeCycles: 2 })), at);
}

/** The node as the extended run left it: all four transactions and the views their checks read. */
export function extendedNode(node: FakeNode): FakeNode {
  for (const tx of bureauUpgrades()) node.setTx(tx);
  node.setTx(rejectedOpenLine());
  node.setTx(settlement(false));
  node.setTx(settlement(true));
  node.setTx(drpAnchor());
  setOwnerStandingBeforeRejection(node);
  setCapLineViews(node);
  return node;
}

/** What the indexer decodes from the three transactions that succeeded (it has no reject codes). */
export function extendedIndexer(indexer: FakeIndexer): void {
  const detail = (hash: string, sender: string, events: TxDetail['events'], transfers: TxDetail['transfers']): TxDetail => ({
    hash,
    blockHeight: '200',
    at: '2026-11-20T08:30:00Z',
    sender,
    sponsor: SPONSOR,
    costMicroCcd: '20000000',
    costEurMicro: null,
    events,
    transfers,
  });
  const paid = [{ from: '<13064,0>', to: SELLER3_WALLET, amountMicroCcd: '100000000' }];
  indexer.txs.set(SETTLE_UNACKED, detail(SETTLE_UNACKED, PROBE_WALLET, [{ contract: '<13064,0>', kind: 'TabSettled', data: { tabId: '13', cycle: '0', onTime: 'true', acked: 'false' } }], paid));
  indexer.txs.set(
    SETTLE_ACKED,
    detail(
      SETTLE_ACKED,
      PROBE_WALLET,
      [
        { contract: '<13064,0>', kind: 'TabSettled', data: { tabId: '14', cycle: '0', onTime: 'true', acked: 'true' } },
        { contract: '<13064,0>', kind: 'CapStepped', data: { lineId: '1', k: '1' } },
      ],
      paid,
    ),
  );
  indexer.txs.set(DRP_ANCHOR, detail(DRP_ANCHOR, DRP_SENDER, [], []));
}

/** The bundle: the four entries with the extended record's kinds, labels and `expect` fields. */
export function extendedBundle(): EvidenceBundle {
  return {
    format: 'opentab-evidence/v1',
    network: 'testnet',
    genesis: TESTNET_GENESIS,
    bureau: `<${BUREAU_INDEX},0>`,
    generatedAt: '2026-11-20T08:39:07.648Z',
    run: { id: '2026-11-20-golden-path-extended-082242Z', label: 'CI golden path with optional legs rejected-open-line, cap-step, drp on testnet (CI-flagged lines and agents)', ci: true },
    transactions: [
      {
        hash: SETTLE_UNACKED,
        kind: 'settleTab',
        label: 'settleTab 13 cycle 0: 100.000000 CCD to seller 3 wallet, OnTime, not acked: no CapStepped',
        expect: { sender: PROBE_WALLET, tabId: '13', amountMicroCcd: '100000000', capStepped: false },
      },
      {
        hash: SETTLE_ACKED,
        kind: 'settleTab',
        label: 'settleTab 14 cycle 0: 100.000000 CCD to seller 3 wallet, OnTime, acked: CapStepped k = 1',
        expect: { sender: PROBE_WALLET, tabId: '14', amountMicroCcd: '100000000', capStepped: true },
      },
      {
        hash: REJECTED_OPEN_LINE,
        kind: 'openLine',
        label: 'openLine for CI_OWNER’s second agent 1318 while CI_OWNER is flagged: rejected on chain with Flagged (-7316)',
        expect: { sender: OWNER, rejectCode: FLAGGED },
      },
      {
        hash: DRP_ANCHOR,
        kind: 'anchorDRP',
        label: 'DRP-1 anchor: RegisterData "OTDRP1" ‖ root of seller 1’s CI pack (2 owner accounts)',
        expect: { sender: DRP_SENDER, drpRoot: DRP_ROOT },
      },
    ],
    lines: [],
    tabs: [],
    receipts: [],
  };
}
