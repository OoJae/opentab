/**
 * The node reads of the € reconcile, over the public testnet gRPC node (read-only): block item
 * status, block info, chain parameters and the tab_bureau views `tabOf` and `lineOf`. At most
 * `concurrency` reads are in flight; each goes through @opentab/registry's `retryRead` (a 429 or a
 * deadline is asked again with backoff, up to 12 attempts within 60 s), and an attempt it gives up on
 * is cancelled at the transport. Block info and chain parameters are read once per block.
 *
 * A settleTab's close is decoded with the codec's `decodeSettleTabParams` from the parameter of the
 * transaction's top-level call into the bureau, and the bureau's events with `decodeBureauEvent`; the
 * reduction of the block item summary to its calls is the verify kit's (`txRecordOf`).
 */
import {
  BlockHash,
  type BlockItemSummary,
  type ConcordiumGRPCClient,
  isKnown,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { NodeVerifyChain, txRecordOf } from '../../../packages/cli/src/verify/nodeReads.js';
import {
  BUREAU_CONTRACT_NAME,
  type ContractAddress,
  contractAddressEqual,
  decodeBureauEvent,
  decodeLineOfResult,
  decodeSettleTabParams,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeTabOfParams,
} from '../../../packages/codec/src/index.js';
import { type ReadRetryInfo, retryRead, withCallSignal } from '../../../packages/registry/src/index.js';
import type { BlockRates, BureauFact, ChainTx, TabState } from './reconcile.js';

export type ReconcileGrpc = Pick<
  ConcordiumGRPCClient,
  'getBlockItemStatus' | 'getBlockInfo' | 'getBlockChainParameters' | 'getBlocksAtHeight' | 'invokeContract' | 'getInstanceInfo' | 'getConsensusStatus'
>;

/** What the reconcile reads from the chain (a fake in tests). */
export interface ChainPort {
  /** The finalized block at `height`. */
  blockAt(height: bigint): Promise<string>;
  /** A finalized transaction, or null when the node has none of that hash (absent or not finalized). */
  tx(hash: string): Promise<ChainTx | null>;
  rates(blockHash: string): Promise<BlockRates>;
  /** `tabOf` at the end of `blockHash`; null when there is no such tab. */
  tab(tabId: bigint, blockHash: string): Promise<TabState | null>;
  /** The CI flag of `lineOf` at the end of `blockHash`; null when there is no such line. */
  lineCi(lineId: bigint, blockHash: string): Promise<boolean | null>;
}

/** A bound on concurrent work: `run` waits for a slot. */
export class Pool {
  readonly #size: number;
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 1) throw new Error('a pool needs at least one slot');
    this.#size = size;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#size) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#active++;
    try {
      return await work();
    } finally {
      this.#active--;
      this.#waiting.shift()?.();
    }
  }
}

export interface NodeChainOptions {
  readonly concurrency: number;
  readonly onRetry?: (info: ReadRetryInfo) => void;
}

const RETRY = { attempts: 12, baseDelayMs: 500, maxDelayMs: 8_000, budgetMs: 60_000 } as const;

const isNotFound = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === 'NOT_FOUND';

export class NodeChain implements ChainPort {
  readonly #client: ReconcileGrpc;
  readonly #bureau: ContractAddress;
  readonly #pool: Pool;
  readonly #onRetry: ((info: ReadRetryInfo) => void) | undefined;
  readonly #views: NodeVerifyChain;
  readonly #blocks = new Map<string, Promise<{ height: bigint; parent: string; time: bigint }>>();
  readonly #rates = new Map<string, Promise<BlockRates>>();
  #reads = 0;
  #retries = 0;

  constructor(client: ReconcileGrpc, bureau: ContractAddress, opts: NodeChainOptions) {
    this.#client = client;
    this.#bureau = bureau;
    this.#pool = new Pool(opts.concurrency);
    this.#onRetry = opts.onRetry;
    this.#views = new NodeVerifyChain(client, bureau, (label, read) => this.#read(label, read));
  }

