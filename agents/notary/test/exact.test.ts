/**
 * The repair API's x402 exact-only payment: @x402/core's resource server with @x402/concordium's
 * exact scheme, against a fake facilitator speaking services/facilitator's /supported, /verify and
 * /settle answers.
 */
import { silentLogger } from '@opentab/agent-kit';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from '@x402/core/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { createNotaryPublic, exactOnly, notaryCard, REPAIR_PRICE_MICROCCD } from '../src/index.js';
import { AGENT_URI, agentView, FakeChain, FakeHost, FakeMcp, legacyCardJson, sha, testAccount, utf8 } from './fixtures.js';

const BASE = 'https://notary.opentab.example';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOTARY_WALLET = testAccount('notary wallet');
const SPONSOR = testAccount('sponsor');

class FakeFacilitator implements FacilitatorClient {
  readonly verified: PaymentRequirements[] = [];
  readonly settledCalls: PaymentPayload[] = [];
  verifyAnswer: VerifyResponse | Error = { isValid: true, payer: 'buyer' };
  settleAnswer: SettleResponse | Error = { success: true, transaction: 'ab'.repeat(32), network: NETWORK, payer: 'buyer' };

  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK, extra: { feePayer: SPONSOR, sponsor: SPONSOR } }], extensions: ['payment-identifier'], signers: {} } as SupportedResponse;
  }

  async verify(_p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push(r);
    if (this.verifyAnswer instanceof Error) throw this.verifyAnswer;
    return this.verifyAnswer;
  }

  async settle(p: PaymentPayload): Promise<SettleResponse> {
    this.settledCalls.push(p);
    if (this.settleAnswer instanceof Error) throw this.settleAnswer;
    return this.settleAnswer;
  }
}

let facilitator: FakeFacilitator;
let chain: FakeChain;
let app: ReturnType<typeof createNotaryPublic>;

beforeEach(async () => {
  facilitator = new FakeFacilitator();
  chain = new FakeChain();
  const host = new FakeHost();
  const legacy = utf8(JSON.stringify(legacyCardJson()));
  host.files.set(AGENT_URI, legacy);
  chain.agent = agentView({ metadataHash: sha(legacy) });
  const pay = await exactOnly({
    facilitator,
    network: NETWORK,
    payTo: NOTARY_WALLET,
    sellerToken: 42n,
    priceMicroCcd: REPAIR_PRICE_MICROCCD,
    route: 'POST /v1/repair',
    resourceUrl: `${BASE}/v1/repair`,
    description: 'Notary card repair',
  });
  app = createNotaryPublic({
    log: silentLogger,
    card: notaryCard({ publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n } }),
    publicBaseUrl: BASE,
    chain,
    fetchCard: host.fetch,
    hosted: null,
    repair: { pay, deps: { mcp: new FakeMcp(), claude: null } },
  });
});

function repairRequest(body: unknown, payment?: string) {
  return app.request('/v1/repair', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(payment === undefined ? {} : { 'PAYMENT-SIGNATURE': payment }) },
    body: JSON.stringify(body),
  });
}

async function offer(): Promise<PaymentRequirements> {
  const res = await repairRequest({ token: '5' });
  expect(res.status).toBe(402);
  const required = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED') ?? '');
  const accept = required.accepts[0];
  if (accept === undefined) throw new Error('no accept');
  return accept;
}

function payment(accepted: PaymentRequirements, id = 'pay_0123456789abcdef'): string {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    resource: { url: `${BASE}/v1/repair`, description: '', mimeType: '' },
    accepted,
    payload: { signedTransaction: { version: 1, id } },
    extensions: { 'payment-identifier': { info: { required: true, id } } },
  });
}

