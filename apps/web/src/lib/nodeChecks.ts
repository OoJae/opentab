/**
 * The verify page's checks of what only a node reports, with the CLI verify kit's own rules
 * (`opentab/browser`: the functions `opentab verify demo` runs, not copies):
 *
 * - `expect.rejectCode`: finalized and failed, rejected by the kind's entrypoint on this bureau with
 *   exactly that code; for an openLine refused `Flagged`, the line owner's standing key (and for
 *   T1/T2 the subject key) flagged at the block before the transaction's block;
 * - `expect.capStepped`: CapStepped for the settled tab's line with k equal to the standing key's k
 *   after the block, or no CapStepped at all;
 * - `anchorDRP` / `expect.drpRoot`: a RegisterData of exactly `"OTDRP1" ‖ root` from one of the
 *   pinned DRP-1 anchor accounts (TESTNET_DRP_ANCHOR_ACCOUNTS, as `verify demo` pins them),
 *   carrying the root the bundle names;
 * - `expect.payeeAgent`: a CCD transfer to the registry agentWallet of that agent at the block
 *   before (CIS-8004 `agentOf` read from the node);
 * - a setAgentURI's `agentToken`, `agentUri` and `metadataHash` (its URIUpdated event), and
 *   `badgeValid`: the indexer's badge verdict for the agent ({@link indexerPinnedBadge}), taken only
 *   when it is about this very pin and covers the card's agentWallet. The CLI recomputes the badge
 *   from the card served now instead, so it is the stronger check: the indexer's verdict is as of its
 *   check, and a host that stopped serving the card since is not seen here. When the page cannot
 *   decide the badge, only the badge is left unchecked; the pin itself is still checked;
 * - and every transaction's sender, amount, tab and line expectations;
 * - with the testnet bureau, that it ran the module docs/deployments/testnet.json records for the
 *   block of each bureau transaction and line (TESTNET_BUREAU_HISTORY: each upgrade placed at its
 *   block), as `verify demo` checks it (`verifyBureauModule`), when the chain reads instance modules
 *   (the page's node does).
 *
 * Each line the bundle lists runs the CLI's own `verifyLine` ({@link checkLineOnNode}), exactly as
 * `verify demo` runs it: the attestation's signature and attestor, its anchors and the stored line.
 *
 * The kind checks that need the rest of the kit (a settlement's close and transfer, a tab's
 * agreement, a default's vouchers, registry events) are left to `opentab verify demo`. The DRP-1
 * root itself cannot be recomputed here: that needs the pack and its key, which only the claimant
 * holds (`drp verify`). Loaded on demand: it pulls in the SDK's node reads.
 */
