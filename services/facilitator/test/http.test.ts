import { beforeEach, describe, expect, it } from 'vitest';
import { createFacilitator } from '../src/facilitator.js';
import { accounts, CCD, clientTx, closeFor, json, makeHarness, REPORT_TOKEN, settleParameter, type Harness } from './helpers/harness.js';

describe('operations routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function redeemOnce(): Promise<string> {
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(200);
    return String((await json(res))['txHash']);
  }

  it('GET /healthz reports the database and both floats', async () => {
    const res = await h.get('/healthz');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      status: 'ok',
      alarms: [],
      database: 'ok',
      sponsor: { address: accounts.sponsor.address, lowFloat: false },
      relay: { address: accounts.relay.address, lowFloat: false },
    });
  });

  it('raises the low-float alarm on /healthz and /metrics', async () => {
    h.chain.setBalance(accounts.sponsor.address, 5n * CCD);
    const body = await json(await h.get('/healthz'));
    expect(body).toMatchObject({ status: 'degraded', alarms: ['sponsor_low_float'] });
    const metrics = await (await h.get('/metrics')).text();
    expect(metrics).toContain('facilitator_low_float{account="sponsor"} 1');
    expect(metrics).toContain('facilitator_low_float{account="relay"} 0');
  });

  it('answers 503 when the chain is unreachable', async () => {
    h.chain.chainDown = true;
    const res = await h.get('/healthz');
    expect(res.status).toBe(503);
    expect((await json(res))['status']).toBe('down');
  });

  it('GET /metrics exposes ledger totals and paid calls per transaction', async () => {
    await redeemOnce();
    const text = await (await h.get('/metrics')).text();
    expect(text).toContain('facilitator_ledger_onchain_transactions 1');
    expect(text).toContain('facilitator_ledger_paid_calls 3');
    expect(text).toContain('facilitator_paid_calls_per_tx_milli 3000');
    expect(text).toContain('facilitator_ledger_fees_micro_ccd 150000');
    expect(text).toContain('facilitator_transactions_total{kind="redeem",outcome="finalized"} 1');
    expect(text).toContain('facilitator_http_requests_total{route="/redeem",status="200"} 1');
    expect(text).toMatch(/# TYPE facilitator_transactions_total counter/);
  });

  it('POST /ledger/paid-calls adds calls tab-gate served under a sponsored transaction', async () => {
    const txHash = await redeemOnce();
    const auth = { authorization: `Bearer ${REPORT_TOKEN}` };
    const ok = await h.post('/ledger/paid-calls', { txHash, calls: '4' }, auth);
    expect(ok.status).toBe(200);
    expect(await json(ok)).toEqual({ txHash, added: '4' });
    expect((await h.ledger.findByTxHash(txHash))?.paidCalls).toBe(7n);
    expect((await h.post('/ledger/paid-calls', { txHash, calls: '4' })).status).toBe(401);
    expect((await h.post('/ledger/paid-calls', { txHash, calls: '4' }, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await h.post('/ledger/paid-calls', { txHash: 'f'.repeat(64), calls: '1' }, auth)).status).toBe(404);
    expect((await h.post('/ledger/paid-calls', { txHash, calls: '0' }, auth)).status).toBe(400);
  });

  it('unknown routes and methods answer JSON 404', async () => {
    const res = await h.get('/nope');
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: 'not_found', message: 'no such route' });
    expect((await h.get('/redeem')).status).toBe(404);
  });

  it('an unexpected failure answers a generic 500 without internals', async () => {
    h.chain.tabOf = async () => {
      throw new Error('secret internal detail');
    };
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ error: 'internal_error', message: 'internal error' });
  });

  it('chain parameters that cannot be read fail closed', async () => {
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    h.chain.getBlockChainParameters = async () => {
      throw new Error('unavailable');
    };
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(503);
    expect((await json(res))['error']).toBe('chain_unavailable');
    expect(h.chain.sent).toHaveLength(0);
  });

  it('the paid-calls route is off without a report token', async () => {
    const off = createFacilitator({
      chain: h.chain,
      ledger: h.ledger,
      sponsor: accounts.sponsor.signer,
      relay: accounts.relay.signer,
      policy: h.policy,
      log: () => {},
    });
    const res = await off.app.request('/ledger/paid-calls', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(404);
  });

  it('refuses to run with the same account as sponsor and relay', async () => {
    expect(() =>
      createFacilitator({ chain: h.chain, ledger: h.ledger, sponsor: accounts.sponsor.signer, relay: accounts.sponsor.signer, policy: h.policy }),
    ).toThrow('must differ');
  });
});
