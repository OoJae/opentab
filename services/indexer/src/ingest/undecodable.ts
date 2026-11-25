/**
 * What the indexer does with a logged event that the codec cannot decode (README, "Undecodable
 * events"). Decoding happens in `collect` mode (src/ingest/decode.ts) and each such event is
 * classified by the module of its contract when the transaction ran:
 *
 * - **Fail closed** when the event may come from the module the indexer pins for that contract (the
 *   CIS-8 and CIS-8004 modules tab_bureau pins, {@link TESTNET_CIS8_MODULE_HEX} and
 *   {@link TESTNET_CIS8004_MODULE_HEX}; `EXPECTED_BUREAU_MODULE` for tab_bureau), when no module is
 *   pinned, when the module cannot be established, or when the contract does not run the pinned
 *   module at the anchor height. The job stops for good with {@link UndecodableEventError}, which
 *   is fatal: the follower halts and the CIS-8 backfill halts; neither reads that transaction
 *   again until the process restarts.
 * - **Record and continue** when the contract ran another module at that point and runs the pinned
 *   module at the anchor height, later: the event is history from before the pinned module. Its
 *   raw bytes go to `undecodable_events` (counted in /healthz) and the job goes on.
 *
 * The module "at that point" is the instance's module at the end of the parent block, moved on by
 * upgrades earlier in the same block (or the module a creating transaction names). A transaction that
 * upgrades the contract from or to the pinned module counts as the pinned module's.
 */
import { TESTNET_CIS8_MODULE_HEX, TESTNET_CIS8004_MODULE_HEX } from '@opentab/codec';
import type { ChainPort, ContractRef, EventSource, WatchedContracts } from '../chain/types.js';
import type { Queryable } from '../db/sql.js';
import type { Logger } from '../log.js';
import { type DecodedTx, EventDecodeError, undecodableMessage } from './decode.js';

/** The module each watched contract must run; null: none is pinned, so every undecodable event fails closed. */
export type PinnedModules = Readonly<Record<EventSource, string | null>>;

/** The pins the indexer applies: the registry modules tab_bureau pins, and the expected bureau module. */
export function pinnedModules(expectedBureauModule: string | null): PinnedModules {
  return { bureau: expectedBureauModule, cis8: TESTNET_CIS8_MODULE_HEX, cis8004: TESTNET_CIS8004_MODULE_HEX };
}

/** An undecodable event that may come from a pinned module: the job stops (fatal, see follower.isFatal). */
export class UndecodableEventError extends EventDecodeError {
  override readonly name = 'UndecodableEventError';
}

/** An undecodable event from history before the pinned module, as stored in `undecodable_events`. */
export interface UndecodableRecord {
  readonly source: EventSource;
  readonly blockHeight: bigint;
  readonly blockHash: string;
  readonly txHash: string;
  readonly txIndex: number;
  readonly eventIndex: number;
  /** The module the contract ran when the transaction started. */
  readonly moduleRef: string;
  readonly rawHex: string;
  readonly error: string;
  readonly origin: 'chain' | 'backfill';
}

export interface UndecodablePolicyDeps {
  readonly chain: ChainPort;
  readonly watched: WatchedContracts;
  readonly pinned: PinnedModules;
  readonly log: Logger;
}

const short = (m: string): string => `${m.slice(0, 8)}…`;

export class UndecodablePolicy {
  readonly #deps: UndecodablePolicyDeps;
  /** `<index,subindex>@height` → module (or null), bounded; it is read only when an event does not decode. */
  readonly #modules = new Map<string, string | null>();

  constructor(deps: UndecodablePolicyDeps) {
    this.#deps = deps;
  }