import { type ContractAddress, fromHex, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import {
  bureauEvents,
  type Check,
  drpAnchorRoot,
  type KindChecks,
  memoizeChain,
  type PinnedBadgeCheck,
  type PinnedModule,
  type BureauModuleHistory,
  type Report,
  ReportBuilder,
  TESTNET_ANCHOR_ACCOUNT,
  TESTNET_BUREAU_HISTORY,
  TESTNET_DRP_ANCHOR_ACCOUNTS,
  type TxLookup,
  type TxRecord,
  type VerifyChain,
  type VerifyContext,
  verifyDrpAnchor,
  verifyLine,
  verifyTxWith,
} from '@useopentab/cli/browser';
import type { BundleLine, BundleTransaction } from './bundle.js';
import { DEPLOYED_BUREAU, RegistryChangedError } from './moduleRefs.js';

/**
 * Reads each answer that cannot change once: the CLI's per-run cache (`memoizeChain`, which
 * `verify demo` uses): a finalized transaction, and a view, balance, instance module or registry
 * agent at a named block. Never cached: a transaction that is not finalized yet, a view at the last
 * finalized block (no block named), and a read that failed (the next ask reads again). Concurrent
 * asks for one read share it.
 */
export function memoChain(chain: VerifyChain): VerifyChain {
  return memoizeChain(chain);
}

/** What the page reads of an agent from its indexer (`GET /v1/agents/:token`). */
export interface IndexedAgent {
  readonly uri: string | null;
  readonly badge: { readonly valid: boolean; readonly source: string; readonly checkedAt: string; readonly reasons: readonly string[] } | null;
  readonly history: readonly { readonly kind: string; readonly txHash: string; readonly blockHeight: string }[];
}

/**
 * Thrown by the page's {@link PinnedBadgeCheck} when the badge cannot be decided here: the indexer
 * did not answer, or its verdict is not about this pin or does not cover the card's agentWallet.
 * {@link checkOnNode} then checks the rest of the transaction and leaves only the badge unchecked.
 */
export class BadgeUncheckedError extends Error {
  override readonly name = 'BadgeUncheckedError';
}

/**
 * The reasons @opentab/registry's `evaluateBadge` gives when the card's agentWallet is not the
 * registry's (packages/registry/src/badge.ts: no registry agent_wallet, no or a malformed badge
 * agentWallet, or another one). The indexer records the registry's `badgeValid`, which leaves the
 * wallet out; the CLI requires the wallet to match, and so does the page.
 */
const WALLET_ISSUE = /agentWallet|agent_wallet/;

/**
 * The page's check of a badge a setAgentURI pinned (`expect.badgeValid`): the indexer's verdict for
 * the agent (its local recomputation first, as `/v1/agents` shows it), taken only when it is about
 * this pin: the agent's latest URI change is this transaction, its URI is the pinned one, and the
 * verdict was computed after the block. A valid verdict also needs no agentWallet issue among its
 * reasons, and must be the local recomputation's: the hosted check-badge does not compare wallets.
 * Otherwise the badge cannot be decided here and is left unchecked ({@link BadgeUncheckedError}),
 * never failed: `opentab verify demo` recomputes it from the card itself.
 */
export function indexerPinnedBadge(agent: (token: string) => Promise<IndexedAgent>): PinnedBadgeCheck {
  return async (pin) => {
    let a: IndexedAgent;
    try {
      a = await agent(pin.tokenId.toString());
    } catch (e) {
      throw new BadgeUncheckedError(`the indexer did not answer for agent ${pin.tokenId}: ${messageOf(e)}`);
    }
    const latest = a.history.filter((e) => e.kind === 'uriChanged').reduce<IndexedAgent['history'][number] | null>((m, e) => (m === null || BigInt(e.blockHeight) > BigInt(m.blockHeight) ? e : m), null);
    if (latest !== null && latest.txHash !== pin.txHash) throw new BadgeUncheckedError(`agent ${pin.tokenId} was pinned again since (${latest.txHash.slice(0, 12)}…); run opentab verify demo to check this pin`);
    if (latest === null || a.uri !== pin.agentUri) throw new BadgeUncheckedError(`the indexer has not seen this pin of agent ${pin.tokenId} yet`);
    const b = a.badge;
    if (b === null || Date.parse(b.checkedAt) < Number(pin.blockTime)) throw new BadgeUncheckedError(`the indexer has not checked agent ${pin.tokenId}'s badge since this pin yet`);
    const source = `the indexer's ${b.source} check at ${b.checkedAt}`;
    if (!b.valid) return { valid: false, detail: b.reasons.join('; ') || 'not valid', source };
    const walletIssue = b.reasons.find((r) => WALLET_ISSUE.test(r));
    if (walletIssue !== undefined) return { valid: false, detail: walletIssue, source };
    if (b.source !== 'local') throw new BadgeUncheckedError(`the indexer has only the ${b.source} check-badge's verdict, which does not compare the card's agentWallet with the registry's; run opentab verify demo`);
    return { valid: true, detail: `valid when checked at ${b.checkedAt}, agentWallet matches`, source };
  };
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Null when the node is on testnet; otherwise why the page will not use it. */
export async function checkGenesis(chain: VerifyChain, nodeUrl: string): Promise<string | null> {
  try {
    return (await chain.genesis()) === TESTNET_GENESIS_HEX ? null : `the node at ${nodeUrl} is not on Concordium testnet`;
  } catch (e) {
    return messageOf(e);
  }
}

export interface NodeVerdict {
  readonly kind: 'ok' | 'bad';
  readonly text: string;
}

/** What the page shows of a DRP-1 anchor: its payload, the root in it and the bundle's root. */
export interface DrpView {
  /** The RegisterData payload, lowercase hex; null when the transaction registered no data. */
  readonly payload: string | null;
  /** The root of an `"OTDRP1" ‖ root` payload; null for any other payload. */
  readonly root: string | null;
  /** The root the bundle expects (`expect.drpRoot`); null when it names none. */
  readonly expected: string | null;
}

export type NodeCheck =
  | {
      readonly status: 'checked';
      readonly report: Report;
      readonly verdict: NodeVerdict;
      readonly drp: DrpView | null;
      /** A settlement's TabSettled `acked` (it carried a valid CloseAck); null for other kinds. */
      readonly acked: boolean | null;
      /**
       * Why the pinned badge (`expect.badgeValid`) was left unchecked while the rest of the
       * transaction was checked ({@link BadgeUncheckedError}); null when it was checked or not expected.
       */
      readonly badgeUnchecked: string | null;
    }
  | { readonly status: 'unchecked'; readonly reason: string };

export interface NodeContext {
  readonly chain: VerifyChain;
  readonly bureau: ContractAddress;
  /**
   * The accounts pinned to send DRP-1 anchors: the CLI's list, TESTNET_DRP_ANCHOR_ACCOUNTS, by
   * default, and nothing else. As with `opentab verify demo`, the account a verifier service
   * publishes is not taken: a misconfigured or compromised verifier cannot widen the list.
   */
  readonly drpAnchorAccounts?: readonly string[];
  /** Decides a pinned badge (`expect.badgeValid`); {@link indexerPinnedBadge} on the page. */
  readonly badges?: PinnedBadgeCheck;
  /**
   * Modules the bureau may have run, at any block: checked in each bureau transaction's and line's
   * block when the chain reads instance modules. Given, it replaces the default: for the deployed
   * testnet bureau, the CLI's TESTNET_BUREAU_HISTORY (docs/deployments/testnet.json, each module
   * at the blocks it ran), as `verify demo` pins it; nothing for another bureau.
   */
  readonly bureauModules?: readonly PinnedModule[];
}

/** The modules the bureau must have run: the context's, else the CLI's history for the deployed testnet bureau. */
function bureauModulesOf(ctx: Pick<NodeContext, 'bureau' | 'bureauModules'>): {
  readonly bureauModules?: readonly PinnedModule[];
  readonly bureauHistory?: BureauModuleHistory;
} {
  if (ctx.bureauModules !== undefined) return { bureauModules: ctx.bureauModules };
  const deployed = ctx.bureau.index === DEPLOYED_BUREAU.index && ctx.bureau.subindex === DEPLOYED_BUREAU.subindex;
  return deployed ? { bureauHistory: TESTNET_BUREAU_HISTORY } : {};
}

/**
 * A registry read that found a registry running another module than its pin (api/node.ts): the
 * module was read, so the transaction fails on it rather than being left unchecked.
 */
function registryChangedReport(subject: string, e: RegistryChangedError): Report {
  const rb = new ReportBuilder(subject);
  rb.check('the CIS-8004 and CIS-8 registries run their pinned modules', false, e.message);
  return rb.build();
}

/** The kind checks a browser runs: a DRP-1 anchor's own. The rest need the whole kit (see above). */
const browserKindChecks: KindChecks = async (ctx, tx, kind, rb) => {
  if (kind === 'anchorDRP') verifyDrpAnchor(ctx, tx, rb);
};

/** Every failed check of a report and its children. */
function failures(r: Report): Check[] {
  return [...r.checks.filter((c) => !c.ok), ...r.children.flatMap(failures)];
}

const FLAGGED_CHECK = 'the line owner’s standing key was flagged at the block before';

/** One line for the page, from the report the verify kit's rules produced. */
export function nodeVerdict(item: Pick<BundleTransaction, 'kind' | 'expect'>, report: Report): NodeVerdict {
  if (!report.ok) {
    const failed = failures(report);
    const text = failed.length === 0 ? 'nothing was checked' : failed.map((c) => (c.detail === '' ? c.name : `${c.name}: ${c.detail}`)).join('; ');
    return { kind: 'bad', text: `✗ ${text}` };
  }
  const e = item.expect;
  if (e?.rejectCode !== undefined) {
    const by = report.checks.map((c) => /^rejected by (\S+) on /.exec(c.name)?.[1]).find((x) => x !== undefined);
    const flagged = report.checks.some((c) => c.name === FLAGGED_CHECK);
    return {
      kind: 'ok',
      text: `✓ rejected on chain as expected: ${report.facts['reject code'] ?? String(e.rejectCode)}${by === undefined ? '' : ` from ${by}`}${flagged ? '; the line owner was flagged at the block before' : ''}`,
    };
  }
  if (e?.capStepped === true) return { kind: 'ok', text: `✓ CapStepped as expected: ${report.facts['cap step'] ?? ''}` };
  if (e?.capStepped === false) return { kind: 'ok', text: '✓ no CapStepped, as expected' };
  if (e?.drpRoot !== undefined) return { kind: 'ok', text: '✓ the anchor carries the expected DRP-1 root' };
  if (item.kind === 'anchorDRP') return { kind: 'ok', text: '✓ a DRP-1 anchor from a DRP-1 anchor account' };
  if (e?.payeeAgent !== undefined) return { kind: 'ok', text: `✓ pays agent ${e.payeeAgent}'s registry agentWallet${report.facts['its registry agentWallet at the block before'] === undefined ? '' : ` (${report.facts['its registry agentWallet at the block before']})`}` };
  if (e?.badgeValid === true) return { kind: 'ok', text: `✓ pins the expected card, and its badge is valid (${report.facts['badge verdict'] ?? ''})` };
  if (e?.metadataHash !== undefined || e?.agentUri !== undefined) return { kind: 'ok', text: '✓ pins the expected agent_uri and card hash' };
  return { kind: 'ok', text: `✓ ${report.checks.length} checks pass on the node` };
}

function drpView(item: BundleTransaction, tx: TxRecord | null): DrpView | null {
  if (item.kind !== 'anchorDRP') return null;
  const data = tx?.registeredData ?? null;
  return { payload: data === null ? null : toHex(data), root: drpAnchorRoot(data), expected: item.expect?.drpRoot ?? null };
}

function ackedOf(ctx: VerifyContext, item: BundleTransaction, tx: TxRecord | null): boolean | null {
  if (item.kind !== 'settleTab' || tx === null) return null;
  try {
    const settled = bureauEvents(ctx, tx).find((e) => e.type === 'TabSettled');
    return settled?.type === 'TabSettled' ? settled.acked : null;
  } catch {
    return null;
  }
}

/**
 * Checks one bundle transaction against the node. Node errors become `unchecked`, never a failure;
 * a registry found running another module than its pin is a failure (it was read).
 */
export async function checkOnNode(ctx: NodeContext, item: BundleTransaction): Promise<NodeCheck> {
  const vctx: VerifyContext = {
    chain: ctx.chain,
    bureau: ctx.bureau,
    // The CCDVRA/CCDVAA anchor account `verify demo` pins by default; the browser's kind checks
    // (a DRP-1 anchor's) do not read it.
    anchorAccount: TESTNET_ANCHOR_ACCOUNT,
    drpAnchorAccounts: ctx.drpAnchorAccounts ?? TESTNET_DRP_ANCHOR_ACCOUNTS,
    genesis: fromHex(TESTNET_GENESIS_HEX, 32),
    ...(ctx.badges === undefined ? {} : { badges: ctx.badges }),
    ...bureauModulesOf(ctx),
  };
  const run = (expect: BundleTransaction['expect']): Promise<Report> =>
    verifyTxWith(vctx, item.hash, { kind: item.kind, label: item.label, ...(expect === null ? {} : { expect }) }, browserKindChecks, () => item.kind);
  let checked: Pick<BundleTransaction, 'kind' | 'expect'> = item;
  let badgeUnchecked: string | null = null;
  let report: Report;
  let found: TxLookup;
  try {
    try {
      report = await run(item.expect);
    } catch (e) {
      // Only the badge cannot be decided here: check the rest of the transaction without it.
      if (!(e instanceof BadgeUncheckedError) || item.expect === null) throw e;
      badgeUnchecked = messageOf(e);
      const { badgeValid: _left, ...rest } = item.expect;
      checked = { kind: item.kind, expect: rest };
      report = await run(rest);
    }
    found = await ctx.chain.transaction(item.hash);
  } catch (e) {
    if (e instanceof RegistryChangedError) {
      const failed = registryChangedReport(`tx ${item.hash}`, e);
      return { status: 'checked', report: failed, verdict: nodeVerdict(item, failed), drp: null, acked: null, badgeUnchecked: null };
    }
    return { status: 'unchecked', reason: messageOf(e) };
  }
  const tx = found.status === 'finalized' ? found.tx : null;
  return { status: 'checked', report, verdict: nodeVerdict(checked, report), drp: drpView(item, tx), acked: ackedOf(vctx, item, tx), badgeUnchecked };
}

/** A line's check on the node, or why it could not run. */
export type LineCheck = { readonly status: 'checked'; readonly report: Report; readonly verdict: NodeVerdict } | { readonly status: 'unchecked'; readonly reason: string };

/** One line for the page from `verifyLine`'s report: what failed, or who attested and what it anchored. */
export function lineVerdict(report: Report): NodeVerdict {
  if (!report.ok) {
    const failed = failures(report);
    return { kind: 'bad', text: `✗ ${failed.length === 0 ? 'nothing was checked' : failed.map((c) => (c.detail === '' ? c.name : `${c.name}: ${c.detail}`)).join('; ')}` };
  }
  // verifyLine's facts: `attestor` names the allow-list the key is on; `identity proof` is set only
  // for a CI line that anchored no proof.
  const attestor = report.facts['attestor']?.startsWith('CI') === true ? 'the flagged CI attestor' : 'a production attestor';
  const anchors =
    report.facts['identity proof'] === undefined ? 'its CCDVRA and CCDVAA anchors come from the verifier’s anchor account, before the line' : 'it anchors no identity proof (a CI line)';
  return { kind: 'ok', text: `✓ the attestation’s signature verifies, by ${attestor} allow-listed at the block before; ${anchors}; the stored line matches its terms` };
}

/**
 * Re-derives one line of the bundle from its openLine on the node with the CLI's `verifyLine`, the
 * checks `opentab verify demo` runs for it: the LineOpened commitment, the terms (network, bureau,
 * sender, session key), the ConsentAttestationV1 (for this owner and terms, its ed25519 signature,
 * its attestor in the bureau config at the block before), its CCDVRA and CCDVAA anchors from the
 * anchor account `verify demo` pins by default (TESTNET_ANCHOR_ACCOUNT), and the stored line. A
 * node error leaves the line unchecked, never failed.
 */
export async function checkLineOnNode(ctx: Pick<NodeContext, 'chain' | 'bureau' | 'bureauModules'>, line: BundleLine): Promise<LineCheck> {
  const vctx: VerifyContext = { chain: ctx.chain, bureau: ctx.bureau, anchorAccount: TESTNET_ANCHOR_ACCOUNT, genesis: fromHex(TESTNET_GENESIS_HEX, 32), ...bureauModulesOf(ctx) };
  try {
    const report = await verifyLine(vctx, BigInt(line.lineId), line.openTx);
    return { status: 'checked', report, verdict: lineVerdict(report) };
  } catch (e) {
    return { status: 'unchecked', reason: messageOf(e) };
  }
}
