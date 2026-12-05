import { accountAddressToBase58, TESTNET_CAIP2 } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { testAccount } from './helpers/accounts.js';
import { payment, type PaymentOptions } from './helpers/exactPayment.js';
import { accounts, BUREAU, json, makeHarness, SELLER_TOKEN, type Harness } from './helpers/harness.js';

describe('x402 exact', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function verify(body: unknown) {
    const res = await h.post('/verify', body);
    expect(res.status).toBe(200);
    return json(res);
  }

  async function settle(body: unknown) {
    const res = await h.post('/settle', body);
    expect(res.status).toBe(200);
    return json(res);
  }

  async function expectInvalid(o: PaymentOptions, reason: string) {
    const body = await payment(h, o);
    const v = await verify(body);
    expect(v).toMatchObject({ isValid: false, invalidReason: reason });
    const s = await settle(body);
    expect(s).toMatchObject({ success: false, errorReason: reason, transaction: '' });
    expect(h.chain.sent).toHaveLength(0);
  }

  it('GET /supported lists exact on testnet with our sponsor, relay and bureau', async () => {
    const res = await h.get('/supported');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body['kinds']).toEqual([
      {
        x402Version: 2,
        scheme: 'exact',
        network: TESTNET_CAIP2,
        extra: {
          feePayer: accounts.sponsor.address,
          sponsor: accounts.sponsor.address,
          relay: accounts.relay.address,
          bureau: { index: BUREAU.index.toString(), subindex: '0' },
        },
      },
    ]);
    expect(body['signers']).toEqual({ 'ccd:*': [accounts.sponsor.address] });
    expect(body['extensions']).toContain('payment-identifier');
  });

  it('verifies and settles a CCD payment, recording one paid call', async () => {
    const body = await payment(h);
    expect(await verify(body)).toEqual({ isValid: true, payer: accounts.buyer.address });
    const s = await settle(body);
    expect(s).toMatchObject({ success: true, network: TESTNET_CAIP2, payer: accounts.buyer.address });
    expect(h.chain.sent).toHaveLength(1);
    expect(s['transaction']).toBe(h.chain.sent[0]!.hash);
    const row = await h.ledger.findByTxHash(String(s['transaction']));
    expect(row).toMatchObject({ kind: 'exact', status: 'finalized', paidCalls: 1n, amountMicroCcd: 50_000n, owner: accounts.buyer.address });
    expect(h.chain.balanceOf(accounts.seller.address)).toBe(1_000_050_000n);
  });

  it('replays a settled payment id without a second submission, and verify reports it settled', async () => {
    const body = await payment(h);
    const first = await settle(body);
    // Chain state that changed since does not affect the replay.
    h.chain.agentWallets.delete(SELLER_TOKEN);
    expect(await settle(body)).toEqual(first);
    expect(h.chain.sent).toHaveLength(1);
    expect(await verify(body)).toMatchObject({ isValid: true, extra: { settled: true, transaction: first['transaction'] } });
  });

  it('reports a settled payment only to the requirements it paid', async () => {
    const body = await payment(h);
    expect(await settle(body)).toMatchObject({ success: true });
    // Another seller (payee) or price asks about the same payment: it paid neither.
    for (const other of [
      { ...body.paymentRequirements, payTo: accounts.relay.address },
      { ...body.paymentRequirements, amount: '60000' },
      { ...body.paymentRequirements, network: 'ccd:00000000000000000000000000000000' },
    ]) {
      const v = await verify({ ...body, paymentRequirements: other });
      expect(v['isValid']).toBe(false);
      expect(v['extra']).toBeUndefined();
    }
    expect(await verify(body)).toMatchObject({ isValid: true, extra: { settled: true } });
    expect(h.chain.sent).toHaveLength(1);
  });

  it('replays a settlement only to the requirements it paid', async () => {
    const body = await payment(h);
    const first = await settle(body);
    expect(first).toMatchObject({ success: true });
    // Another seller (payee) or price settles the same payment: it paid neither, so it gets no success.
    for (const other of [
      { ...body.paymentRequirements, payTo: accounts.relay.address },
      { ...body.paymentRequirements, amount: '60000' },
    ]) {
      const s = await settle({ ...body, paymentRequirements: other });
      expect(s['success']).toBe(false);
      expect(s['transaction']).toBe('');
    }
    expect(await settle(body)).toEqual(first);
    expect(h.chain.sent).toHaveLength(1);
  });

  it('duplicate payment id with a different payment', async () => {
    await settle(await payment(h, { paymentId: 'pay_duplicate_0000000001' }));
    const other = await payment(h, { paymentId: 'pay_duplicate_0000000001', amount: 60_000n });
    expect(await verify(other)).toMatchObject({ isValid: false, invalidReason: 'payment_id_conflict' });
    expect(await settle(other)).toMatchObject({ success: false, errorReason: 'payment_id_conflict' });
    expect(h.chain.sent).toHaveLength(1);
  });

  it('a payment id whose first attempt never reached the chain can be retried with a rebuilt payment', async () => {
    const stale = await payment(h, { paymentId: 'pay_retry_00000000000001', nonce: 9n });
    expect(await settle(stale)).toMatchObject({ success: false, errorReason: 'preflight_nonce_mismatch' });
    const rebuilt = await payment(h, { paymentId: 'pay_retry_00000000000001' });
    expect(await settle(rebuilt)).toMatchObject({ success: true });
  });

  it('serializes concurrent payments from one payer', async () => {
    h.chain.finalizationDelayMs = 25;
    const [a, b] = await Promise.all([payment(h), payment(h)]);
    const [ra, rb] = await Promise.all([settle(a), settle(b)]);
    expect([ra['success'], rb['success']].sort()).toEqual([false, true]);
    const failed = ra['success'] === true ? rb : ra;
    expect(failed['errorReason']).toBe('preflight_nonce_mismatch');
    expect(h.chain.maxInFlight.get(accounts.buyer.address)).toBe(1);
    expect(h.chain.sent).toHaveLength(1);
  });

  describe('negative matrix', () => {
    it('sponsor as payee', async () => {
      await expectInvalid({ payTo: accounts.sponsor.address }, 'sponsor_as_payee');
    });

    it('an alias of the sponsor as payee', async () => {
      const raw = Uint8Array.from(accounts.sponsor.raw);
      raw[31] = raw[31]! ^ 0xff;
      await expectInvalid({ payTo: accountAddressToBase58(raw) }, 'sponsor_as_payee');
    });

    it('relay as payee', async () => {
      await expectInvalid({ payTo: accounts.relay.address }, 'sponsor_as_payee');
    });

    it('sponsor as sender', async () => {
      await expectInvalid({ sender: accounts.sponsor }, 'sponsor_as_sender');
    });

    it('payTo is not the agentWallet of the paid agent', async () => {
      await expectInvalid({ payTo: accounts.stranger.address }, 'payto_not_agent_wallet');
    });

    it('agent without a wallet', async () => {
      h.chain.agentWallets.delete(SELLER_TOKEN);
      await expectInvalid({}, 'agent_has_no_wallet');
    });

    it('the transfer pays someone other than payTo', async () => {
      await expectInvalid({ to: accounts.stranger.address }, 'recipient_mismatch');
    });

    it('the transfer pays the sponsor while payTo is the seller', async () => {
      await expectInvalid({ to: accounts.sponsor.address }, 'sponsor_as_payee');
    });

    it('no seller token', async () => {
      await expectInvalid({ extra: { feePayer: accounts.sponsor.address } }, 'missing_seller_token');
    });

    it('a malformed seller token', async () => {
      await expectInvalid({ extra: { feePayer: accounts.sponsor.address, sellerToken: 20 } }, 'invalid_seller_token');
    });

    it('a fee payer other than our sponsor', async () => {
      await expectInvalid({ extra: { feePayer: accounts.otherSponsor.address, sellerToken: '20' } }, 'fee_payer_mismatch');
    });

    it('not sponsored by us', async () => {
      await expectInvalid({ sponsor: accounts.otherSponsor.address }, 'not_sponsored_by_us');
    });

    it('missing payment id', async () => {
      await expectInvalid({ paymentId: null }, 'missing_payment_identifier');
    });

    it('a malformed payment id', async () => {
      await expectInvalid({ paymentId: 'short' }, 'invalid_payment_identifier');
    });

    it('energy over cap', async () => {
      await expectInvalid({ executionEnergy: 100_000n }, 'energy_over_cap');
    });

    it('a PLT that is not allow-listed', async () => {
      await expectInvalid({ asset: 'EURR' }, 'asset_not_allowed');
    });

    it('another network', async () => {
      await expectInvalid({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' }, 'unsupported_network');
    });

    it('an expired transaction (official rule 7)', async () => {
      await expectInvalid({ expirySeconds: -5 }, 'transaction_expired');
    });

    it('a stale nonce (official preflight)', async () => {
      await expectInvalid({ nonce: 5n }, 'preflight_nonce_mismatch');
    });

    it('a signature by another key, refused before it takes the payer lane or a budget', async () => {
      await expectInvalid({ signWith: accounts.stranger }, 'invalid_sender_signature');
      // Nothing was reserved, not even for a moment.
      expect((await h.sql.query('SELECT 1 FROM sponsored_tx')).rows).toHaveLength(0);
    });

    it('a payer account the node does not know', async () => {
      const ghost = await payment(h, { sender: testAccount('ghost-payer'), nonce: 1n });
      expect(await verify(ghost)).toMatchObject({ isValid: false, invalidReason: 'invalid_sender_signature', invalidMessage: 'the sender account does not exist' });
    });

    it('a dust payment below the minimum', async () => {
      await expectInvalid({ amount: 49_999n }, 'amount_below_minimum');
      expect(await verify(await payment(h, { amount: 50_000n }))).toMatchObject({ isValid: true });
    });

    it('energy above twice what the transfer costs built the standard way', async () => {
      // A CCD transfer's standard execution energy is 300 NRG; the total adds signatures and size.
      await expectInvalid({ executionEnergy: 1_000n }, 'energy_over_margin');
      expect(await verify(await payment(h, { executionEnergy: 600n }))).toMatchObject({ isValid: true });
    });

    it('accepted requirements that differ from the presented ones', async () => {
      const body = await payment(h);
      const tampered = { ...body, paymentRequirements: { ...body.paymentRequirements, amount: '1' } };
      expect(await verify(tampered)).toMatchObject({ isValid: false, invalidReason: 'accepted_mismatch' });
    });

    it('budget exceeded', async () => {
      h = await makeHarness({ policy: { ownerDailyMicroEur: 100n } });
      await expectInvalid({}, 'owner_budget_exceeded');
    });

    it('global cap exceeded', async () => {
      h = await makeHarness({ policy: { sponsorDailyMicroEur: 100n } });
      await expectInvalid({}, 'global_cap_exceeded');
    });

    it('an oversized body', async () => {
      const res = await h.post('/verify', { x402Version: 2, pad: 'x'.repeat(40_000) });
      expect(res.status).toBe(413);
    });

    it('malformed bodies', async () => {
      const body = await payment(h);
      for (const bad of [{}, { ...body, x402Version: 1 }, { ...body, extra: 1 }, { ...body, paymentRequirements: { ...body.paymentRequirements, amount: '-1' } }]) {
        const res = await h.post('/settle', bad);
        expect(res.status).toBe(400);
        expect((await json(res))['error']).toBe('invalid_request');
      }
    });

    it('a signed transaction that does not parse', async () => {
      const body = await payment(h);
      const broken = { ...body, paymentPayload: { ...body.paymentPayload, payload: { signedTransaction: { version: 1 } } } };
      expect(await verify(broken)).toMatchObject({ isValid: false, invalidReason: 'invalid_transaction_format' });
    });
  });

  describe('PLT allow-list', () => {
    beforeEach(async () => {
      h = await makeHarness({ policy: { pltAllowList: ['EURR'] } });
      h.chain.tokens.set('EURR', { decimals: 6, paused: false, hasAllowList: false, hasDenyList: true });
      h.chain.tokenAccounts.set(`${accounts.buyer.address}/EURR`, { balance: 1_000_000n, allowListed: false, denyListed: false });
    });

    it('verifies an allow-listed PLT payment', async () => {
      expect(await verify(await payment(h, { asset: 'EURR' }))).toEqual({ isValid: true, payer: accounts.buyer.address });
    });

    it('a paused token', async () => {
      h.chain.tokens.set('EURR', { decimals: 6, paused: true, hasAllowList: false, hasDenyList: true });
      await expectInvalid({ asset: 'EURR' }, 'token_paused');
    });

    it('a deny-listed payer', async () => {
      h.chain.tokenAccounts.set(`${accounts.buyer.address}/EURR`, { balance: 1_000_000n, allowListed: false, denyListed: true });
      await expectInvalid({ asset: 'EURR' }, 'account_denied');
    });

    it('a recipient missing from the allow list', async () => {
      h.chain.tokens.set('EURR', { decimals: 6, paused: false, hasAllowList: true, hasDenyList: false });
      h.chain.tokenAccounts.set(`${accounts.buyer.address}/EURR`, { balance: 1_000_000n, allowListed: true, denyListed: false });
      await expectInvalid({ asset: 'EURR' }, 'account_not_allowed');
    });

    it('an unknown token', async () => {
      h.chain.tokens.clear();
      await expectInvalid({ asset: 'EURR' }, 'unknown_token');
    });

    it('a CCD transfer offered for PLT requirements', async () => {
      const body = await payment(h);
      const requirements = { ...body.paymentRequirements, asset: 'EURR' };
      const tampered = { ...body, paymentRequirements: requirements, paymentPayload: { ...body.paymentPayload, accepted: requirements } };
      expect(await verify(tampered)).toMatchObject({ isValid: false, invalidReason: 'asset_type_mismatch' });
    });
  });

  it('a payment rejected on chain is recorded with its fee, as transaction_rejected (the reason a retry after a restart gives)', async () => {
    h.chain.rejectNext = -1;
    const body = await payment(h);
    const s = await settle(body);
    expect(s).toEqual({
      success: false,
      errorReason: 'transaction_rejected',
      errorMessage: 'the transfer was rejected on chain: RejectedReceive',
      transaction: h.chain.sent[0]!.hash,
      network: TESTNET_CAIP2,
      payer: accounts.buyer.address,
    });
    const row = await h.ledger.findByTxHash(String(s['transaction']));
    expect(row).toMatchObject({ status: 'rejected', costMicroCcd: 150_000n, errorCode: 'transaction_rejected' });
    // The replay is the same answer.
    expect(await settle(body)).toEqual(s);
  });

  it('a transfer not final in time answers finalization_timeout naming it, and the retry resumes it', async () => {
    const wait = h.chain.waitForFinalization.bind(h.chain);
    let fail = true;
    h.chain.waitForFinalization = async (txHash: string) => {
      if (fail) throw new Error('14 UNAVAILABLE: deadline exceeded at grpc.internal:20000');
      return wait(txHash);
    };
    const body = await payment(h);
    const first = await settle(body);
    expect(first).toEqual({
      success: false,
      errorReason: 'finalization_timeout',
      errorMessage: 'the transfer is not final yet; retry the same payment',
      transaction: h.chain.sent[0]!.hash,
      network: TESTNET_CAIP2,
      payer: accounts.buyer.address,
    });
    fail = false;
    expect(await settle(body)).toMatchObject({ success: true, transaction: h.chain.sent[0]!.hash });
    expect(h.chain.sent).toHaveLength(1);
  });

  it('answers the scheme reasons as bare codes, the detail in the message', async () => {
    // The scheme refuses an expiry beyond maxTimeoutSeconds (300) as `expiry_too_far_in_future: ...`.
    const v = await verify(await payment(h, { expirySeconds: 500 }));
    expect(v).toMatchObject({ isValid: false, invalidReason: 'expiry_too_far_in_future', invalidMessage: 'max offset is 300s' });
    const s = await settle(await payment(h, { expirySeconds: 500 }));
    expect(s).toMatchObject({ success: false, errorReason: 'expiry_too_far_in_future', errorMessage: 'max offset is 300s', transaction: '' });
  });

  it('an unexpected error answers internal_error without its text', async () => {
    h.chain.getAgentWallet = async () => {
      throw new Error('relation "sponsored_tx" does not exist at pg.railway.internal');
    };
    const body = await payment(h);
    expect(await verify(body)).toEqual({ isValid: false, invalidReason: 'internal_error', invalidMessage: 'internal error', payer: '' });
    expect(await settle(body)).toMatchObject({ success: false, errorReason: 'internal_error', errorMessage: 'internal error' });
  });

  it('a ledger failure just before submission sends nothing and answers no database text', async () => {
    h.ledger.sending = async () => {
      throw new Error('duplicate key value violates unique constraint "sponsored_tx_tx_hash_key"');
    };
    const s = await settle(await payment(h));
    expect(s).toMatchObject({ success: false, errorReason: 'internal_error', errorMessage: 'internal error', transaction: '' });
    expect(JSON.stringify(s)).not.toContain('constraint');
    expect(h.chain.sent).toHaveLength(0);
    expect((await h.sql.query<{ status: string }>('SELECT status FROM sponsored_tx')).rows).toEqual([{ status: 'released' }]);
  });

  it('aliases of one payer share one queue lane (they share one nonce)', async () => {
    const pipeline = h.facilitator.services.pipeline;
    const raw = Uint8Array.from(accounts.buyer.raw);
    raw[31] = (raw[31]! + 1) % 256;
    const alias = accountAddressToBase58(raw);
    let inside = 0;
    let most = 0;
    const task = async () => {
      inside++;
      most = Math.max(most, inside);
      await new Promise((r) => setTimeout(r, 10));
      inside--;
    };
    await Promise.all([pipeline.inLane(accounts.buyer.address, task), pipeline.inLane(alias, task)]);
    expect(most).toBe(1);
  });
});
