/**
 * The chain as the indexer sees it: a port with a gRPC adapter (grpc.ts) and fakes for tests, and
 * `RawTx`, a plain, JSON-serializable reduction of a web-sdk block item summary. Recorded testnet
 * fixtures are stored as `RawTx` JSON and parsed back strictly with {@link rawTxFromJson}.
 */
import { z } from 'zod';

export interface ContractRef {
  readonly index: bigint;
  readonly subindex: bigint;
}

/** One element of a contract update's trace, in execution order. */
export type Trace =
  | {
      readonly tag: 'updated';
      readonly contract: ContractRef;
      readonly receiveName: string;
      readonly amount: bigint;
      /** Parameter bytes, lowercase hex. */
      readonly parameter: string;
      /** Base58 account or `<index,subindex>`. */
      readonly instigator: string;
      /** Logged events, lowercase hex, in log order. */
      readonly events: readonly string[];
    }
  | { readonly tag: 'interrupted'; readonly contract: ContractRef; readonly events: readonly string[] }
  | { readonly tag: 'resumed'; readonly contract: ContractRef; readonly success: boolean }
  | { readonly tag: 'transferred'; readonly from: ContractRef; readonly to: string; readonly amount: bigint }
  | { readonly tag: 'upgraded'; readonly contract: ContractRef; readonly from: string; readonly to: string };

export type RawTxKind = 'update' | 'transfer' | 'tokenTransfer' | 'registerData' | 'initContract' | 'failed' | 'other';

/** A finalized account transaction, reduced to what the indexer reads. */
export interface RawTx {
  readonly hash: string;
  /** Position in the block. */
  readonly index: number;
  readonly kind: RawTxKind;
  readonly sender: string;
  readonly sponsor: string | null;
  /** Cost charged to the sender, microCCD. */
  readonly costMicroCcd: bigint;
  /** Cost charged to the sponsor, microCCD (0 when not sponsored). */
  readonly sponsorCostMicroCcd: bigint;
  /** `update` only. */
  readonly traces: readonly Trace[];
  /** `transfer` (CCD, also with memo) and `tokenTransfer` (PLT) only. */
  readonly transfer: { readonly to: string; readonly amount: bigint; readonly asset: string } | null;
  /** `registerData` only: the registered bytes, hex. */
  readonly data: string | null;
  /**
   * `initContract` only. `moduleRef`: the module the instance was created from (lowercase hex);
   * null in fixtures recorded before it was kept.
   */
  readonly init: { readonly contract: ContractRef; readonly initName: string; readonly events: readonly string[]; readonly moduleRef: string | null } | null;
  /** `failed` only: the rejected receive, when the reject reason names one. */
  readonly rejected: { readonly contract: ContractRef | null; readonly receiveName: string | null; readonly code: number | null; readonly reason: string } | null;
}

export interface ExchangeRate {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

/** The chain's CCD/EUR rate (`microGTUPerEuro`): microCCD per EUR as a fraction. */
export interface ChainRates {
  readonly microCcdPerEuro: ExchangeRate;
}

export interface BlockInfo {
  readonly hash: string;
  readonly height: bigint;
  /** Block slot time, ms since the epoch. */
  readonly at: number;
}

/** A rejected contract invocation (view call). */
export class InvokeRejectedError extends Error {
  override readonly name = 'InvokeRejectedError';
  readonly code: number | null;

