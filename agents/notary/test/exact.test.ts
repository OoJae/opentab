/**
 * The repair API's x402 exact-only payment: @x402/core's resource server with @x402/concordium's
 * exact scheme, against a fake facilitator speaking services/facilitator's /supported, /verify and
 * /settle answers.
 */
import { createClaude, silentLogger } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeMessage } from '@opentab/agent-kit/testing';
import { accountAddressFromBase58, accountAddressToBase58 } from '@opentab/codec';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from '@x402/core/types';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ATTEMPT_WINDOW_MS,
  createNotaryPublic,
  DELIVERY_RETENTION_MS,
  exactOnly,
  exactSender,
  type KeptRepair,
  MAX_KEPT_BYTES,
  MAX_KEPT_REPAIRS,
  MODEL_CALL_HEADER,
  NONCE_HOLD_MS,
  type NotaryPublicOptions,
  notaryCard,
  PaymentLog,
  PROSE_ROUTE,
  REPAIR_PRICE_MICROCCD,
  SETTLED_REDEEM_MS,
  UNSETTLED_ATTEMPTS,
  UNSETTLED_GLOBAL_ATTEMPTS,
  GLOBAL_ATTEMPT_WINDOW_MS,
} from '../src/index.js';
import { AGENT_URI, agentView, FakeChain, FakeHost, FakeMcp, legacyCardJson, sha, testAccount, utf8 } from './fixtures.js';

const BASE = 'https://notary.opentab.example';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOTARY_WALLET = testAccount('notary wallet');
const SPONSOR = testAccount('sponsor');
const BUYER = testAccount('buyer');
/** The transactions' expiry (s), and the middleware's clock: two minutes before it. */
const EXPIRY_S = 1_795_000_000;
const NOW_MS = EXPIRY_S * 1000 - 120_000;

class FakeFacilitator implements FacilitatorClient {
  readonly verified: PaymentRequirements[] = [];
  readonly settledCalls: PaymentPayload[] = [];
  verifyAnswer: VerifyResponse | Error = { isValid: true, payer: 'buyer' };
  /** Null: a fresh transaction for each settlement. */
  settleAnswer: SettleResponse | Error | null = null;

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
    return this.settleAnswer ?? { success: true, transaction: this.settledCalls.length.toString(16).padStart(64, '0'), network: NETWORK, payer: 'buyer' };
  }
}

let facilitator: FakeFacilitator;
let chain: FakeChain;
let app: ReturnType<typeof createNotaryPublic>;

/** The public app with its exact middleware; `deps` replaces the repair dependencies. */
async function build(over: { deps?: Partial<NonNullable<NotaryPublicOptions['repair']>['deps']>; options?: Partial<NotaryPublicOptions>; log?: PaymentLog } = {}) {
  const pay = await exactOnly(
    {
      facilitator,
      network: NETWORK,
      payTo: NOTARY_WALLET,
      sellerToken: 42n,
      priceMicroCcd: REPAIR_PRICE_MICROCCD,
      route: 'POST /v1/repair',
      resourceUrl: `${BASE}/v1/repair`,
      description: 'Notary card repair',
      now: () => NOW_MS,
    },
    over.log,
  );
  const host = new FakeHost();
  host.files.set(AGENT_URI, utf8(JSON.stringify(legacyCardJson())));
  return createNotaryPublic({
    log: silentLogger,
    card: notaryCard({ publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n } }),
    publicBaseUrl: BASE,
    chain,
    fetchCard: host.fetch,
    hosted: null,
    repair: { pay, deps: { mcp: new FakeMcp(), claude: null, ...over.deps } },
    ...over.options,
  });
}

beforeEach(async () => {
  facilitator = new FakeFacilitator();
  chain = new FakeChain();
  chain.agent = agentView({ metadataHash: sha(utf8(JSON.stringify(legacyCardJson()))) });
  app = await build();
});

function repairRequest(body: unknown, payment?: string, init: { signal?: AbortSignal; app?: typeof app } = {}) {
  return (init.app ?? app).request('/v1/repair', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(payment === undefined ? {} : { 'PAYMENT-SIGNATURE': payment }) },
    body: JSON.stringify(body),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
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

/** A distinct sender nonce for each payment id, unless one is given. */
const nonceOf = (id: string): number => [...id].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 1_000_000_007, 7);

