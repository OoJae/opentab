/**
 * `GET /v1/tx/:hash` for transactions the indexer did not record (for example CIS-8004 history that
 * came from the hosted bootstrap): read once from the node, decoded with the codec, cached in memory.
 * Only finalized account transactions are served.
 */
import type { TxDetail } from '@opentab/indexer-client';
import { type ChainPort, formatContract, type WatchedContracts } from '../chain/types.js';
import { decodeTx } from '../ingest/decode.js';
import { bureauData, cis8004Data, cis8Data, iso } from '../ingest/eventData.js';
import { microCcdToMicroEur } from '../metrics/eur.js';

export type LiveTxLookup = (hash: string) => Promise<TxDetail | null>;

export function liveTxLookup(chain: ChainPort, watched: WatchedContracts, cacheSize = 512): LiveTxLookup {
  const cache = new Map<string, TxDetail>();
  return async (hash) => {
    const hit = cache.get(hash);
    if (hit !== undefined) return hit;
    const blockHash = await chain.finalizedTxBlock(hash);
    if (blockHash === null) return null;
    const tx = (await chain.blockItems(blockHash)).find((t) => t.hash === hash);
    if (tx === undefined) return null;
    const [info, rates] = await Promise.all([chain.blockInfo(blockHash), chain.rates(blockHash)]);
    const d = decodeTx(tx, watched);
    const contractOf = { bureau: watched.bureau, cis8: watched.cis8, cis8004: watched.cis8004 };
    const total = tx.costMicroCcd + tx.sponsorCostMicroCcd;
    const detail: TxDetail = {
      hash,
      blockHeight: info.height.toString(),
      at: iso(info.at),
      sender: tx.sender,
      sponsor: tx.sponsor,
      costMicroCcd: total.toString(),
      costEurMicro: microCcdToMicroEur(total, rates).toString(),
      events: d.events.map((ev) => ({
        contract: formatContract(contractOf[ev.source]),
        kind: ev.event.type,
        data: ev.source === 'bureau' ? bureauData(ev.event) : ev.source === 'cis8' ? cis8Data(ev.event) : cis8004Data(ev.event),
      })),
      transfers: [
        ...(tx.kind === 'transfer' && tx.transfer !== null ? [{ from: tx.sender, to: tx.transfer.to, amountMicroCcd: tx.transfer.amount.toString() }] : []),
        ...tx.traces.flatMap((t) => (t.tag === 'transferred' ? [{ from: formatContract(t.from), to: t.to, amountMicroCcd: t.amount.toString() }] : [])),
      ],
    };
    if (cache.size >= cacheSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(hash, detail);
    return detail;
  };
}
