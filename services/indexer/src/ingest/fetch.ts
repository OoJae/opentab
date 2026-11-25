/**
 * Reads one finalized block and keeps the transactions the indexer records: those touching a
 * watched contract, those sponsored by a team sponsor, and team RegisterData anchors. With an
 * {@link UndecodablePolicy}, events the codec cannot decode are classified (src/ingest/undecodable.ts);
 * without one, the first such event throws.
 */
import type { ChainPort, ChainRates, EventSource, WatchedContracts } from '../chain/types.js';
import { type DecodedTx, decodeTx } from './decode.js';
import type { UndecodablePolicy, UndecodableRecord } from './undecodable.js';

export interface Relevance {
  readonly watched: WatchedContracts;
  /** Team sponsor accounts (base58). */
  readonly sponsors: ReadonlySet<string>;
  /** Every team-controlled account (docs/provenance.md). */
  readonly team: ReadonlySet<string>;
  /** Whether events of `source` are recorded at `height` (CIS-8004 starts after the hosted bootstrap). */
  include(source: EventSource, height: bigint): boolean;
}

export interface FetchedBlock {
  readonly height: bigint;
  readonly hash: string;
  /** Block slot time in ms; 0 when the block holds nothing relevant (it is then not read). */
  readonly at: number;
  readonly txs: readonly DecodedTx[];
  /** The CCD/EUR rate in this block; null when the block holds nothing relevant. */
  readonly rates: ChainRates | null;
  /** Undecodable events from history before a pinned module, stored with the block. */
  readonly undecodable: readonly UndecodableRecord[];
}

export interface FetchOptions {
  readonly policy: UndecodablePolicy;
  /** A height at or above this block's at which every watched contract runs its pinned module (the tip). */
  readonly anchor: bigint;
}

export function isRelevant(d: DecodedTx, rel: Relevance): boolean {
  if (d.touches.size > 0) return true;
  if (d.tx.sponsor !== null && rel.sponsors.has(d.tx.sponsor)) return true;
  return d.tx.kind === 'registerData' && rel.team.has(d.tx.sender);
}

/** Reads the block at `height`; `knownHash` (from {@link ChainPort.blockHashes}) saves the lookup by height. */
export async function fetchBlock(chain: ChainPort, height: bigint, rel: Relevance, opts: FetchOptions | null = null, knownHash?: string): Promise<FetchedBlock> {
  const hash = knownHash ?? (await chain.blockAt(height));
  const items = await chain.blockItems(hash);
  const mode = opts === null ? 'throw' : 'collect';
  const txs = items.map((tx) => decodeTx(tx, rel.watched, (s) => rel.include(s, height), { undecodable: mode })).filter((d) => isRelevant(d, rel));
  if (txs.length === 0) return { height, hash, at: 0, txs, rates: null, undecodable: [] };
  const undecodable = opts === null || txs.every((d) => d.undecodable.length === 0) ? [] : await opts.policy.resolve({ height, hash }, txs, opts.anchor, 'chain');
  const info = await chain.blockInfo(hash);
  if (info.height !== height) throw new Error(`block ${hash} is at height ${info.height}, expected ${height}`);
  const rates = await chain.rates(hash);
  return { height, hash, at: info.at, txs, rates, undecodable };
}