  /** Node reads made and reads asked again so far. */
  stats(): { reads: number; retries: number } {
    return { reads: this.#reads, retries: this.#retries };
  }

  #read<T>(label: string, read: () => Promise<T>): Promise<T> {
    return this.#pool.run(() => {
      this.#reads++;
      return retryRead((signal) => withCallSignal(signal, read), {
        ...RETRY,
        label,
        onRetry: (info) => {
          this.#retries++;
          this.#onRetry?.(info);
        },
      });
    });
  }

  async blockAt(height: bigint): Promise<string> {
    const blocks = await this.#read(`getBlocksAtHeight ${height}`, () => this.#client.getBlocksAtHeight(height));
    if (blocks.length !== 1 || blocks[0] === undefined) throw new Error(`expected one finalized block at height ${height}, got ${blocks.length}`);
    return BlockHash.toHexString(blocks[0]);
  }

  #block(blockHash: string): Promise<{ height: bigint; parent: string; time: bigint }> {
    let p = this.#blocks.get(blockHash);
    if (p === undefined) {
      p = this.#read(`getBlockInfo ${blockHash.slice(0, 12)}…`, () => this.#client.getBlockInfo(BlockHash.fromHexString(blockHash))).then((info) => {
        if (!info.finalized) throw new Error(`block ${blockHash} is not finalized`);
        return { height: info.blockHeight, parent: BlockHash.toHexString(info.blockParent), time: BigInt(info.blockSlotTime.getTime()) };
      });
      this.#blocks.set(blockHash, p);
    }
    return p;
  }

  rates(blockHash: string): Promise<BlockRates> {
    let p = this.#rates.get(blockHash);
    if (p === undefined) {
      p = this.#read(`getBlockChainParameters ${blockHash.slice(0, 12)}…`, () => this.#client.getBlockChainParameters(BlockHash.fromHexString(blockHash))).then((params) => ({
        microCcdPerEuro: { numerator: params.microGTUPerEuro.numerator, denominator: params.microGTUPerEuro.denominator },
        euroPerEnergy: { numerator: params.euroPerEnergy.numerator, denominator: params.euroPerEnergy.denominator },
      }));
      this.#rates.set(blockHash, p);
    }
    return p;
  }

  async tx(hash: string): Promise<ChainTx | null> {
    let status;
    try {
      status = await this.#read(`getBlockItemStatus ${hash.slice(0, 12)}…`, () => this.#client.getBlockItemStatus(TransactionHash.fromHexString(hash)));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return null;
    const { summary, blockHash: bh } = status.outcome;
    if (!isKnown(summary)) throw new Error(`transaction ${hash}: a block item of a kind this SDK does not know`);
    if (summary.type !== TransactionSummaryType.AccountTransaction) throw new Error(`transaction ${hash} is not an account transaction`);
    const blockHash = BlockHash.toHexString(bh);
    const block = await this.#block(blockHash);
    return chainTxOf(summary, { hash, blockHash, blockHeight: block.height, parentBlock: block.parent, blockTime: block.time }, this.#bureau);
  }

  async tab(tabId: bigint, blockHash: string): Promise<TabState | null> {
    const v = decodeTabOfResult(await this.#views.bureauView('tabOf', encodeTabOfParams(tabId), blockHash));
    return v === null ? null : { lineId: v.lineId, laneSeqs: v.lanes.map((l) => l.seq), settled: v.lastSettledCycle !== null };
  }

  async lineCi(lineId: bigint, blockHash: string): Promise<boolean | null> {
    const v = decodeLineOfResult(await this.#views.bureauView('lineOf', encodeLineOfParams(lineId), blockHash));
    return v === null ? null : v.ci;
  }
}

/** Reduces a finalized account transaction to the facts the reconcile uses. */
export function chainTxOf(
  summary: Extract<BlockItemSummary, { type: TransactionSummaryType.AccountTransaction }>,
  block: { hash: string; blockHash: string; blockHeight: bigint; parentBlock: string; blockTime: bigint },
  bureau: ContractAddress,
): ChainTx {
  const rec = txRecordOf(summary, block);
  const top = rec.calls.findLast((c) => contractAddressEqual(c.contract, bureau));
  const prefix = `${BUREAU_CONTRACT_NAME}.`;
  const entrypoint = top !== undefined && top.receiveName.startsWith(prefix) ? top.receiveName.slice(prefix.length) : null;
  const events: BureauFact[] = [];
  for (const c of [...rec.calls, ...rec.interruptedEvents]) {
    if (!contractAddressEqual(c.contract, bureau)) continue;
    for (const raw of c.events) {
      const e = decodeBureauEvent(raw);
      if (e.type === 'LineOpened') events.push({ type: 'LineOpened', lineId: e.lineId });
      else if (e.type === 'TabOpened') events.push({ type: 'TabOpened', tabId: e.tabId, lineId: e.lineId });
      else if (e.type === 'TabSettled') events.push({ type: 'TabSettled', tabId: e.tabId, cycle: e.cycle });
    }
  }
  const close = entrypoint === 'settleTab' && top !== undefined ? decodeSettleTabParams(top.parameter).close : null;
  let payment: ChainTx['payment'] = null;
  if (summary.transactionType === TransactionKindString.Transfer || summary.transactionType === TransactionKindString.TransferWithMemo) payment = 'transfer';
  if (summary.transactionType === TransactionKindString.TokenUpdate) {
    for (const ev of summary.events) {
      if (isKnown(ev) && ev.tag === TransactionEventTag.TokenTransfer && isKnown(ev.to) && ev.to.type === 'account') payment = 'tokenTransfer';
    }
  }
  return {
    hash: block.hash,
    blockHash: block.blockHash,
    blockHeight: block.blockHeight,
    txIndex: summary.index,
    parentBlock: block.parentBlock,
    type: summary.transactionType,
    sender: summary.sender.address,
    sponsor: summary.sponsor === undefined ? null : summary.sponsor.sponsor.address,
    senderCostMicroCcd: summary.cost,
    sponsorCostMicroCcd: summary.sponsor === undefined ? 0n : summary.sponsor.cost.microCcdAmount,
    energy: summary.energyCost.value,
    payment,
    bureauEntrypoint: entrypoint,
    settle: close === null ? null : { tabId: close.tabId, lanes: close.lanes.map((l) => ({ lane: l.lane, seq: l.seq })) },
    events,
  };
}