interface PaymentOptions {
  readonly nonce?: number | string;
  readonly sender?: string;
  /** The buyer's payment identifier (`payment-identifier`), which is not on chain. Default `id`; null: none. */
  readonly identifier?: string | null;
  /** The transaction's expiry, s. Default {@link EXPIRY_S}. */
  readonly expiry?: number;
}

/** An exact payment header shaped like @x402/concordium's (the signed transaction's header names its sender and nonce). */
function payment(accepted: PaymentRequirements, id = 'pay_0123456789abcdef', o: PaymentOptions = {}): string {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    resource: { url: `${BASE}/v1/repair`, description: '', mimeType: '' },
    accepted,
    payload: { signedTransaction: { version: 1, id, header: { sender: o.sender ?? BUYER, nonce: o.nonce ?? nonceOf(id), expiry: o.expiry ?? EXPIRY_S, energyAmount: 500 } } },
    ...(o.identifier === null ? {} : { extensions: { 'payment-identifier': { info: { required: true, id: o.identifier ?? id } } } }),
  });
}

/** Holds `agentOf` until released, so a request stays in flight. */
function holdChain(): { release: () => void; reached: Promise<void> } {
  let release!: () => void;
  let reached!: () => void;
  const atChain = new Promise<void>((r) => (reached = r));
  const real = chain.agentOf.bind(chain);
  let held = false;
  chain.agentOf = async (token) => {
    if (!held) {
      held = true;
      reached();
      await new Promise<void>((r) => (release = r));
    }
    return real(token);
  };
  return { release: () => release(), reached: atChain };
}

