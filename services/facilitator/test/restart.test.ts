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
import { encodePruneExpiredParams, TESTNET_CAIP2, toHex } from '@opentab/codec';
import { expiredStanding, standingId } from './helpers/fakeChain.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TxOutcome } from '../src/chain/port.js';
import { payment } from './helpers/exactPayment.js';
import { accounts, ageRows, CCD, clientTx, closeFor, json, makeHarness, settleParameter, type Harness } from './helpers/harness.js';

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

/** A gate a test opens by hand: `wait()` holds until `open()`. */
function gate(): { wait: () => Promise<void>; open: () => void; waiting: () => boolean } {
  let open!: () => void;
  let waiting = false;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    wait: async () => {
      waiting = true;
      await opened;
    },
    open: () => open(),
    waiting: () => waiting,
  };
}

/** Lets every pending callback run (several turns of the event loop). */
async function settleDown(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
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
    // The process stopped long ago (a fresh reservation may still be another process's).
    await ageRows(h.sql);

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
    const key = standingId({ kind: 'account', account: accounts.owner.raw });
    h.chain.standings.set(key, expiredStanding());
    // The node prunes the key: after the restart it is no longer prunable, and the retry must
    // follow the transaction it already sent rather than check the key again.
    h.chain.onUpdate = (receiveName) => {
      if (receiveName === 'tab_bureau.pruneExpired') h.chain.standings.delete(key);
    };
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
    h.chain.standings.set(standingId({ kind: 'account', account: accounts.owner.raw }), expiredStanding());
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

describe('recover() runs each row in its sender queue', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  /**
   * Holds every node status read until the gate opens, and counts the status reads and
   * finalization waits that start.
   */
  function instrument(): { held: ReturnType<typeof gate>; reads: () => number; waits: () => number } {
    const held = gate();
    let reads = 0;
    let waits = 0;
    const status = h.chain.transactionStatus.bind(h.chain);
    const wait = h.chain.waitForFinalization.bind(h.chain);
    h.chain.transactionStatus = async (txHash: string) => {
      reads++;
      await held.wait();
      return status(txHash);
    };
    h.chain.waitForFinalization = async (txHash: string): Promise<TxOutcome> => {
      waits++;
      return wait(txHash);
    };
    return { held, reads: () => reads, waits: () => waits };
  }

  it('a retry of the same redemption waits while recovery resolves its row, then replays that outcome; nothing is asked or sent twice', async () => {
    const body = { tabId: '1', transaction: await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD }) };
    h.chain.afterSend = stop;
    void h.post('/redeem', body).catch(() => undefined);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;
    const hash = h.chain.sent[0]!.hash;

    const restarted = await makeHarness({ restartOn: h.chain });
    const node = instrument();
    // Recovery asks the node about the row's recorded hash and is held there.
    const recovering = restarted.facilitator.recover();
    await until('recovery asking the node', () => node.held.waiting());
    // The buyer's retry of the same request arrives meanwhile: it queues behind the recovery of its
    // row (the sender's queue) and asks the node nothing.
    let answered = false;
    const retry = restarted.post('/redeem', body).then(async (res) => {
      answered = true;
      return { status: res.status, body: await json(res) };
    });
    await settleDown();
    expect(answered).toBe(false);
    expect([node.reads(), node.waits()]).toEqual([1, 0]);
    expect(await rows(restarted)).toEqual([{ status: 'reserved', tx_hash: hash, error_code: null }]);

    node.held.open();
    expect(await recovering).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    expect(await retry).toEqual({ status: 200, body: { txHash: hash, blockHash: 'b'.repeat(64), amount: (5n * CCD).toString() } });
    // The retry replayed the record recovery wrote: one status read, one finalization wait, one submission.
    expect([node.reads(), node.waits()]).toEqual([1, 1]);
    expect(h.chain.sent).toHaveLength(1);
    expect(await rows(restarted)).toEqual([{ status: 'finalized', tx_hash: hash, error_code: null }]);
  });

  it("an exact payment's retry waits for the recovery of its row too", async () => {
    const body = await payment(h);
    h.chain.afterSend = stop;
    void h.post('/settle', body).catch(() => undefined);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;
    const hash = h.chain.sent[0]!.hash;

    const restarted = await makeHarness({ restartOn: h.chain });
    const node = instrument();
    const recovering = restarted.facilitator.recover();
    await until('recovery asking the node', () => node.held.waiting());
    let answered = false;
    const retry = restarted.post('/settle', body).then(async (res) => {
      answered = true;
      return json(res);
    });
    await settleDown();
    expect(answered).toBe(false);
    expect([node.reads(), node.waits()]).toEqual([1, 0]);
    node.held.open();
    expect(await recovering).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    expect(await retry).toEqual({ success: true, network: TESTNET_CAIP2, transaction: hash, payer: accounts.buyer.address });
    expect([node.reads(), node.waits()]).toEqual([1, 1]);
    expect(h.chain.sent).toHaveLength(1);
  });
});

