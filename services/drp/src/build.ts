/**
 * Builds a DRP-1 pack from public chain data only:
 *
 * 1. the claimant seller (`sellerOf`);
 * 2. each tab (`tabOf`), which must be the claimant's, and its line (`lineOf`);
 * 3. each `DefaultReported` transaction the case names: finalized, logged by the bureau, naming
 *    that tab;
 * 4. each line owner's credentials (`getAccountInfo`: credential ids, identity provider, policy
 *    dates, revocation threshold and the anonymity revokers' encrypted `IdCredPub` shares);
 * 5. each buyer agent's current registry record (`agentOf`).
 *
 * The output is deterministic: the same case, chain state, key and clock give the same bytes.
 */
import {
  accountAddressToBase58,
  type ContractAddress,
  formatContractAddress,
  jcs,
  type LineView,
  type StandingKey,
  type TabView,
  TESTNET_CAIP2,
  toHex,
} from '@opentab/codec';
import type { AccountEvidence } from '@opentab/registry';
import { anchorPayload } from './anchor.js';
import type { NormalizedCase } from './case.js';
import { DEFAULT_PATTERN_MIN_ACCOUNTS, DRP_FORMAT, PURPOSE } from './constants.js';
import { DrpError } from './errors.js';
import { legalChecklist, readyForAuthority } from './legal.js';
import { assertPackKey, commitBody } from './merkle.js';
import { type DefaultEntry, type DrpPack, DrpPackSchema, type PackBody, type Pattern, type ReportEntry, type Subject } from './pack.js';
import type { DrpChain } from './ports.js';

export interface BuildOptions {
  readonly chain: DrpChain;
  /** 32-byte pack key (salt of every leaf). */
  readonly key: Uint8Array;
  readonly bureau: ContractAddress;
  /** CAIP-2 network id; default testnet. */
  readonly network?: string;
  readonly now?: () => number;
  /** Distinct owner accounts that make a pattern; at least 2 (the default). */
  readonly patternMinAccounts?: number;
  /**
   * The pack's `purpose` statement; default {@link PURPOSE}, DRP-1's fixed wording. Only a
   * synthetic test fixture states another one (it is not chain data, so PURPOSE would be false).
   */
  readonly purpose?: string;
}

export interface BuiltPack {
  readonly pack: DrpPack;
  /** RFC 8785 bytes of `pack`. */
  readonly bytes: Uint8Array;
  readonly root: string;
}

const iso = (ms: bigint | number): string => new Date(Number(ms)).toISOString();
const byDecimal = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `account:<base58>` or `subject:<hex>`. */
export function standingKeyText(key: StandingKey): string {
  return key.kind === 'account' ? `account:${accountAddressToBase58(key.account)}` : `subject:${toHex(key.subjectKey)}`;
}

/** Runs a chain read; any failure becomes `chain_unavailable` without its (possibly personal) message. */
async function read<T>(what: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof DrpError) throw e;
    throw new DrpError('chain_unavailable', `could not read ${what} from the chain`, { cause: e });
  }
}

interface TabFacts {
  readonly tabId: bigint;
  readonly tab: TabView;
  readonly line: LineView;
  readonly owner: string;
  readonly reports: ReportEntry[];
}