/** A prose model answering every request with a valid edit that changes nothing. */
function quietModel() {
  const fake = new FakeClaudeClient({ [PROSE_ROUTE]: Array.from({ length: 32 }, () => fakeMessage.json({ description: null, skills: [], explanations: [] })) });
  return { fake, claude: createClaude({ client: fake, maxRetries: 0 }) };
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

  it('refuses a settled payment that may be a rebuilt one, was settled long ago, or names no transaction', async () => {
    const accept = await offer();
    const reads = chain.reads;
    facilitator.verifyAnswer = { isValid: true, payer: 'buyer', extra: { settled: true, transaction: 'ab'.repeat(32) } };
    // No payment identifier: anyone can rebuild the header from the transaction on chain.
    const bare = await repairRequest({ token: '5' }, payment(accept, 'pay_no_identifier', { identifier: null }));
    expect(bare.status).toBe(402);
    expect(bare.headers.get('PAYMENT-REQUIRED')).not.toBeNull();
    // Expired longer ago than SETTLED_REDEEM_MS.
    const old = await repairRequest({ token: '5' }, payment(accept, 'pay_old_settled', { expiry: (NOW_MS - SETTLED_REDEEM_MS) / 1000 - 1 }));
    expect(old.status).toBe(402);
    facilitator.verifyAnswer = { isValid: true, payer: 'buyer', extra: { settled: true } };
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_no_tx'))).status).toBe(402);
    expect(facilitator.settledCalls).toHaveLength(0);
    expect(chain.reads).toBe(reads);
  });

  it('serves once, without settling again, a recent payment the facilitator settled that this process has no record of (a restart)', async () => {
    const accept = await offer();
    const header = payment(accept, 'pay_across_restart');
    // Settled, but the answer was lost; then Notary restarts and forgets its pending repair.
    facilitator.settleAnswer = new Error('ECONNRESET');
    expect((await repairRequest({ token: '5' }, header)).status).toBe(402);
    const restarted = await build();
    facilitator.settleAnswer = null;
    facilitator.verifyAnswer = { isValid: true, payer: 'buyer', extra: { settled: true, transaction: 'ab'.repeat(32) } };
    const res = await repairRequest({ token: '5' }, header, { app: restarted });
    expect(res.status).toBe(200);
    expect(decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE') ?? '')).toMatchObject({ success: true, transaction: 'ab'.repeat(32), network: NETWORK });
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ token: '5', after: { pass: true } });
    expect(facilitator.settledCalls).toHaveLength(1);
    // From here it is a delivered repair: the same header gets it again, without a repair; another header is refused.
    const reads = chain.reads;
    const again = await repairRequest({ token: '5' }, header, { app: restarted });
    expect(await again.text()).toBe(body);
    expect(chain.reads).toBe(reads);
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_across_restart', { identifier: 'pay_someone_else' }), { app: restarted })).status).toBe(402);
    // Its transaction pays for no other call.
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_same_tx'), { app: restarted })).status).toBe(402);
    expect(facilitator.settledCalls).toHaveLength(1);
  });

  it('refuses a second call paid by the same settled transaction', async () => {
    facilitator.settleAnswer = { success: true, transaction: 'ab'.repeat(32), network: NETWORK, payer: 'buyer' };
    const accept = await offer();
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_aaaaaaaaaaaaaaaa'))).status).toBe(200);
    const again = await repairRequest({ token: '5' }, payment(accept, 'pay_bbbbbbbbbbbbbbbb'));
    expect(again.status).toBe(402);
    expect(await again.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used' });
  });

  it('refuses the same payment while it is being served', async () => {
    const accept = await offer();
    const held = holdChain();
    const first = repairRequest({ token: '5' }, payment(accept));
    await held.reached;
    const second = await repairRequest({ token: '5' }, payment(accept));
    expect(second.status).toBe(402);
    held.release();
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

  it('refuses a payment whose transaction names no sender and nonce, before the repair runs', async () => {
    const accept = await offer();
    const bare = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: { url: `${BASE}/v1/repair`, description: '', mimeType: '' },
      accepted: accept,
      payload: { signedTransaction: { version: 1, id: 'pay_bare' } },
    });
    const reads = chain.reads;
    const res = await repairRequest({ token: '5' }, bare);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ message: 'invalid_transaction_format' });
    expect(chain.reads).toBe(reads);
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

describe('repair API: sender nonces', () => {
  it('serves one payment per sender nonce: another one is refused 409 while it runs and after it settled', async () => {
    const accept = await offer();
    const held = holdChain();
    const first = repairRequest({ token: '5' }, payment(accept, 'pay_first', { nonce: 11 }));
    await held.reached;
    // The same account and nonce, signed again (a different transfer): only one of them can execute.
    const twin = await repairRequest({ token: '5' }, payment(accept, 'pay_twin', { nonce: 11 }));
    expect(twin.status).toBe(409);
    expect(await twin.json()).toMatchObject({ error: 'exact_payment_refused', message: 'nonce_in_use' });
    held.release();
    expect((await first).status).toBe(200);
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_after', { nonce: 11 }))).status).toBe(409);
    // An alias of the same account shares its nonces; the nonce as a decimal string is the same nonce.
    const alias = Uint8Array.from(accountAddressFromBase58(BUYER));
    alias[31] = (alias[31] ?? 0) ^ 1;
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_alias', { nonce: '11', sender: accountAddressToBase58(alias) }))).status).toBe(409);
    expect(facilitator.settledCalls).toHaveLength(1);
  });

  it('frees the nonce of a payment that settled nothing', async () => {
    const accept = await offer();
    facilitator.settleAnswer = { success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK };
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_poor', { nonce: 12 }))).status).toBe(402);
    facilitator.settleAnswer = { success: true, transaction: 'cd'.repeat(32), network: NETWORK, payer: 'buyer' };
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_funded', { nonce: 12 }))).status).toBe(200);
  });

  it('reads the payer and nonce as tab-gate does: aliases are one account', () => {
    const alias = Uint8Array.from(accountAddressFromBase58(BUYER));
    alias[30] = 7;
    const header = (sender: string, nonce: number | string) => ({ payload: { signedTransaction: { header: { sender, nonce } } } });
    const a = exactSender(header(BUYER, 9));
    expect(a).not.toBeNull();
    expect(exactSender(header(accountAddressToBase58(alias), '9'))).toEqual(a);
    expect(exactSender(header('nobody', 9))).toBeNull();
    expect(exactSender(header(BUYER, -1))).toBeNull();
    expect(exactSender({ payload: { signedTransaction: { version: 1 } } })).toBeNull();
  });
});

describe('repair API: unsettled model calls', () => {
  it('counts unsettled repairs that asked the model against the payer, and refuses more with 429 before anything runs', async () => {
    const { fake, claude } = quietModel();
    // The hosted MCP disagrees after the prose step: every repair asks the model, then fails 502.
    const mcp = new FakeMcp();
    mcp.mode = 'wrong_param';
    const a = await build({ deps: { claude, mcp } });
    const accept = await offer();
    const header = payment(accept, 'pay_replayed');
    for (let i = 0; i < UNSETTLED_ATTEMPTS; i++) {
      const res = await repairRequest({ token: '5' }, header, { app: a });
      expect(res.status, `attempt ${i + 1}`).toBe(502);
      expect(res.headers.get(MODEL_CALL_HEADER)).toBeNull();
    }
    expect(fake.requests).toHaveLength(UNSETTLED_ATTEMPTS);
    const limited = await repairRequest({ token: '5' }, header, { app: a });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ error: 'too_many_attempts' });
    // Another payment from the same account is refused too; another account is not.
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_fresh'), { app: a })).status).toBe(429);
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_other', { sender: testAccount('other buyer') }), { app: a })).status).toBe(502);
    expect(fake.requests).toHaveLength(UNSETTLED_ATTEMPTS + 1);
    expect(facilitator.settledCalls).toHaveLength(0);
  });

  it('does not count refusals that never asked the model', async () => {
    const { fake, claude } = quietModel();
    const a = await build({ deps: { claude } });
    const accept = await offer();
    const header = payment(accept, 'pay_refused');
    for (let i = 0; i < UNSETTLED_ATTEMPTS * 2; i++) {
      expect((await repairRequest({ token: '9' }, header, { app: a })).status).toBe(404);
      expect((await repairRequest({ token: 'x' }, header, { app: a })).status).toBe(400);
    }
    // A card no prose edit can repair fails before the model.
    chain.agent = agentView({ agentUri: AGENT_URI });
    const nameless = { ...legacyCardJson(), name: undefined };
    for (let i = 0; i < UNSETTLED_ATTEMPTS; i++) expect((await repairRequest({ token: '5', card: nameless }, header, { app: a })).status).toBe(422);
    expect(fake.requests).toHaveLength(0);
    chain.agent = agentView({ metadataHash: sha(utf8(JSON.stringify(legacyCardJson()))) });
    expect((await repairRequest({ token: '5' }, header, { app: a })).status).toBe(200);
    expect(fake.requests).toHaveLength(1);
  });

  it('never passes the model-call mark to the buyer', async () => {
    const { claude } = quietModel();
    const a = await build({ deps: { claude } });
    const res = await repairRequest({ token: '5' }, payment(await offer()), { app: a });
    expect(res.status).toBe(200);
    expect(res.headers.get(MODEL_CALL_HEADER)).toBeNull();
  });
});