describe('a facilitator restarted in the middle of an x402 exact settlement', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  /** Sends the settlement to the current process, which stops at the armed hook and never answers. */
  function crash(body: unknown): void {
    void h.post('/settle', body).catch(() => undefined);
  }

  it('stopped after the node took the transfer, before anything was recorded: the hash was written ahead, and recover() records the settlement', async () => {
    const body = await payment(h);
    h.chain.afterSend = stop;
    crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;
    const hash = h.chain.sent[0]!.hash;
    // The stopped process wrote the transaction hash before it submitted.
    expect(await rows(h)).toEqual([{ status: 'reserved', tx_hash: hash, error_code: null }]);

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    expect(await restarted.ledger.findByTxHash(hash)).toMatchObject({ kind: 'exact', status: 'finalized', paidCalls: 1n, amountMicroCcd: 50_000n, costMicroCcd: 150_000n });
    // The resource server's retry of the same payment gets the settlement; /verify reports it settled.
    const settled = { success: true, network: TESTNET_CAIP2, transaction: hash, payer: accounts.buyer.address };
    expect(await json(await restarted.post('/settle', body))).toEqual(settled);
    expect(await json(await restarted.post('/verify', body))).toMatchObject({ isValid: true, extra: { settled: true, transaction: hash } });
    // One transfer: the seller was paid once, and nothing was sent again.
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.balanceOf(accounts.seller.address)).toBe(1_000_050_000n);
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 0, pending: 0 });
  });

  it('stopped after the node took the transfer: a retry of the same payment (before any recovery) resumes it instead of sending it again', async () => {
    const body = await payment(h);
    h.chain.afterSend = stop;
    crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;
    const hash = h.chain.sent[0]!.hash;

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await json(await restarted.post('/settle', body))).toEqual({ success: true, network: TESTNET_CAIP2, transaction: hash, payer: accounts.buyer.address });
    expect(h.chain.sent).toHaveLength(1);
    expect(await rows(restarted)).toEqual([{ status: 'finalized', tx_hash: hash, error_code: null }]);
  });

  it('stopped before submission: recover() releases the reservation, and the retry transfers once', async () => {
    const body = await payment(h);
    h.chain.beforeSend = stop;
    crash(body);
    await until('the reservation', async () => (await rows(h)).length === 1 && (await rows(h))[0]!.tx_hash !== null);
    h.chain.beforeSend = null;
    expect(h.chain.sent).toHaveLength(0);
    await ageRows(h.sql);

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 1, pending: 0 });
    expect(await restarted.ledger.spentToday({ owner: accounts.buyer.address })).toBe(0n);
    const res = await json(await restarted.post('/settle', body));
    expect(res).toMatchObject({ success: true });
    expect(h.chain.sent).toHaveLength(1);
    expect(res['transaction']).toBe(h.chain.sent[0]!.hash);
    expect((await rows(restarted)).map((r) => r.status)).toEqual(['finalized']);
    expect(h.chain.balanceOf(accounts.seller.address)).toBe(1_000_050_000n);
  });

  it('stopped while waiting for finalization: recover() records the outcome, and the retry replays it', async () => {
    const body = await payment(h);
    const wait = h.chain.waitForFinalization.bind(h.chain);
    h.chain.waitForFinalization = async (): Promise<TxOutcome> => {
      await stop();
      throw new Error('unreachable');
    };
    crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.waitForFinalization = wait;
    const hash = h.chain.sent[0]!.hash;

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    expect(await json(await restarted.post('/settle', body))).toEqual({ success: true, network: TESTNET_CAIP2, transaction: hash, payer: accounts.buyer.address });
    expect(h.chain.sent).toHaveLength(1);
  });

  it('a transfer rejected on chain is recorded as a failed settlement that names it', async () => {
    const body = await payment(h);
    h.chain.rejectNext = -1;
    h.chain.afterSend = stop;
    crash(body);
    await until('the submission', () => h.chain.sent.length === 1);
    h.chain.afterSend = null;
    const hash = h.chain.sent[0]!.hash;

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 1, released: 0, pending: 0 });
    // The same reason the first attempt answers (exact.test.ts), not one that depends on the restart.
    expect(await json(await restarted.post('/settle', body))).toMatchObject({
      success: false,
      errorReason: 'transaction_rejected',
      errorMessage: 'the transfer was rejected on chain: RejectedReceive',
      transaction: hash,
      payer: accounts.buyer.address,
    });
    expect(h.chain.sent).toHaveLength(1);
  });

  it('a submission whose answer was lost is followed to its outcome, not released', async () => {
    const body = await payment(h);
    h.chain.lostAnswer = new Error('deadline exceeded');
    const res = await json(await h.post('/settle', body));
    expect(res).toMatchObject({ success: true, transaction: h.chain.sent[0]!.hash });
    expect(h.chain.sent).toHaveLength(1);
    expect((await rows(h)).map((r) => r.status)).toEqual(['finalized']);
  });

  it('a submission whose answer was lost while the node cannot say whether it took the transfer keeps the reservation and its hash; a retry resolves it', async () => {
    const body = await payment(h);
    h.chain.lostAnswer = new Error('deadline exceeded');
    h.chain.statusDown = true;
    const first = await json(await h.post('/settle', body));
    expect(h.chain.sent).toHaveLength(1);
    const hash = h.chain.sent[0]!.hash;
    // Not released: the transfer may be on chain, so the row keeps its hash for the retry.
    expect(first).toMatchObject({ success: false, errorReason: 'chain_unavailable', transaction: hash });
    expect(await rows(h)).toEqual([{ status: 'reserved', tx_hash: hash, error_code: null }]);

    h.chain.statusDown = false;
    expect(await json(await h.post('/settle', body))).toEqual({ success: true, network: TESTNET_CAIP2, transaction: hash, payer: accounts.buyer.address });
    expect(h.chain.sent).toHaveLength(1);
    expect((await rows(h)).map((r) => r.status)).toEqual(['finalized']);
    expect(h.chain.balanceOf(accounts.seller.address)).toBe(1_000_050_000n);
  });
});

