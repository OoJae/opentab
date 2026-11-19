/**
 * Reads one finalized block and keeps the transactions the indexer records: those touching a
 * watched contract, those sponsored by a team sponsor, and team RegisterData anchors.
 */
import type { ChainPort, ChainRates, EventSource, WatchedContracts } from '../chain/types.js';
import { type DecodedTx, decodeTx } from './decode.js';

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
}

export function isRelevant(d: DecodedTx, rel: Relevance): boolean {
  if (d.touches.size > 0) return true;
  if (d.tx.sponsor !== null && rel.sponsors.has(d.tx.sponsor)) return true;
  return d.tx.kind === 'registerData' && rel.team.has(d.tx.sender);
}

export async function fetchBlock(chain: ChainPort, height: bigint, rel: Relevance): Promise<FetchedBlock> {
  const hash = await chain.blockAt(height);
  const items = await chain.blockItems(hash);
  const txs = items.map((tx) => decodeTx(tx, rel.watched, (s) => rel.include(s, height))).filter((d) => isRelevant(d, rel));
  if (txs.length === 0) return { height, hash, at: 0, txs, rates: null };
  const info = await chain.blockInfo(hash);
  if (info.height !== height) throw new Error(`block ${hash} is at height ${info.height}, expected ${height}`);
  const rates = await chain.rates(hash);
  return { height, hash, at: info.at, txs, rates };
}
