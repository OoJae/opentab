/**
 * The facilitator stops in the middle of a transaction and a new process takes over the same
 * ledger and node. A stop is simulated by a chain hook that never returns: the old process never
 * runs another line, exactly like a killed one, and a new facilitator is built over the same
 * Postgres (PGlite) ledger and the same fake node.
 *
 * What must hold after the restart: nothing is submitted twice, the settlement is not lost (the
 * buyer's retry of the same request gets that transaction's outcome), and the ledger converges
 * (recover() at start records every outcome without waiting for a retry).
 */
import { encodePruneExpiredParams, toHex } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TxOutcome } from '../src/chain/port.js';
import { accounts, CCD, clientTx, closeFor, json, makeHarness, settleParameter, type Harness } from './helpers/harness.js';

/** A hook that never returns: the process holding it is, for every purpose, stopped. */
const stop = (): Promise<void> => new Promise<void>(() => {});

async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Row {
  status: string;
  tx_hash: string | null;
  error_code: string | null;
}

async function rows(h: Harness): Promise<Row[]> {
  return (await h.sql.query<Row>('SELECT status, tx_hash, error_code FROM sponsored_tx ORDER BY id')).rows;
}

describe('a facilitator restarted in the middle of a redemption', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  const redeemBody = async (): Promise<{ tabId: string; transaction: string }> => ({
    tabId: '1',
    transaction: await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD }),
  });

  /** Sends the redemption to the current process, which stops at the armed hook and never answers. */
  async function crash(body: unknown, path = '/redeem'): Promise<void> {
    void h.post(path, body).catch(() => undefined);
  }

  it('stopped after the node took the settleTab, before the ledger recorded it: the retry gets that transaction, sent once', async () => {
    const body = await redeemBody();
    h.chain.afterSend = stop;
    await crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;

    const restarted = await makeHarness({ restartOn: h.chain });
    const res = await restarted.post('/redeem', body);
    const reply = await json(res);
    expect({ status: res.status, reply }).toEqual({
      status: 200,
      reply: { txHash: h.chain.sent[0]!.hash, blockHash: 'b'.repeat(64), amount: (5n * CCD).toString() },
    });
    expect(h.chain.sent).toHaveLength(1);
    expect(await restarted.ledger.findByTxHash(h.chain.sent[0]!.hash)).toMatchObject({
      kind: 'redeem',
      status: 'finalized',
      paidCalls: 3n,
      amountMicroCcd: 5n * CCD,
      costMicroCcd: 150_000n,
    });
    // Any further retry replays the record.
    expect(await json(await restarted.post('/redeem', body))).toEqual(reply);
    expect(h.chain.sent).toHaveLength(1);
    expect(await rows(restarted)).toHaveLength(1);
  });

  it('recover() at start records the outcome of a settleTab the stopped process submitted, without any retry', async () => {
    const body = await redeemBody();
    h.chain.afterSend = stop;
    await crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    const hash = h.chain.sent[0]!.hash;
    expect(await rows(restarted)).toEqual([{ status: 'finalized', tx_hash: hash, error_code: null }]);
    expect(await restarted.ledger.totals()).toMatchObject({ onChain: 1n, paidCalls: 3n, costMicroCcd: 150_000n });
    // The buyer's late retry gets the recorded answer; nothing is sent again.
    const res = await restarted.post('/redeem', body);
    expect(res.status).toBe(200);
    expect((await json(res))['txHash']).toBe(hash);
    expect(h.chain.sent).toHaveLength(1);
    // A second recovery finds nothing left to do.
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 0, pending: 0 });
  });

  it('stopped before submission: recover() releases the reservation the node never saw, and the retry submits it once', async () => {
    const body = await redeemBody();
    h.chain.beforeSend = stop;
    await crash(body);
    await until('the reservation', async () => (await rows(h)).length === 1);
    h.chain.beforeSend = null;
    expect(h.chain.sent).toHaveLength(0);

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 1, pending: 0 });
    expect(await restarted.ledger.spentToday({ owner: accounts.owner.address })).toBe(0n);
    const res = await restarted.post('/redeem', body);
    expect(res.status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
    expect((await json(res))['txHash']).toBe(h.chain.sent[0]!.hash);
    expect((await rows(restarted)).map((r) => r.status)).toEqual(['finalized']);
  });

  it('stopped while waiting for finalization: recover() records the outcome', async () => {
    const body = await redeemBody();
    const wait = h.chain.waitForFinalization.bind(h.chain);
    h.chain.waitForFinalization = async (): Promise<TxOutcome> => {
      await stop();
      throw new Error('unreachable');
    };
    await crash(body);
    await until('the submitted record', async () => (await rows(h))[0]?.status === 'submitted');
    h.chain.waitForFinalization = wait;

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    expect((await rows(restarted)).map((r) => r.status)).toEqual(['finalized']);
    expect(h.chain.sent).toHaveLength(1);
  });

  it('the node took the transaction but its answer was lost: the transaction is followed to its outcome, not released', async () => {
    const body = await redeemBody();
    h.chain.lostAnswer = new Error('deadline exceeded');
    const res = await h.post('/redeem', body);
    expect(res.status).toBe(200);
    expect((await json(res))['txHash']).toBe(h.chain.sent[0]!.hash);
    expect(h.chain.sent).toHaveLength(1);
    expect((await rows(h)).map((r) => r.status)).toEqual(['finalized']);
  });

  it('while the node cannot say whether it has the transaction, the reservation is kept and a later retry resolves it', async () => {
    const body = await redeemBody();
    h.chain.afterSend = stop;
    await crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;

    const restarted = await makeHarness({ restartOn: h.chain });
    h.chain.statusDown = true;
    const res = await restarted.post('/redeem', body);
    expect(res.status).toBe(503);
    expect((await json(res))['error']).toBe('chain_unavailable');
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 0, pending: 1 });
    expect(await rows(restarted)).toEqual([{ status: 'reserved', tx_hash: h.chain.sent[0]!.hash, error_code: null }]);

    h.chain.statusDown = false;
    const retry = await restarted.post('/redeem', body);
    expect(retry.status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
  });

  it('a relayed pruneExpired is not sent twice after a restart between submission and record', async () => {
    const body = { entrypoint: 'pruneExpired', parameter: toHex(encodePruneExpiredParams([{ kind: 'account', account: accounts.owner.raw }])) };
    h.chain.afterSend = stop;
    await crash(body, '/relay');
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;

    const restarted = await makeHarness({ restartOn: h.chain });
    const res = await restarted.post('/relay', body);
    expect(res.status).toBe(200);
    expect((await json(res))['txHash']).toBe(h.chain.sent[0]!.hash);
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.nonceOf(accounts.relay.address)).toBe(2n);
  });

  it('recover() at start also records a relayed transaction the stopped process submitted, without any retry', async () => {
    const body = { entrypoint: 'pruneExpired', parameter: toHex(encodePruneExpiredParams([{ kind: 'account', account: accounts.owner.raw }])) };
    h.chain.afterSend = stop;
    await crash(body, '/relay');
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    expect(await rows(restarted)).toEqual([{ status: 'finalized', tx_hash: h.chain.sent[0]!.hash, error_code: null }]);
    expect(h.chain.sent).toHaveLength(1);
  });
});