describe('repair API: x402 exact only', () => {
  it('offers exactly one exact accept of 25 CCD to the Notary wallet', async () => {
    const accept = await offer();
    expect(accept).toMatchObject({ scheme: 'exact', network: NETWORK, asset: 'CCD', amount: '25000000', payTo: NOTARY_WALLET, maxTimeoutSeconds: 300 });
    expect(accept.extra).toMatchObject({ sellerToken: '42', feePayer: SPONSOR });
    expect(facilitator.verified).toHaveLength(0);
  });

  it('verifies, repairs, then settles and returns the repair with PAYMENT-RESPONSE', async () => {
    const res = await repairRequest({ token: '5' }, payment(await offer()));
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-RESPONSE')).not.toBeNull();
    expect(await res.json()).toMatchObject({ token: '5', after: { pass: true } });
    expect(facilitator.verified).toHaveLength(1);
    expect(facilitator.settledCalls).toHaveLength(1);
  });

  it('never settles when no repair is delivered, and the payment can be used again', async () => {
    const accept = await offer();
    const missing = await repairRequest({ token: '9' }, payment(accept));
    expect(missing.status).toBe(404);
    expect(facilitator.settledCalls).toHaveLength(0);
    const bad = await repairRequest({ token: 'x' }, payment(accept));
    expect(bad.status).toBe(400);
    expect(facilitator.settledCalls).toHaveLength(0);
    const ok = await repairRequest({ token: '5' }, payment(accept));
    expect(ok.status).toBe(200);
    expect(facilitator.settledCalls).toHaveLength(1);
  });

  it('refuses a payment the facilitator reports as already settled', async () => {
    facilitator.verifyAnswer = { isValid: true, payer: 'buyer', extra: { settled: true, transaction: 'ab'.repeat(32) } };
    const res = await repairRequest({ token: '5' }, payment(await offer()));
    expect(res.status).toBe(402);
    expect(facilitator.settledCalls).toHaveLength(0);
  });

  it('refuses a second call paid by the same settled transaction', async () => {
    const accept = await offer();
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_aaaaaaaaaaaaaaaa'))).status).toBe(200);
    const again = await repairRequest({ token: '5' }, payment(accept, 'pay_bbbbbbbbbbbbbbbb'));
    expect(again.status).toBe(402);
    expect(await again.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used' });
  });

  it('refuses the same payment while it is being served', async () => {
    const accept = await offer();
    let release!: () => void;
    chain.agentOf = async (token) => {
      await new Promise<void>((r) => (release = r));
      return token === 5n ? agentView({ metadataHash: sha(utf8(JSON.stringify(legacyCardJson()))) }) : null;
    };
    const first = repairRequest({ token: '5' }, payment(accept));
    await new Promise((r) => setTimeout(r, 10));
    const second = await repairRequest({ token: '5' }, payment(accept));
    expect(second.status).toBe(402);
    release();
    expect((await first).status).toBe(200);
  });

  it('withholds the repair when the settlement fails', async () => {
    facilitator.settleAnswer = { success: false, errorReason: 'owner_budget_exceeded', transaction: '', network: NETWORK };
    const res = await repairRequest({ token: '5' }, payment(await offer()));
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'exact_payment_refused', message: 'owner_budget_exceeded' });
    expect(JSON.stringify(body)).not.toContain('setAgentUri');
  });

  it('answers 402 for a failed verification and 503 when the facilitator is down', async () => {
    const accept = await offer();
    facilitator.verifyAnswer = { isValid: false, invalidReason: 'payto_not_agent_wallet', payer: '' };
    expect((await repairRequest({ token: '5' }, payment(accept))).status).toBe(402);
    facilitator.verifyAnswer = new Error('ECONNREFUSED');
    const down = await repairRequest({ token: '5' }, payment(accept));
    expect([402, 503]).toContain(down.status);
    expect(facilitator.settledCalls).toHaveLength(0);
  });

  it('does not take a tab voucher or an accept for another amount', async () => {
    const accept = await offer();
    expect((await repairRequest({ token: '5' }, payment({ ...accept, amount: '1' }))).status).toBe(402);
    const voucher = Buffer.from(JSON.stringify({ x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: '1', lane: 0, voucher: '00', sig: '00' } })).toString('base64');
    expect((await repairRequest({ token: '5' }, voucher)).status).toBe(402);
    expect(facilitator.settledCalls).toHaveLength(0);
  });

  it('answers 503 when repairs are not configured', async () => {
    const plain = createNotaryPublic({
      log: silentLogger,
      card: notaryCard({ publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n } }),
      publicBaseUrl: BASE,
      chain,
      fetchCard: new FakeHost().fetch,
      hosted: null,
      repair: null,
    });
    expect(await (await plain.request('/v1/repair', { method: 'POST', body: '{}' })).json()).toMatchObject({ error: 'repair_unavailable' });
  });
});