  constructor(method: string, code: number | null, reason: string) {
    super(`${method} rejected: ${reason}${code === null ? '' : ` (${code})`}`);
    this.code = code;
  }
}

/** The SDK returned a block item or trace element it does not understand: following stops. */
export class ChainCompatError extends Error {
  override readonly name = 'ChainCompatError';
}

/** Read-only chain access. Implementations never send transactions. */
export interface ChainPort {
  /** Height of the last finalized block. */
  lastFinalizedHeight(): Promise<bigint>;
  /** The finalized block at `height` (only call with height <= lastFinalizedHeight). */
  blockAt(height: bigint): Promise<string>;
  /**
   * The finalized blocks at heights `from` through `to`, oldest first (only call with
   * `to` <= lastFinalizedHeight); empty when `to` < `from`. One batch for a range of heights.
   */
  blockHashes(from: bigint, to: bigint): Promise<string[]>;
  blockInfo(hash: string): Promise<BlockInfo>;
  /** Every account transaction in the block, in block order. Throws {@link ChainCompatError}. */
  blockItems(hash: string): Promise<RawTx[]>;
  rates(blockHash: string): Promise<ChainRates>;
  /** Invokes a view at the end of `blockHash`; throws {@link InvokeRejectedError} on rejection. */
  invoke(contract: ContractRef, method: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array>;
  /** The block of a finalized transaction, or null when it is unknown or not finalized. */
  finalizedTxBlock(txHash: string): Promise<string | null>;
  /** Whether the contract instance exists at the end of `blockHash`. */
  instanceExists(contract: ContractRef, blockHash: string): Promise<boolean>;
  /** The module the instance runs at the end of `blockHash` (lowercase hex), or null when it does not exist. */
  instanceModule(contract: ContractRef, blockHash: string): Promise<string | null>;
}

/** Contracts whose events the indexer decodes. */
export interface WatchedContracts {
  readonly bureau: ContractRef;
  readonly cis8: ContractRef;
  readonly cis8004: ContractRef;
}

export type EventSource = 'bureau' | 'cis8' | 'cis8004';

export function contractEq(a: ContractRef, b: ContractRef): boolean {
  return a.index === b.index && a.subindex === b.subindex;
}

export function formatContract(c: ContractRef): string {
  return `<${c.index},${c.subindex}>`;
}

export function sourceOf(watched: WatchedContracts, c: ContractRef): EventSource | null {
  if (contractEq(watched.bureau, c)) return 'bureau';
  if (contractEq(watched.cis8, c)) return 'cis8';
  if (contractEq(watched.cis8004, c)) return 'cis8004';
  return null;
}

// ---------------------------------------------------------------------------
// JSON form (fixtures)

const dec = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).transform((s) => BigInt(s));
const hex = z.string().max(1 << 20).regex(/^(?:[0-9a-f]{2})*$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const contractJson = z.strictObject({ index: dec, subindex: dec });
const traceJson = z.discriminatedUnion('tag', [
  z.strictObject({
    tag: z.literal('updated'),
    contract: contractJson,
    receiveName: z.string().max(200),
    amount: dec,
    parameter: hex,
    instigator: z.string().max(64),
    events: z.array(hex).max(4096),
  }),
  z.strictObject({ tag: z.literal('interrupted'), contract: contractJson, events: z.array(hex).max(4096) }),
  z.strictObject({ tag: z.literal('resumed'), contract: contractJson, success: z.boolean() }),
  z.strictObject({ tag: z.literal('transferred'), from: contractJson, to: z.string().max(64), amount: dec }),
  z.strictObject({ tag: z.literal('upgraded'), contract: contractJson, from: hash, to: hash }),
]);

const rawTxJson = z.strictObject({
  hash,
  index: z.number().int().min(0),
  kind: z.enum(['update', 'transfer', 'tokenTransfer', 'registerData', 'initContract', 'failed', 'other']),
  sender: z.string().max(64),
  sponsor: z.string().max(64).nullable(),
  costMicroCcd: dec,
  sponsorCostMicroCcd: dec,
  traces: z.array(traceJson).max(4096),
  transfer: z.strictObject({ to: z.string().max(64), amount: dec, asset: z.string().max(256) }).nullable(),
  data: hex.nullable(),
  init: z
    .strictObject({ contract: contractJson, initName: z.string().max(200), events: z.array(hex).max(4096), moduleRef: hash.nullable().default(null) })
    .nullable(),
  rejected: z
    .strictObject({
      contract: contractJson.nullable(),
      receiveName: z.string().max(200).nullable(),
      code: z.number().int().nullable(),
      reason: z.string().max(200),
    })
    .nullable(),
});

/** Parses the JSON form of a {@link RawTx} strictly. */
export function rawTxFromJson(v: unknown): RawTx {
  return rawTxJson.parse(v);
}

/** The JSON form of a {@link RawTx} (bigints as decimal strings). */
export function rawTxToJson(tx: RawTx): unknown {
  return JSON.parse(JSON.stringify(tx, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
}