describe('a deploy: the new process starts while the previous one still serves', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  const redeemBody = async (): Promise<{ tabId: string; transaction: string }> => ({
    tabId: '1',
    transaction: await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD }),
  });

  /** Holds the old process just before it records the hash of its reserved transaction. */
  function holdBeforeSending(): ReturnType<typeof gate> {
    const held = gate();
    const sending = h.ledger.sending.bind(h.ledger);
    h.ledger.sending = async (id, txHash) => {
      await held.wait();
      return sending(id, txHash);
    };
    return held;
  }

  it("recover() leaves a fresh reservation alone: it may be the old process's, about to be sent", async () => {
    const held = holdBeforeSending();
    const body = await redeemBody();
    const old = h.post('/redeem', body);
    await until('the reservation', () => held.waiting());

    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 0, pending: 1 });
    expect((await rows(restarted)).map((r) => r.status)).toEqual(['reserved']);
    // A retry that reaches the new process meanwhile is told to come back, and nothing is sent twice.
    const retry = await restarted.post('/redeem', body);
    expect(retry.status).toBe(409);
    expect((await json(retry))['error']).toBe('request_in_progress');

    // The old process goes on and lands it; the next recovery has nothing left to do.
    held.open();
    expect((await old).status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 0, pending: 0 });
    expect(await json(await restarted.post('/redeem', body))).toMatchObject({ txHash: h.chain.sent[0]!.hash });
  });

  it('once older than the grace period, an unsent reservation is released', async () => {
    const held = holdBeforeSending();
    const body = await redeemBody();
    void h.post('/redeem', body).catch(() => undefined);
    await until('the reservation', () => held.waiting());
    const restarted = await makeHarness({ restartOn: h.chain });
    expect(await restarted.facilitator.recover()).toMatchObject({ released: 0, pending: 1 });
    await ageRows(h.sql, '3 minutes');
    expect(await restarted.facilitator.recover()).toMatchObject({ released: 1, pending: 0 });
  });

  it('a reservation the old process starts sending while recovery reads it is not released under it', async () => {
    const held = holdBeforeSending();
    const body = await redeemBody();
    const old = h.post('/redeem', body);
    await until('the reservation', () => held.waiting());
    // The old process has been stalled for longer than the grace period.
    await ageRows(h.sql, '3 minutes');
    // Once it has recorded its hash, the old process stops just before the node takes the transaction.
    const atNode = gate();
    h.chain.beforeSend = atNode.wait;

    const restarted = await makeHarness({ restartOn: h.chain });
    // Recovery reads the row (no hash yet); the old process records its hash before the release lands.
    const release = restarted.ledger.release.bind(restarted.ledger);
    restarted.ledger.release = async (...args) => {
      held.open();
      await until('the old process to record its hash', () => atNode.waiting());
      return release(...args);
    };
    expect(await restarted.facilitator.recover()).toEqual({ finalized: 0, rejected: 0, released: 0, pending: 1 });
    expect((await rows(h)).map((r) => r.status)).toEqual(['reserved']);

    // The old process lands it, and the ledger records it.
    h.chain.beforeSend = null;
    atNode.open();
    expect((await old).status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
    expect((await rows(h)).map((r) => [r.status, r.tx_hash])).toEqual([['finalized', h.chain.sent[0]!.hash]]);
    expect(await json(await restarted.post('/redeem', body))).toMatchObject({ txHash: h.chain.sent[0]!.hash });
  });

  it('a reservation the new process released is never sent by the old one', async () => {
    const held = holdBeforeSending();
    const body = await redeemBody();
    const old = h.post('/redeem', body);
    await until('the reservation', () => held.waiting());
    const restarted = await makeHarness({ restartOn: h.chain, policy: { recoveryGraceMs: 0 } });
    expect(await restarted.facilitator.recover()).toMatchObject({ released: 1 });

    held.open();
    const res = await old;
    expect(res.status).toBe(409);
    expect((await json(res))['error']).toBe('reservation_released');
    expect(h.chain.sent).toHaveLength(0);
    // The buyer's retry settles it once.
    expect((await restarted.post('/redeem', body)).status).toBe(200);
    expect(h.chain.sent).toHaveLength(1);
  });

  it('an x402 exact reservation the new process released is never sent by the old one', async () => {
    const held = holdBeforeSending();
    const body = await payment(h);
    const old = h.post('/settle', body);
    await until('the reservation', () => held.waiting());
    const restarted = await makeHarness({ restartOn: h.chain, policy: { recoveryGraceMs: 0 } });
    expect(await restarted.facilitator.recover()).toMatchObject({ released: 1 });

    held.open();
    expect(await json(await old)).toMatchObject({ success: false, errorReason: 'reservation_released', transaction: '' });
    expect(h.chain.sent).toHaveLength(0);
    expect(await json(await restarted.post('/settle', body))).toMatchObject({ success: true });
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.balanceOf(accounts.seller.address)).toBe(1_000_050_000n);
  });
});