describe('repair API: delivery', () => {
  it('keeps a delivered repair for the header that bought it, without settling or repairing again', async () => {
    const accept = await offer();
    const header = payment(accept, 'pay_keep');
    const first = await repairRequest({ token: '5' }, header);
    expect(first.status).toBe(200);
    const body = await first.text();
    const reads = chain.reads;
    const again = await repairRequest({ token: '5' }, header);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(body);
    expect(again.headers.get('PAYMENT-RESPONSE')).toBe(first.headers.get('PAYMENT-RESPONSE'));
    expect(facilitator.verified).toHaveLength(1);
    expect(facilitator.settledCalls).toHaveLength(1);
    expect(chain.reads).toBe(reads);
    // The signed payload alone is public once the transfer is on chain: another header with it is refused.
    const rebuilt = await repairRequest({ token: '5' }, payment(accept, 'pay_keep', { identifier: 'pay_someone_else' }));
    expect(rebuilt.status).toBe(402);
    expect(await rebuilt.json()).toMatchObject({ message: 'payment_already_used' });
  });

  it('keeps a repair whose settlement did not answer; the same header settles it and gets the repair', async () => {
    const accept = await offer();
    const header = payment(accept, 'pay_lost', { nonce: 21 });
    facilitator.settleAnswer = new Error('ECONNRESET');
    const lost = await repairRequest({ token: '5' }, header);
    expect(lost.status).toBe(402);
    expect(await lost.json()).toMatchObject({ message: 'settlement_unavailable' });
    // It may be on chain: its nonce stays reserved.
    expect((await repairRequest({ token: '5' }, payment(accept, 'pay_twin', { nonce: 21 }))).status).toBe(409);
    facilitator.settleAnswer = { success: true, transaction: 'ef'.repeat(32), network: NETWORK, payer: 'buyer' };
    const reads = chain.reads;
    const verified = facilitator.verified.length;
    const resumed = await repairRequest({ token: '5' }, header);
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get('PAYMENT-RESPONSE')).not.toBeNull();
    expect(await resumed.json()).toMatchObject({ token: '5', after: { pass: true } });
    // The kept repair, settled again: no new verification, no new repair.
    expect(chain.reads).toBe(reads);
    expect(facilitator.verified).toHaveLength(verified);
    expect(facilitator.settledCalls).toHaveLength(2);
  });

  it('never settles a repair the buyer stopped waiting for', async () => {
    const accept = await offer();
    const header = payment(accept, 'pay_gone');
    const held = holdChain();
    const abort = new AbortController();
    const gone = repairRequest({ token: '5' }, header, { signal: abort.signal });
    await held.reached;
    abort.abort();
    held.release();
    const res = await gone;
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'request_aborted' });
    expect(facilitator.settledCalls).toHaveLength(0);
    // Nothing reached the chain: the same payment buys the repair later.
    expect((await repairRequest({ token: '5' }, header)).status).toBe(200);
    expect(facilitator.settledCalls).toHaveLength(1);
  });
});