async function tabFacts(opts: BuildOptions, c: NormalizedCase): Promise<TabFacts[]> {
  const byTab = new Map<bigint, string[]>();
  for (const d of c.defaults) byTab.set(d.tabId, [...(byTab.get(d.tabId) ?? []), d.reportTx]);
  const out: TabFacts[] = [];
  for (const [tabId, txs] of byTab) {
    const tab = await read('a tab', () => opts.chain.tabOf(tabId));
    if (tab === null) throw new DrpError('unknown_tab', `tab ${tabId} does not exist`);
    if (tab.sellerToken !== c.claimantSellerToken) throw new DrpError('not_claimant_tab', `tab ${tabId} belongs to another seller`);
    const line = await read('a line', () => opts.chain.lineOf(tab.lineId));
    if (line === null) throw new DrpError('unknown_line', `the line of tab ${tabId} does not exist`);
    const reports: ReportEntry[] = [];
    for (const txHash of txs) {
      const tx = await read('a transaction', () => opts.chain.bureauTx(txHash));
      const event = tx?.events.find((e) => e.type === 'DefaultReported' && e.tabId === tabId);
      if (tx === null || event === undefined || event.type !== 'DefaultReported') {
        throw new DrpError('report_not_found', `a listed transaction is not a finalized DefaultReported for tab ${tabId}`);
      }
      reports.push({
        txHash,
        blockHash: tx.blockHash,
        blockHeight: tx.blockHeight.toString(),
        at: iso(tx.at),
        evidenceHash: toHex(event.evidenceHash),
      });
    }
    reports.sort((a, b) => byDecimal(a.blockHeight, b.blockHeight) || byText(a.txHash, b.txHash));
    out.push({ tabId, tab, line, owner: accountAddressToBase58(line.owner), reports });
  }
  return out.sort((a, b) => (a.tabId < b.tabId ? -1 : 1));
}

/**
 * What is still owed under a standing default. Only a Defaulted tab owes anything: a default the
 * admin resolved after review (`resolveDefault`) is Active again with its reported total unpaid,
 * and a tab closed after that is Closed. Neither is a default any more, so both count 0.
 */
export function unpaidMicroCcd(tab: Pick<TabView, 'status' | 'reportedTotal' | 'settledTotal'>): bigint {
  return tab.status === 'Defaulted' && tab.reportedTotal > tab.settledTotal ? tab.reportedTotal - tab.settledTotal : 0n;
}

function defaultEntry(f: TabFacts): DefaultEntry {
  const { tab, line } = f;
  const unpaid = unpaidMicroCcd(tab);
  return {
    tabId: f.tabId.toString(),
    lineId: tab.lineId.toString(),
    buyerToken: line.buyerToken.toString(),
    owner: f.owner,
    standingKey: standingKeyText(line.standingKey),
    tier: line.tier,
    ci: line.ci,
    status: tab.status,
    limit: tab.limit.toString(),
    settledTotal: tab.settledTotal.toString(),
    reportedTotal: tab.reportedTotal.toString(),
    unpaid: unpaid.toString(),
    openedAt: iso(tab.openedAt),
    cycleMs: tab.cycleMs.toString(),
    graceMs: tab.graceMs.toString(),
    agreementHash: toHex(tab.agreementHash),
    termsHash: toHex(line.termsHash),
    reports: f.reports,
  };
}

function credentials(evidence: AccountEvidence): Subject['credentials'] {
  return evidence.credentials.map((c) => ({
    index: c.index,
    type: c.type,
    credId: c.credId,
    ipIdentity: c.ipIdentity,
    policy: { createdAt: c.policy.createdAt, validTo: c.policy.validTo },
    revocationThreshold: c.revocationThreshold,
    arData: c.arData.map((a) => ({ arIdentity: a.arIdentity, encIdCredPubShare: a.encIdCredPubShare })),
  }));
}

async function subjects(opts: BuildOptions, facts: readonly TabFacts[]): Promise<Subject[]> {
  const owners = [...new Set(facts.map((f) => f.owner))].sort(byText);
  const out: Subject[] = [];
  for (const owner of owners) {
    const mine = facts.filter((f) => f.owner === owner);
    const evidence = await read('account credentials', () => opts.chain.accountEvidence(owner));
    const tokens = [...new Set(mine.map((f) => f.line.buyerToken.toString()))].sort(byDecimal);
    const agents: Subject['agents'] = [];
    for (const token of tokens) {
      const agent = await read('an agent record', () => opts.chain.agentOf(BigInt(token)));
      agents.push({ token, status: agent?.status ?? null, currentOwner: agent?.owner ?? null });
    }
    out.push({
      owner,
      accountIndex: evidence.accountIndex.toString(),
      isInitialAccount: evidence.isInitialAccount,
      credentials: credentials(evidence),
      lines: [...new Set(mine.map((f) => f.tab.lineId.toString()))].sort(byDecimal),
      agents,
    });
  }
  return out;
}

