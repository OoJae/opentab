/**
 * The verify page's checks of what only a node reports, with the CLI verify kit's own rules
 * (`opentab/browser`: the functions `opentab verify demo` runs, not copies):
 *
 * - `expect.rejectCode`: finalized and failed, rejected by the kind's entrypoint on this bureau with
 *   exactly that code; for an openLine refused `Flagged`, the line owner's standing key (and for
 *   T1/T2 the subject key) flagged at the block before the transaction's block;
 * - `expect.capStepped`: CapStepped for the settled tab's line with k equal to the standing key's k
 *   after the block, or no CapStepped at all;
 * - `anchorDRP` / `expect.drpRoot`: a RegisterData of exactly `"OTDRP1" ‖ root` from the anchor
 *   account, carrying the root the bundle names;
 * - and every transaction's sender, amount, tab and line expectations.
 *
 * The kind checks that need the whole kit (a settlement's close and transfer, a line's attestation,
 * a tab's agreement, a default's vouchers, registry events) are left to `opentab verify demo`. The
 * DRP-1 root itself cannot be recomputed here: that needs the pack and its key, which only the
 * claimant holds (`drp verify`). Loaded on demand: it pulls in the SDK's node reads.
 */
import { type ContractAddress, fromHex, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import {
  bureauEvents,
  type Check,
  drpAnchorRoot,
  type KindChecks,
  type Report,
  TESTNET_DRP_ANCHOR_ACCOUNTS,
  type TxLookup,
  type TxRecord,
  type VerifyChain,
  type VerifyContext,
  verifyDrpAnchor,
  verifyTxWith,
} from '@useopentab/cli/browser';
import type { BundleTransaction } from './bundle.js';

/** Reads each transaction and view once: a finalized answer does not change. */
export function memoChain(chain: VerifyChain): VerifyChain {
  const txs = new Map<string, Promise<TxLookup>>();
  const views = new Map<string, Promise<Uint8Array>>();
  let genesis: Promise<string> | null = null;
  const once = <T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const p = read();
    cache.set(key, p);
    return p;
  };
  return {
    genesis: () => (genesis ??= chain.genesis()),
    transaction: (hash) => once(txs, hash, () => chain.transaction(hash)),
    instanceBalance: (contract, blockHash) => chain.instanceBalance(contract, blockHash),
    bureauView: (entrypoint, parameter, blockHash) => once(views, `${entrypoint}:${toHex(parameter)}@${blockHash ?? ''}`, () => chain.bureauView(entrypoint, parameter, blockHash)),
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
    }
  | { readonly status: 'unchecked'; readonly reason: string };

export interface NodeContext {
  readonly chain: VerifyChain;
  readonly bureau: ContractAddress;
  /** The anchor account the verifier publishes (`GET /config`), or why it is not known. */
  readonly anchorAccount: { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string };
  /**
   * The accounts pinned to send DRP-1 anchors (the CLI's list, TESTNET_DRP_ANCHOR_ACCOUNTS, by
   * default). The verifier's published account is accepted as well when it is known.
   */
  readonly drpAnchorAccounts?: readonly string[];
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

/** Checks one bundle transaction against the node. Node errors become `unchecked`, never a failure. */
export async function checkOnNode(ctx: NodeContext, item: BundleTransaction): Promise<NodeCheck> {
  const pinned = ctx.drpAnchorAccounts ?? TESTNET_DRP_ANCHOR_ACCOUNTS;
  const vctx: VerifyContext = {
    chain: ctx.chain,
    bureau: ctx.bureau,
    anchorAccount: ctx.anchorAccount.ok ? ctx.anchorAccount.value : '',
    // A DRP-1 anchor passes from a pinned account whether or not the verifier answers.
    drpAnchorAccounts: ctx.anchorAccount.ok ? [...pinned, ctx.anchorAccount.value] : pinned,
    genesis: fromHex(TESTNET_GENESIS_HEX, 32),
  };
  const entry = { kind: item.kind, label: item.label, ...(item.expect === null ? {} : { expect: item.expect }) };
  let report: Report;
  let found: TxLookup;
  try {
    report = await verifyTxWith(vctx, item.hash, entry, browserKindChecks, () => item.kind);
    found = await ctx.chain.transaction(item.hash);
  } catch (e) {
    return { status: 'unchecked', reason: messageOf(e) };
  }
  const tx = found.status === 'finalized' ? found.tx : null;
  return { status: 'checked', report, verdict: nodeVerdict(item, report), drp: drpView(item, tx), acked: ackedOf(vctx, item, tx) };
}