/** A prose model whose answer number `gateAt` (0-based) waits until released; the others answer at once. */
function gatedModel(gateAt = 0) {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const atModel = new Promise<void>((r) => (reached = r));
  const answer = () => fakeMessage.json({ description: null, skills: [], explanations: [] });
  const steps = Array.from({ length: 16 }, (_v, i) =>
    i === gateAt
      ? async () => {
          reached();
          await gate;
          return answer();
        }
      : answer(),
  );
  const fake = new FakeClaudeClient({ [PROSE_ROUTE]: steps });
  return { fake, claude: createClaude({ client: fake, maxRetries: 0 }), release: () => release(), reached: atModel };
}

describe('repair API: slots', () => {
  it('bounds the repairs asking the model at once: beyond, 429 repairs_busy, nothing settled or counted', async () => {
    const model = gatedModel();
    const a = await build({ deps: { claude: model.claude }, options: { repairConcurrency: 1 } });
    const accept = await offer();
    const first = repairRequest({ token: '5' }, payment(accept, 'pay_slot_1'), { app: a });
    await model.reached;
    const second = payment(accept, 'pay_slot_2', { sender: testAccount('second buyer') });
    for (let i = 0; i < UNSETTLED_ATTEMPTS + 1; i++) {
      const busy = await repairRequest({ token: '5' }, second, { app: a });
      expect(busy.status).toBe(429);
      expect(busy.headers.get('retry-after')).toBe('10');
      expect(await busy.json()).toMatchObject({ error: 'repairs_busy', retryAfterSeconds: 10 });
    }
    // An unpaid request still gets the offer.
    expect((await repairRequest({ token: '5' }, undefined, { app: a })).status).toBe(402);
    expect(model.fake.requests).toHaveLength(1);
    expect(facilitator.settledCalls).toHaveLength(0);
    model.release();
    expect((await first).status).toBe(200);
    // The busy answers were not counted against the second buyer, and its nonce was freed.
    expect((await repairRequest({ token: '5' }, second, { app: a })).status).toBe(200);
    expect(facilitator.settledCalls).toHaveLength(2);
  });

  it('holds no slot while a request body trickles in', async () => {
    const model = gatedModel(-1);
    const a = await build({ deps: { claude: model.claude }, options: { repairConcurrency: 1 } });
    const accept = await offer();
    const finish: (() => void)[] = [];
    const slow = (sender: string, id: string) => {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('{"tok'));
          finish.push(() => {
            ctrl.enqueue(new TextEncoder().encode('x'));
            ctrl.close();
          });
        },
      });
      return a.request('/v1/repair', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '6', 'PAYMENT-SIGNATURE': payment(accept, id, { sender }) },
        body,
        duplex: 'half',
      } as RequestInit);
    };
    const holders = [1, 2, 3, 4].map((i) => slow(testAccount(`slow buyer ${i}`), `pay_slow_${i}`));
    while (finish.length < 4) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 10));
    const honest = await repairRequest({ token: '5' }, payment(accept, 'pay_honest', { sender: testAccount('honest buyer') }), { app: a });
    expect(honest.status).toBe(200);
    for (const f of finish) f();
    expect((await Promise.all(holders)).map((r) => r.status)).toEqual([400, 400, 400, 400]);
  });

  it('serves a kept repair again while every slot is taken', async () => {
    const model = gatedModel(1);
    const a = await build({ deps: { claude: model.claude }, options: { repairConcurrency: 1 } });
    const accept = await offer();
    const header = payment(accept, 'pay_kept_busy');
    const delivered = await repairRequest({ token: '5' }, header, { app: a });
    expect(delivered.status).toBe(200);
    const body = await delivered.text();
    const holder = repairRequest({ token: '5' }, payment(accept, 'pay_holder', { sender: testAccount('holder') }), { app: a });
    await model.reached;
    const again = await repairRequest({ token: '5' }, header, { app: a });
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(body);
    model.release();
    expect((await holder).status).toBe(200);
  });
});