function pattern(defaults: readonly DefaultEntry[], subjectList: readonly Subject[]): Pattern {
  const unpaid = defaults.filter((d) => BigInt(d.unpaid) > 0n);
  const ownersByKey = new Map<string, Set<string>>();
  for (const d of unpaid) ownersByKey.set(d.standingKey, (ownersByKey.get(d.standingKey) ?? new Set()).add(d.owner));
  const times = defaults.flatMap((d) => d.reports.map((r) => r.at)).sort(byText);
  return {
    defaultedTabs: unpaid.length,
    ownerAccounts: new Set(unpaid.map((d) => d.owner)).size,
    standingKeys: ownersByKey.size,
    sharedStandingKeys: [...ownersByKey].filter(([, owners]) => owners.size > 1).map(([key]) => key).sort(byText),
    identityProviders: [...new Set(subjectList.flatMap((s) => s.credentials.map((c) => c.ipIdentity)))].sort((a, b) => a - b),
    unpaidMicroCcd: unpaid.reduce((sum, d) => sum + BigInt(d.unpaid), 0n).toString(),
    firstReportAt: times[0] as string,
    lastReportAt: times[times.length - 1] as string,
  };
}

/**
 * Builds the pack for a parsed case. Throws {@link DrpError}: `unknown_seller`, `unknown_tab`,
 * `not_claimant_tab`, `unknown_line`, `report_not_found`, `chain_unavailable`, `invalid_key`.
 */
export async function buildPack(c: NormalizedCase, opts: BuildOptions): Promise<BuiltPack> {
  assertPackKey(opts.key);
  const minAccounts = opts.patternMinAccounts ?? DEFAULT_PATTERN_MIN_ACCOUNTS;
  if (!Number.isInteger(minAccounts) || minAccounts < DEFAULT_PATTERN_MIN_ACCOUNTS) {
    throw new RangeError(`patternMinAccounts must be an integer of at least ${DEFAULT_PATTERN_MIN_ACCOUNTS}`);
  }
  const builtAtMs = (opts.now ?? Date.now)();
  const seller = await read('the claimant seller', () => opts.chain.sellerOf(c.claimantSellerToken));
  if (seller === null) throw new DrpError('unknown_seller', 'the claimant seller token is not registered with the bureau');

  const facts = await tabFacts(opts, c);
  const defaults = facts.map(defaultEntry);
  const subjectList = await subjects(opts, facts);
  const patternFacts = pattern(defaults, subjectList);
  const legalBasis = legalChecklist({ defaults, subjects: subjectList, pattern: patternFacts, patternMinAccounts: minAccounts, builtAtMs });
  const body: PackBody = {
    format: DRP_FORMAT,
    purpose: opts.purpose ?? PURPOSE,
    network: opts.network ?? TESTNET_CAIP2,
    bureau: formatContractAddress(opts.bureau),
    builtAt: iso(builtAtMs),
    caseHash: c.caseHash,
    claimant: {
      sellerToken: c.claimantSellerToken.toString(),
      owner: accountAddressToBase58(seller.owner),
      wallet: accountAddressToBase58(seller.wallet),
      sessionKey: toHex(seller.sessionKey.publicKey),
    },
    defaults,
    subjects: subjectList,
    pattern: patternFacts,
    legalBasis,
    readyForAuthority: readyForAuthority(legalBasis),
  };
  const { leafCount, root } = commitBody(body, opts.key);
  const parsed = DrpPackSchema.safeParse({
    ...body,
    integrity: {
      scheme: 'HMAC-SHA256 leaves, SHA-256 Merkle root',
      leafCount,
      root,
      anchor: { payload: toHex(anchorPayload(root)), txHash: null },
    },
  });
  if (!parsed.success) throw new DrpError('invalid_pack', `the chain data does not fit a DRP-1 pack: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return { pack: parsed.data, bytes: jcs(parsed.data), root };
}
