/**
 * `Chain.tx` when the node's two reads disagree: the verify kit reads a transaction finalized while
 * the node's block item status does not (yet) say so, as when a reconnect lands on a backend that
 * lags behind. The transaction went out, so the runner asks again until its deadline. Fake node.
 */
import { TransactionStatusEnum, TransactionSummaryType } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import type { TxRecord, VerifyChain } from '@useopentab/cli';
import { describe, expect, it } from 'vitest';
import { Chain } from '../src/chain.js';
import { ACCOUNTS } from '../src/config.js';

const HASH = 'ab'.repeat(32);

const TX: TxRecord = {
  hash: HASH,
  blockHash: 'cd'.repeat(32),
  blockHeight: 100n,
  parentBlock: 'ef'.repeat(32),
  blockTime: 1_795_000_000_000n,
  type: 'update',
  sender: ACCOUNTS.CI_OWNER,
  sponsor: null,
  costMicroCcd: 2_500n,
  ok: true,
  rejectReason: null,
  rejectCode: null,
  calls: [],
  interruptedEvents: [],
  transfers: [],
  accountTransfer: null,
  registeredData: null,
};

const COMMITTED = { status: TransactionStatusEnum.Committed, outcomes: [] };
const FINALIZED = {
  status: TransactionStatusEnum.Finalized,
  outcome: { blockHash: TX.blockHash, summary: { type: TransactionSummaryType.AccountTransaction, index: 4n, energyCost: { value: 1_234n } } },
};
/** Finalized, with a summary the SDK could not decode (`Unknown`, i.e. null). */
const FINALIZED_UNKNOWN = { status: TransactionStatusEnum.Finalized, outcome: { blockHash: TX.blockHash, summary: null } };

/** A Chain whose verify kit reads {@link TX} finalized and whose node answers `statuses` in turn (the last one repeated). */
function chainWith(statuses: readonly unknown[]): { chain: Chain; asked: () => number } {
  let n = 0;
  const grpc = { getBlockItemStatus: async () => statuses[Math.min(n++, statuses.length - 1)] } as unknown as ConcordiumGRPCNodeClient;
  const chain = new Chain(grpc);
  const verify: Pick<VerifyChain, 'transaction'> = { transaction: async () => ({ status: 'finalized', tx: TX }) };
  (chain as unknown as { verify: Pick<VerifyChain, 'transaction'> }).verify = verify;
  return { chain, asked: () => n };
}

describe('Chain.tx', () => {
  it('asks again while the node does not yet report the transaction finalized', async () => {
    const { chain, asked } = chainWith([COMMITTED, COMMITTED, FINALIZED]);
    const facts = await chain.tx(HASH, 10_000, 1);
    expect(asked()).toBe(3);
    expect(facts.energy).toBe(1_234n);
    expect(facts.txIndex).toBe(4n);
    expect(facts.bureauEvents).toEqual([]);
  });

  it('stops at the deadline, saying what the node reported', async () => {
    await expect(chainWith([COMMITTED]).chain.tx(HASH, 20, 1)).rejects.toThrow(`transaction ${HASH} is finalized for the verify kit, but committed in the node's block item status after 0 s`);
    await expect(chainWith([FINALIZED_UNKNOWN]).chain.tx(HASH, 20, 1)).rejects.toThrow('finalized, but the node reports a summary this SDK does not know');
  });
});
