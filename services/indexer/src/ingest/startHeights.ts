/**
 * Where following starts: the block of the tab_bureau init transaction (docs/deployments), and the
 * CIS-8 instance's creation block for the backfill (binary search on instance existence). Both are
 * stored on first start; environment overrides win. The follower cursor starts just before the
 * bureau's block.
 */
import type { ChainPort, ContractRef } from '../chain/types.js';
import { getKvBigint, KV, setKv } from '../db/kv.js';
import type { Sql } from '../db/sql.js';

export interface StartHeights {
  readonly bureauStart: bigint;
  readonly cis8Start: bigint;
}

export interface StartHeightInputs {
  readonly bureauInitTx: string;
  readonly cis8: ContractRef;
  readonly bureauStartOverride: bigint | null;
  readonly cis8StartOverride: bigint | null;
}

/** The first height at which `contract` exists, searching [0, hi] (it must exist at hi). */
export async function creationHeight(chain: ChainPort, contract: ContractRef, hi: bigint): Promise<bigint> {
  if (!(await chain.instanceExists(contract, await chain.blockAt(hi)))) throw new Error(`contract <${contract.index},${contract.subindex}> does not exist at height ${hi}`);
  let lo = 0n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await chain.instanceExists(contract, await chain.blockAt(mid))) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

export async function resolveStartHeights(sql: Sql, chain: ChainPort, inputs: StartHeightInputs): Promise<StartHeights> {
  let bureauStart = inputs.bureauStartOverride ?? (await getKvBigint(sql, KV.bureauStartHeight));
  if (bureauStart === null) {
    const block = await chain.finalizedTxBlock(inputs.bureauInitTx);
    if (block === null) throw new Error(`the tab_bureau init transaction ${inputs.bureauInitTx} is not finalized`);
    bureauStart = (await chain.blockInfo(block)).height;
  }
  await setKv(sql, KV.bureauStartHeight, bureauStart.toString());
  let cis8Start = inputs.cis8StartOverride ?? (await getKvBigint(sql, KV.cis8StartHeight));
  if (cis8Start === null) cis8Start = await creationHeight(chain, inputs.cis8, bureauStart);
  await setKv(sql, KV.cis8StartHeight, cis8Start.toString());
  if ((await getKvBigint(sql, KV.followHeight)) === null) await setKv(sql, KV.followHeight, (bureauStart - 1n).toString());
  return { bureauStart, cis8Start };
}