  async #moduleAt(contract: ContractRef, height: bigint): Promise<string | null> {
    const key = `${contract.index},${contract.subindex}@${height}`;
    if (this.#modules.has(key)) return this.#modules.get(key) ?? null;
    const { chain } = this.#deps;
    const m = await chain.instanceModule(contract, await chain.blockAt(height));
    if (this.#modules.size >= 256) this.#modules.clear();
    this.#modules.set(key, m);
    return m;
  }

  /**
   * Classifies every undecodable event of one block. Returns the records to store (history before
   * the pinned module); throws {@link UndecodableEventError} for the first event that must fail closed.
   * `anchor` is a height at or above the block's at which the contract must run its pinned module.
   */
  async resolve(
    block: { readonly height: bigint; readonly hash: string },
    txs: readonly DecodedTx[],
    anchor: bigint,
    origin: UndecodableRecord['origin'],
  ): Promise<UndecodableRecord[]> {
    const out: UndecodableRecord[] = [];
    for (const d of txs) {
      for (const u of d.undecodable) {
        const verdict = await this.#classify(u.source, block.height, txs, d, anchor);
        const what = undecodableMessage(d.tx.hash, u);
        if ('halt' in verdict) throw new UndecodableEventError(`${what} (fail closed: ${verdict.halt})`);
        this.#deps.log('warn', 'undecodable event recorded', {
          source: u.source,
          height: block.height.toString(),
          tx: d.tx.hash,
          eventIndex: u.index,
          module: verdict.module,
          error: u.error.slice(0, 200),
        });
        out.push({
          source: u.source,
          blockHeight: block.height,
          blockHash: block.hash,
          txHash: d.tx.hash,
          txIndex: d.tx.index,
          eventIndex: u.index,
          moduleRef: verdict.module,
          rawHex: u.rawHex,
          error: u.error.slice(0, 500),
          origin,
        });
      }
    }
    return out;
  }

  async #classify(source: EventSource, height: bigint, txs: readonly DecodedTx[], d: DecodedTx, anchor: bigint): Promise<{ halt: string } | { module: string }> {
    const pinned = this.#deps.pinned[source];
    if (pinned === null) return { halt: `no module is pinned for ${source}` };
    if (anchor < height) return { halt: `anchor height ${anchor} is below the block` };
    const contract = this.#deps.watched[source];
    let module: string | null;
    if (d.initialized?.source === source) {
      module = d.initialized.moduleRef;
    } else {
      module = height === 0n ? null : await this.#moduleAt(contract, height - 1n);
      for (const e of txs) {
        if (e === d) break;
        for (const up of e.upgrades) if (up.source === source) module = up.to;
      }
    }
    if (module === null) return { halt: 'the module that logged it is not known' };
    const touched = new Set([module, ...d.upgrades.filter((up) => up.source === source).flatMap((up) => [up.from, up.to])]);
    if (touched.has(pinned)) return { halt: `${source} ran the pinned module ${short(pinned)}` };
    const later = await this.#moduleAt(contract, anchor);
    if (later !== pinned) return { halt: `${source} runs ${later === null ? 'no module' : short(later)} at ${anchor}, not the pinned ${short(pinned)}` };
    return { module };
  }
}

/** Stores records idempotently; returns how many were new. */
export async function recordUndecodable(q: Queryable, records: readonly UndecodableRecord[]): Promise<number> {
  let added = 0;
  for (const r of records) {
    const rows = await q.query(
      `INSERT INTO undecodable_events (source, block_height, block_hash, tx_hash, tx_index, event_index, module_ref, raw_hex, error, origin)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (block_height, tx_hash, source, event_index) DO NOTHING RETURNING 1`,
      [r.source, r.blockHeight.toString(), r.blockHash, r.txHash, r.txIndex, r.eventIndex, r.moduleRef, r.rawHex, r.error, r.origin],
    );
    added += rows.length;
  }
  return added;
}

/** How many undecodable events from history before a pinned module are recorded. */
export async function countUndecodable(q: Queryable): Promise<number> {
  const rows = await q.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM undecodable_events');
  return Number(rows[0]?.n ?? '0');
}
