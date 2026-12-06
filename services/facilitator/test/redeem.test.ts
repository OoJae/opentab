import { contractAddress, testnetGenesis } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { decodeSponsoredTransaction, encodeTransactionV1 } from '../src/tx/wire.js';
import { testAccount } from './helpers/accounts.js';
import {
  accounts,
  BUREAU,
  CCD,
  clientTx,
  closeFor,
  json,
  makeHarness,
  OTHER_BUREAU,
  settleParameter,
  tabFixture,
  TAB_ID,
  type Harness,
} from './helpers/harness.js';

const SETTLE = 'tab_bureau.settleTab';

describe('POST /redeem', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function redeemTx(overrides: Partial<Parameters<typeof clientTx>[1]> = {}, close = closeFor([[0, 3n, 5n * CCD]])) {
    return clientTx(h.chain, { parameter: settleParameter(close), amount: 5n * CCD, ...overrides });
  }

  async function expectError(body: unknown, status: number, code: string) {
    const res = await h.post('/redeem', body);
    const payload = await json(res);
    expect({ status: res.status, error: payload['error'] }).toEqual({ status, error: code });
    return payload;
  }

  it('co-signs, submits, waits and answers txHash, blockHash and amount', async () => {
    const transaction = await redeemTx();
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body['amount']).toBe((5n * CCD).toString());
    expect(body['blockHash']).toBe('b'.repeat(64));
    expect(h.chain.sent).toHaveLength(1);
    const sent = h.chain.sent[0]!;
    expect(body['txHash']).toBe(sent.hash);
    expect(sent.receiveName).toBe(SETTLE);
    // The dry run used the buyer wallet as invoker and the recomputed amount.
    expect(h.chain.dryRuns[0]).toMatchObject({ invoker: accounts.buyer.address, receiveName: SETTLE, amount: 5n * CCD });
    const row = await h.ledger.findByTxHash(sent.hash);
    expect(row).toMatchObject({ kind: 'redeem', status: 'finalized', owner: accounts.owner.address, paidCalls: 3n, amountMicroCcd: 5n * CCD });
    // The actual fee replaced the estimate: 3 000 NRG at the test rates.
    expect(row?.costMicroCcd).toBe(150_000n);
    expect(row?.costMicroEur).toBe(3_000n);
  });

  it('answers a replayed redeem from the ledger without a second submission', async () => {
    const transaction = await redeemTx();
    const first = await json(await h.post('/redeem', { tabId: '1', transaction }));
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual(first);
    expect(h.chain.sent).toHaveLength(1);
  });

  it('rejects a new transaction for an already settled close (nothing due)', async () => {
    await h.post('/redeem', { tabId: '1', transaction: await redeemTx() });
    await expectError({ tabId: '1', transaction: await redeemTx() }, 422, 'nothing_due');
  });

  it('refuses the same transaction under another tab id as a conflict', async () => {
    const transaction = await redeemTx();
    await h.post('/redeem', { tabId: '1', transaction });
    await expectError({ tabId: '2', transaction }, 409, 'request_conflict');
  });

  it('settles a multi-lane close and counts the receipted calls', async () => {
    h.chain.tabs.set(TAB_ID, {
      ...tabFixture(),
      lanes: [
        { seq: 2n, chargedCumulative: 2n * CCD },
        { seq: 0n, chargedCumulative: 0n },
        { seq: 5n, chargedCumulative: 1n * CCD },
        { seq: 0n, chargedCumulative: 0n },
      ],
      settledTotal: 3n * CCD,
    });
    const close = { ...closeFor([[0, 4n, 3n * CCD], [3, 2n, 2n * CCD]]), total: 6n * CCD };
    const transaction = await clientTx(h.chain, { parameter: settleParameter(close), amount: 3n * CCD });
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(200);
    expect((await json(res))['amount']).toBe((3n * CCD).toString());
    expect((await h.ledger.findByTxHash(h.chain.sent[0]!.hash))?.paidCalls).toBe(4n);
  });

  describe('negative matrix', () => {
    it('amount != due', async () => {
      const body = await expectError({ tabId: '1', transaction: await redeemTx({ amount: 4n * CCD }) }, 403, 'amount_mismatch');
      expect(body['due']).toBe((5n * CCD).toString());
    });

    it('not sponsored by us', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ sponsor: accounts.otherSponsor.address }) }, 403, 'not_sponsored_by_us');
    });

    it('sponsor as sender', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ sender: accounts.sponsor }) }, 403, 'sponsor_as_sender');
    });

    it('relay account as sender', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ sender: accounts.relay }) }, 403, 'sponsor_as_sender');
    });

    it('sponsor as payee (the tab pays our account)', async () => {
      h.chain.tabs.set(TAB_ID, { ...tabFixture(), sellerWallet: accounts.sponsor.raw });
      await expectError({ tabId: '1', transaction: await redeemTx() }, 403, 'sponsor_as_payee');
    });

    it('sender is not the buyer wallet', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ sender: accounts.stranger }) }, 403, 'sender_not_buyer');
    });

    it('sender is the owner when the line has a buyer wallet', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ sender: accounts.owner }) }, 403, 'sender_not_buyer');
    });

    it('the owner is the buyer when the line has no buyer wallet', async () => {
      const line = h.chain.lines.get(1n)!;
      h.chain.lines.set(1n, { ...line, buyerWallet: null });
      const res = await h.post('/redeem', { tabId: '1', transaction: await redeemTx({ sender: accounts.owner }) });
      expect(res.status).toBe(200);
    });

    it('expired transaction', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ expiry: BigInt(Math.floor(Date.now() / 1000) - 1) }) }, 400, 'transaction_expired');
    });

    it('expiry too far in the future', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ expiry: BigInt(Math.floor(Date.now() / 1000) + 3600) }) }, 400, 'expiry_too_far');
    });

    it('energy over cap', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ executionEnergy: 30_000n }) }, 403, 'energy_over_cap');
    });

    it('energy over dry run + margin', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ executionEnergy: 6_000n }) }, 403, 'energy_over_margin');
    });

    it('energy below the dry run', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ executionEnergy: 2_000n }) }, 400, 'energy_too_low');
    });

    it('wrong instance', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ contract: OTHER_BUREAU }) }, 403, 'wrong_instance');
    });

    it('entrypoint not allow-listed', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ receiveName: 'tab_bureau.openTab' }) }, 403, 'entrypoint_not_allowed');
    });

    it('a close for another bureau', async () => {
      const close = closeFor([[0, 3n, 5n * CCD]], { bureau: contractAddress(9n, 0n) });
      await expectError({ tabId: '1', transaction: await redeemTx({}, close) }, 403, 'wrong_domain');
    });

    it('a close for another genesis', async () => {
      const genesis = testnetGenesis();
      genesis[0] = 0x9d;
      await expectError({ tabId: '1', transaction: await redeemTx({}, closeFor([[0, 3n, 5n * CCD]], { genesis })) }, 403, 'wrong_domain');
    });

    it('tab id of the body differs from the close', async () => {
      await expectError({ tabId: '2', transaction: await redeemTx() }, 400, 'tab_id_mismatch');
    });

    it('unknown tab', async () => {
      h.chain.tabs.delete(TAB_ID);
      await expectError({ tabId: '1', transaction: await redeemTx() }, 404, 'tab_not_found');
    });

    it('closed tab', async () => {
      h.chain.tabs.set(TAB_ID, { ...tabFixture(), status: 'Closed' });
      await expectError({ tabId: '1', transaction: await redeemTx() }, 409, 'tab_closed');
    });

    it('close total does not match the lanes', async () => {
      const close = { ...closeFor([[0, 3n, 5n * CCD]]), total: 6n * CCD };
      await expectError({ tabId: '1', transaction: await redeemTx({ amount: 6n * CCD }, close) }, 422, 'total_mismatch');
    });

    it('a lane that regresses', async () => {
      h.chain.tabs.set(TAB_ID, { ...tabFixture(), lanes: tabFixture().lanes.map((l, i) => (i === 0 ? { seq: 9n, chargedCumulative: 1n } : l)), settledTotal: 1n });
      await expectError({ tabId: '1', transaction: await redeemTx() }, 422, 'lane_regressed');
    });

    it('a lane beyond max_lanes', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({}, closeFor([[7, 3n, 5n * CCD]])) }, 422, 'lane_out_of_range');
    });

    it('lanes out of order', async () => {
      const close = closeFor([[1, 1n, 1n * CCD], [0, 1n, 4n * CCD]]);
      await expectError({ tabId: '1', transaction: await redeemTx({}, close) }, 422, 'lanes_not_increasing');
    });

    it('a stale nonce', async () => {
      const body = await expectError({ tabId: '1', transaction: await redeemTx({ nonce: 7n }) }, 409, 'nonce_mismatch');
      expect(body['expectedNonce']).toBe('1');
    });

    it('a sender signature by another key', async () => {
      await expectError({ tabId: '1', transaction: await redeemTx({ signWith: accounts.stranger }) }, 403, 'invalid_sender_signature');
    });

    it('a dry run the contract rejects', async () => {
      h.chain.dryRunHandler = () => ({ ok: false, usedEnergy: 900n, rejectCode: -7321, reason: 'RejectedReceive' });
      const body = await expectError({ tabId: '1', transaction: await redeemTx() }, 422, 'dry_run_failed');
      expect(body).toMatchObject({ rejectCode: -7321, bureauError: 'CycleOutOfRange' });
      expect(h.chain.sent).toHaveLength(0);
    });

    it('a parameter that is not SettleTabParams', async () => {
      await expectError({ tabId: '1', transaction: await clientTx(h.chain, { parameter: new Uint8Array([1, 2, 3]), amount: 5n * CCD }) }, 400, 'invalid_parameter');
    });

    it('a transaction that already carries a sponsor signature', async () => {
      const decoded = decodeSponsoredTransaction(await redeemTx());
      const withSponsor = { ...decoded.finalized, signatures: { ...decoded.finalized.signatures, sponsor: { 0: { 0: 'ab'.repeat(64) } } } };
      await expectError({ tabId: '1', transaction: encodeTransactionV1(withSponsor) }, 400, 'sponsor_signature_present');
    });

    it('garbage, truncated and trailing bytes', async () => {
      const transaction = await redeemTx();
      await expectError({ tabId: '1', transaction: 'deadbeef' }, 400, 'invalid_transaction');
      await expectError({ tabId: '1', transaction: transaction.slice(0, -2) }, 400, 'invalid_transaction');
      await expectError({ tabId: '1', transaction: `${transaction}00` }, 400, 'invalid_transaction');
    });

    it('malformed bodies', async () => {
      const transaction = await redeemTx();
      await expectError({ tabId: 1, transaction }, 400, 'invalid_request');
      await expectError({ tabId: '18446744073709551616', transaction }, 400, 'invalid_request');
      await expectError({ tabId: '01', transaction }, 400, 'invalid_request');
      await expectError({ tabId: '1', transaction: transaction.toUpperCase() }, 400, 'invalid_request');
      await expectError({ tabId: '1', transaction, extra: true }, 400, 'invalid_request');
      await expectError('{not json', 400, 'invalid_json');
    });

    it('oversized body', async () => {
      const res = await h.post('/redeem', { tabId: '1', transaction: 'ab'.repeat(40_000) });
      expect(res.status).toBe(413);
      expect((await json(res))['error']).toBe('body_too_large');
    });

    it('wrong content type', async () => {
      const res = await h.post('/redeem', '{}', { 'content-type': 'text/plain' });
      expect(res.status).toBe(415);
    });
  });

  describe('budgets', () => {
    it('owner budget exceeded', async () => {
      h = await makeHarness({ policy: { ownerDailyMicroEur: 4_000n } });
      // The worst-case estimate of the first redeem fits; the actual fee of 3 000 microEUR is recorded.
      expect((await h.post('/redeem', { tabId: '1', transaction: await redeemTx() })).status).toBe(200);
      const close = closeFor([[0, 4n, 6n * CCD]]);
      const res = await h.post('/redeem', { tabId: '1', transaction: await redeemTx({ amount: 1n * CCD }, close) });
      expect(res.status).toBe(429);
      expect((await json(res))['error']).toBe('owner_budget_exceeded');
      expect(h.chain.sent).toHaveLength(1);
    });

    it('global cap exceeded', async () => {
      h = await makeHarness({ policy: { sponsorDailyMicroEur: 1_000n } });
      const res = await h.post('/redeem', { tabId: '1', transaction: await redeemTx() });
      expect(res.status).toBe(429);
      expect((await json(res))['error']).toBe('global_cap_exceeded');
      expect(h.chain.sent).toHaveLength(0);
    });

    it('settlements keep their reserved share when the other sponsored kinds have used up theirs', async () => {
      // The cap is 10 000 microEUR, 6 000 of it kept for /redeem: the other kinds stop at 4 000.
      h = await makeHarness({ policy: { sponsorDailyMicroEur: 10_000n, redeemReservedDailyMicroEur: 6_000n } });
      const pipeline = h.facilitator.services.pipeline;
      const other = {
        kind: 'sponsor_build',
        requestKey: 'build:attacker:1',
        requestHash: 'x',
        owner: accounts.stranger.address,
        sender: accounts.stranger.address,
        feePayer: accounts.sponsor.address,
        entrypoint: 'registerSeller',
        energyLimit: 4_000n,
        costMicroCcd: 200_000n,
        costMicroEur: 4_000n,
        amountMicroCcd: 0n,
        paidCalls: 0n,
      } as const;
      await h.ledger.reserve(other, pipeline.limitsFor(other), 'built');
      // Another build is refused: its pool is full.
      const more = { ...other, requestKey: 'build:attacker2:1', owner: accounts.otherSponsor.address };
      await expect(h.ledger.reserve(more, pipeline.limitsFor(more), 'built')).rejects.toMatchObject({ code: 'global_cap_exceeded', status: 429 });
      // The honest settlement is not.
      const res = await h.post('/redeem', { tabId: '1', transaction: await redeemTx() });
      expect(res.status).toBe(200);
      expect(h.chain.sent).toHaveLength(1);
    });

    it("an owner's x402 or build spending does not use up its settlement budget", async () => {
      h = await makeHarness({ policy: { ownerDailyMicroEur: 5_000n } });
      const pipeline = h.facilitator.services.pipeline;
      const spent = {
        kind: 'exact',
        requestKey: 'exact:owner-spent-its-budget',
        requestHash: 'x',
        owner: accounts.owner.address,
        sender: accounts.owner.address,
        feePayer: accounts.sponsor.address,
        entrypoint: null,
        energyLimit: 5_000n,
        costMicroCcd: 250_000n,
        costMicroEur: 5_000n,
        amountMicroCcd: 50_000n,
        paidCalls: 1n,
      } as const;
      await h.ledger.reserve(spent, pipeline.limitsFor(spent));
      const again = { ...spent, requestKey: 'exact:owner-again', costMicroEur: 1n };
      await expect(h.ledger.reserve(again, pipeline.limitsFor(again))).rejects.toMatchObject({ code: 'owner_budget_exceeded' });
      expect((await h.post('/redeem', { tabId: '1', transaction: await redeemTx() })).status).toBe(200);
    });

    it('a sponsor that cannot pay the fee', async () => {
      h.chain.setBalance(accounts.sponsor.address, 10n);
      const res = await h.post('/redeem', { tabId: '1', transaction: await redeemTx() });
      expect(res.status).toBe(503);
      expect((await json(res))['error']).toBe('insufficient_float');
    });
  });

  describe('chain outcomes', () => {
    it('a transaction rejected on chain is recorded with its fee and replayed as 422', async () => {
      h.chain.rejectNext = -7325;
      const transaction = await redeemTx();
      const res = await h.post('/redeem', { tabId: '1', transaction });
      expect(res.status).toBe(422);
      const body = await json(res);
      expect(body).toMatchObject({ error: 'transaction_rejected', rejectCode: -7325, bureauError: 'AmountMismatch' });
      const row = await h.ledger.findByTxHash(String(body['txHash']));
      expect(row).toMatchObject({ status: 'rejected', costMicroCcd: 150_000n });
      const again = await h.post('/redeem', { tabId: '1', transaction });
      expect(again.status).toBe(422);
      expect(h.chain.sent).toHaveLength(1);
    });

    it('a finalization timeout answers 504 and a retry resumes waiting', async () => {
      const transaction = await redeemTx();
      const original = h.chain.waitForFinalization.bind(h.chain);
      let fail = true;
      h.chain.waitForFinalization = async (txHash: string) => {
        if (fail) throw new Error('deadline exceeded');
        return original(txHash);
      };
      const res = await h.post('/redeem', { tabId: '1', transaction });
      expect(res.status).toBe(504);
      const body = await json(res);
      expect(body['error']).toBe('finalization_timeout');
      expect(body['txHash']).toBe(h.chain.sent[0]!.hash);
      fail = false;
      const retry = await h.post('/redeem', { tabId: '1', transaction });
      expect(retry.status).toBe(200);
      expect(h.chain.sent).toHaveLength(1);
    });

    it('a node that refuses the submission releases the reservation', async () => {
      h.chain.sendFailure = new Error('duplicate nonce');
      const transaction = await redeemTx();
      const res = await h.post('/redeem', { tabId: '1', transaction });
      expect(res.status).toBe(502);
      expect(await h.ledger.spentToday({ owner: accounts.owner.address })).toBe(0n);
      h.chain.sendFailure = null;
      expect((await h.post('/redeem', { tabId: '1', transaction })).status).toBe(200);
    });
  });

  it('serializes concurrent redeems from one buyer: one lands, the other sees the used nonce', async () => {
    // Two tabs on the same line, so only the shared nonce separates the two settlements.
    h.chain.tabs.set(2n, tabFixture());
    const a = await redeemTx();
    const b = await redeemTx({}, closeFor([[1, 2n, 5n * CCD]], { tabId: 2n }));
    h.chain.finalizationDelayMs = 20;
    const [ra, rb] = await Promise.all([h.post('/redeem', { tabId: '1', transaction: a }), h.post('/redeem', { tabId: '2', transaction: b })]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    expect(h.chain.maxInFlight.get(accounts.buyer.address)).toBe(1);
    expect(h.chain.sent).toHaveLength(1);
  });

  it("forged settleTabs naming the buyer are refused before they take the buyer's queue lane", async () => {
    h = await makeHarness({ policy: { maxQueueDepth: 2 } });
    h.chain.tabs.set(2n, tabFixture());
    h.chain.finalizationDelayMs = 50;
    const honest = h.post('/redeem', { tabId: '1', transaction: await redeemTx() });
    await new Promise((r) => setTimeout(r, 10));
    // Signed by another key: before the fix these queued behind the honest one and filled the lane.
    const forged = await Promise.all(
      Array.from({ length: 4 }, async (_, i) =>
        h.post('/redeem', { tabId: '1', transaction: await redeemTx({ signWith: accounts.stranger, expiry: BigInt(Math.floor(Date.now() / 1000) + 200 + i) }) }),
      ),
    );
    expect(forged.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    // The buyer's next settlement still gets a place in its lane.
    const next = h.post('/redeem', { tabId: '2', transaction: await redeemTx({ nonce: 2n }, closeFor([[1, 2n, 5n * CCD]], { tabId: 2n })) });
    expect([(await honest).status, (await next).status]).toEqual([200, 200]);
    expect(h.chain.sent).toHaveLength(2);
    // Nothing was reserved for the forged ones.
    expect((await h.sql.query('SELECT 1 FROM sponsored_tx')).rows).toHaveLength(2);
  });

  it('a sender account the node does not know is refused as an invalid signature', async () => {
    const ghost = testAccount('ghost');
    await expectError({ tabId: '1', transaction: await redeemTx({ sender: ghost, nonce: 1n }) }, 403, 'invalid_sender_signature');
  });

  it('uses the configured bureau for the dry run', async () => {
    await h.post('/redeem', { tabId: '1', transaction: await redeemTx() });
    expect(h.chain.dryRuns[0]?.contract).toEqual(BUREAU);
  });
});