describe('PaymentLog', () => {
  const kept = (body: string): KeptRepair => ({ binding: 'b', status: 200, contentType: 'application/json', body, state: 'delivered', headers: {}, settle: null });

  it('holds a settled nonce for NONCE_HOLD_MS, then frees it', () => {
    let now = 0;
    const log = new PaymentLog(() => now);
    expect(log.reserveNonce('n', 'a')).toBe(true);
    log.holdNonce('n', 'a');
    expect(log.reserveNonce('n', 'b')).toBe(false);
    now += NONCE_HOLD_MS - 1;
    expect(log.reserveNonce('n', 'b')).toBe(false);
    now += 1;
    expect(log.reserveNonce('n', 'b')).toBe(true);
  });

  it('refuses a payer with too many unsettled model calls until the oldest leaves the window', () => {
    let now = 0;
    const log = new PaymentLog(() => now);
    for (let i = 0; i < UNSETTLED_ATTEMPTS; i++) {
      expect(log.checkAttempts('p')).toEqual({ ok: true });
      log.countAttempt('p');
      now += 1_000;
    }
    expect(log.checkAttempts('p')).toEqual({ ok: false, scope: 'payer', retryAfterSeconds: (ATTEMPT_WINDOW_MS - UNSETTLED_ATTEMPTS * 1_000) / 1_000 });
    expect(log.checkAttempts('q')).toEqual({ ok: true });
    now = ATTEMPT_WINDOW_MS;
    expect(log.checkAttempts('p')).toEqual({ ok: true });
  });

  it('caps unsettled model calls of all payers together: many accounts each settling nothing cannot keep the repair slots busy, and a payer that settled is still served', () => {
    let now = 0;
    const log = new PaymentLog(() => now);
    log.countSettled('paying');
    // A dozen faucet accounts, each below its own limit, settle nothing.
    for (let i = 0; i < UNSETTLED_GLOBAL_ATTEMPTS; i++) {
      const payer = `faucet${i % 12}`;
      expect(log.checkAttempts(payer)).toEqual({ ok: true });
      log.countAttempt(payer);
      now += 1_000;
    }
    // Before the fix a thirteenth account (or any of them, under its own limit) still got the model.
    expect(log.checkAttempts('faucet12')).toEqual({ ok: false, scope: 'new_payers', retryAfterSeconds: (GLOBAL_ATTEMPT_WINDOW_MS - UNSETTLED_GLOBAL_ATTEMPTS * 1_000) / 1_000 });
    expect(log.checkAttempts('faucet0')).toMatchObject({ ok: false, scope: 'new_payers' });
    expect(log.checkAttempts('paying')).toEqual({ ok: true });
    now = GLOBAL_ATTEMPT_WINDOW_MS;
    expect(log.checkAttempts('faucet12')).toEqual({ ok: true });
  });

  it('keeps at most MAX_KEPT_REPAIRS repairs and MAX_KEPT_BYTES, the oldest going first; their payments stay used', () => {
    let now = 0;
    const log = new PaymentLog(() => now);
    for (let i = 0; i <= MAX_KEPT_REPAIRS; i++) {
      expect(log.claim(`id${i}`)).toBe(true);
      log.consume(`id${i}`, `${i}`.padStart(64, '0'), kept('x'));
    }
    expect(log.kept('id0')).toBeNull();
    expect(log.kept('id1')).not.toBeNull();
    expect(log.claim('id0')).toBe(false);
    const big = 'y'.repeat(MAX_KEPT_BYTES / 4);
    for (let i = 0; i < 5; i++) log.keep(`big${i}`, kept(big));
    expect(log.kept('big0')).toBeNull();
    expect(log.kept('big4')).not.toBeNull();
    now += DELIVERY_RETENTION_MS;
    expect(log.kept('big4')).toBeNull();
    expect(log.claim('id1')).toBe(true);
  });
});
