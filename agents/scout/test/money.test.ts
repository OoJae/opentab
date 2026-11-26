import { describe, expect, it } from 'vitest';
import { probeMethod, type SellerConfig, SellerConfigSchema, sellerApi, tabPriceCap } from '../src/config.js';
import { readOffer } from '../src/money/offers.js';
import { ExactGuard, probeSeller, ProbeOnlyPayments, TabStateFile } from '../src/money/payments.js';
import { decidePayment, type HeldTab, SpendLedger, tabCredit, type VetResult } from '../src/money/policy.js';
import { runPool } from '../src/money/pool.js';
import { vetSeller } from '../src/money/vetting.js';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addr, CCD, NETWORK, T0 } from './support/fixtures.js';
import { FakeChain, indexerApp, indexerClient, offerFor, runConfig } from './support/fakes.js';
import { makeAgent } from './support/fixtures.js';

const SELLER_WALLET = addr('meter wallet');
const SELLER_OWNER = addr('meter owner');
const meter: SellerConfig = { id: 'meter', origin: 'https://meter.opentab.example', token: 201n, probePath: '/v1/agents?limit=1' };
const policy = runConfig([meter]).policy;
const okVet: VetResult = { ok: true, reasons: [], wallet: SELLER_WALLET, owner: SELLER_OWNER, registered: true };

function header(accepts: unknown[], extra: Record<string, unknown> = {}): string {
  return Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: 'https://meter.opentab.example/v1/agents' }, accepts, ...extra })).toString('base64');
}
const exactAccept = (payTo = SELLER_WALLET, amount = '19000000', asset = 'CCD', network = NETWORK) => ({
  scheme: 'exact',
  network,
  asset,
  amount,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { feePayer: addr('sponsor') },
});
const batchAccept = (payTo = SELLER_WALLET, network = NETWORK, maxPricePerCall = '1000000') => ({
  scheme: 'batch-settlement',
  network,
  amount: maxPricePerCall,
  payTo,
  extra: { binding: 'ccd-tab/v1', bureau: { index: '13064', subindex: '0' }, sellerToken: '201', termsUrl: 'https://meter.opentab.example/.well-known/ccd-tab/terms', maxPricePerCall },
});

describe('readOffer', () => {
  it('reads both accepts of a 402', () => {
    const o = readOffer('meter', 402, header([exactAccept(), batchAccept()]), NETWORK);
    expect(o.error).toBeNull();
    expect(o.schemes).toEqual(['exact', 'batch-settlement']);
    expect(o.tab).toEqual({ payTo: SELLER_WALLET, sellerToken: 201n, bureau: { index: 13064n, subindex: 0n }, termsUrl: 'https://meter.opentab.example/.well-known/ccd-tab/terms', maxPricePerCall: CCD });
    expect(o.exact).toEqual({ payTo: SELLER_WALLET, amount: 19n * CCD, feePayer: addr('sponsor') });
  });

  it('ignores accepts on another network and non-CCD exact assets', () => {
    const o = readOffer('meter', 402, header([exactAccept(SELLER_WALLET, '1', 'USDR'), batchAccept(SELLER_WALLET, 'ccd:00000000000000000000000000000000')]), NETWORK);
    expect(o.tab).toBeNull();
    expect(o.exact).toBeNull();
    expect(o.error).toMatch(/no tab or CCD exact/);
  });

  it('fails closed on a non-402, a missing header or garbage', () => {
    expect(readOffer('meter', 200, null, NETWORK).error).toMatch(/answered 200/);
    expect(readOffer('meter', 402, null, NETWORK).error).toMatch(/PAYMENT-REQUIRED/);
    expect(readOffer('meter', 402, 'not base64 !!', NETWORK)).toMatchObject({ tab: null, exact: null, error: 'malformed 402: malformed_response' });
    expect(readOffer('meter', 402, Buffer.from('{"x402Version":1}').toString('base64'), NETWORK).error).toMatch(/malformed/);
  });
});

describe('decidePayment', () => {
  const ledger = (): SpendLedger => new SpendLedger(policy);
  const base = { seller: meter, offer: offerFor('meter', 201n, SELLER_WALLET), vet: okVet, held: null, policy } as const;
  /** A held tab of 100 CCD with nothing outstanding. */
  const held = (tabId: bigint, maxPricePerCall: bigint, over: Partial<HeldTab> = {}): HeldTab => ({ tabId, maxPricePerCall, limit: 100n * CCD, outstanding: 0n, ...over });

  it('refuses sellers off the allow-list, even for refuse', () => {
    expect(decidePayment({ ...base, seller: undefined, requested: 'tab', ledger: ledger() })).toMatchObject({ outcome: 'refused', policy: expect.stringMatching(/^unknown_seller/) });
    expect(decidePayment({ ...base, seller: undefined, requested: 'refuse', ledger: ledger() }).outcome).toBe('refused');
  });

  it('always accepts refusing an allow-listed seller', () => {
    expect(decidePayment({ ...base, vet: null, offer: null, requested: 'refuse', ledger: ledger() })).toMatchObject({ outcome: 'accepted', action: 'refuse_seller' });
  });

  it('opens a tab when none is held and uses a held one', () => {
    expect(decidePayment({ ...base, requested: 'tab', ledger: ledger() })).toMatchObject({ outcome: 'accepted', method: 'tab', action: 'open_tab', perCall: CCD });
    expect(decidePayment({ ...base, held: held(7n, CCD), requested: 'tab', ledger: ledger() })).toMatchObject({ action: 'use_tab', policy: 'use held tab 7' });
    expect(decidePayment({ ...base, held: held(7n, CCD), requested: 'tab', ledger: ledger() })).not.toHaveProperty('repriceTo');
  });

  it('uses a held tab only while its actual limit has room for one call', () => {
    // A 5 CCD tab (it opened at the room its line left) with 4.5 CCD outstanding: half a call left.
    expect(decidePayment({ ...base, held: held(7n, CCD, { limit: 5n * CCD, outstanding: 4n * CCD + CCD / 2n }), requested: 'tab', ledger: ledger() })).toEqual({
      outcome: 'refused',
      policy: `tab_limit_reached: tab 7 has ${CCD / 2n} of its ${5n * CCD} microCCD limit left, under one call at ${CCD}; it settles at the end of its cycle`,
    });
    expect(decidePayment({ ...base, held: held(7n, CCD, { limit: 5n * CCD, outstanding: 4n * CCD }), requested: 'tab', ledger: ledger() })).toMatchObject({ action: 'use_tab' });
    expect(tabCredit(held(7n, CCD, { limit: 5n * CCD, outstanding: 6n * CCD }))).toBe(0n);
  });

  it('re-prices a held tab to the seller\'s current offer instead of refusing it', () => {
    // The seller lowered its price: the held tab was attached at 200 times the offer.
    expect(decidePayment({ ...base, held: held(32n, 200n * CCD), requested: 'tab', ledger: ledger() })).toEqual({
      outcome: 'accepted',
      method: 'tab',
      action: 'use_tab',
      perCall: CCD,
      repriceTo: CCD,
      policy: `use held tab 32, re-priced from ${200n * CCD} to ${CCD} microCCD per call (the seller's current offer)`,
    });
    // A raised price is re-priced too, but only within the per-call cap.
    expect(decidePayment({ ...base, held: held(32n, CCD / 2n), requested: 'tab', ledger: ledger() })).toMatchObject({ action: 'use_tab', repriceTo: CCD });
    expect(decidePayment({ ...base, held: held(32n, CCD / 2n), policy: { ...policy, maxPricePerCall: CCD / 2n }, requested: 'tab', ledger: ledger() })).toMatchObject({
      outcome: 'refused',
      policy: expect.stringMatching(/^over_price_cap/),
    });
  });

  it('refuses a seller that failed vetting or was not vetted', () => {
    expect(decidePayment({ ...base, vet: { ...okVet, ok: false, reasons: ['wallet_is_owner'] }, requested: 'tab', ledger: ledger() }).policy).toBe('seller_failed_vetting: wallet_is_owner');
    expect(decidePayment({ ...base, vet: null, requested: 'exact', ledger: ledger() }).policy).toMatch(/^not_vetted/);
  });

  it('refuses without a usable offer', () => {
    const none = { ...offerFor('meter', 201n, SELLER_WALLET, { noTab: true, noExact: true }), error: 'down' };
    expect(decidePayment({ ...base, offer: none, requested: 'tab', ledger: ledger() }).policy).toBe('no_offer: down');
    expect(decidePayment({ ...base, offer: null, requested: 'tab', ledger: ledger() }).policy).toMatch(/not probed/);
  });

  it('enforces the tab rules', () => {
    const l = ledger();
    expect(decidePayment({ ...base, offer: offerFor('meter', 201n, SELLER_WALLET, { noTab: true }), requested: 'tab', ledger: l }).policy).toMatch(/^no_tab_accept/);
    expect(decidePayment({ ...base, offer: offerFor('meter', 999n, SELLER_WALLET), requested: 'tab', ledger: l }).policy).toMatch(/^wrong_seller_token/);
    expect(decidePayment({ ...base, offer: offerFor('meter', 201n, SELLER_WALLET, { tabPrice: CCD + 1n }), requested: 'tab', ledger: l }).policy).toMatch(/^over_price_cap/);
    expect(decidePayment({ ...base, vet: { ...okVet, registered: false }, requested: 'tab', ledger: l }).policy).toMatch(/^seller_not_registered/);
    const tight = { ...policy, tab: { ...policy.tab, limit: policy.sellerBudget + 1n } };
    expect(decidePayment({ ...base, policy: tight, requested: 'tab', ledger: new SpendLedger(tight) }).policy).toMatch(/^tab_limit_over_budget/);
  });

  it('enforces the exact rules', () => {
    expect(decidePayment({ ...base, requested: 'exact', ledger: ledger() })).toMatchObject({ outcome: 'accepted', action: 'pay_exact', perCall: policy.maxExactPerCall });
    expect(decidePayment({ ...base, offer: offerFor('meter', 201n, SELLER_WALLET, { noExact: true }), requested: 'exact', ledger: ledger() }).policy).toMatch(/^no_exact_accept/);
    expect(decidePayment({ ...base, offer: offerFor('meter', 201n, SELLER_WALLET, { exactAmount: 1_000n * CCD }), requested: 'exact', ledger: ledger() }).policy).toMatch(/^over_exact_cap/);
    expect(decidePayment({ ...base, held: held(3n, CCD), requested: 'exact', ledger: ledger() }).policy).toMatch(/^tab_held/);
  });

  it('refuses when the budget has no room', () => {
    const p = { ...policy, maxCalls: 0 };
    expect(decidePayment({ ...base, policy: p, requested: 'tab', ledger: new SpendLedger(p) }).policy).toBe('budget_exhausted');
    expect(decidePayment({ ...base, policy: p, requested: 'exact', ledger: new SpendLedger(p) }).policy).toBe('budget_exhausted');
  });
});

describe('SpendLedger', () => {
  it('reserves within the per-seller, per-run and call caps', () => {
    const l = new SpendLedger({ ...policy, sellerBudget: 3n, runBudget: 5n, maxCalls: 10 });
    expect(l.reserve('a', 2n)).toBe(true);
    expect(l.reserve('a', 2n)).toBe(false);
    expect(l.reserve('a', 1n)).toBe(true);
    expect(l.remaining('a')).toBe(0n);
    expect(l.reserve('b', 2n)).toBe(true);
    expect(l.reserve('b', 1n)).toBe(false);
    expect(l.remaining('b')).toBe(0n);
    l.charge('a', 2n);
    expect(l.bySeller()).toEqual([
      { sellerId: 'a', calls: 2, reserved: 3n, charged: 2n },
      { sellerId: 'b', calls: 1, reserved: 2n, charged: 0n },
    ]);
    expect(l.calls).toBe(3);
    expect(l.reserved).toBe(5n);
  });

  it('caps a seller at its tab\'s credit, and says which cap stopped a call', () => {
    const l = new SpendLedger({ ...policy, sellerBudget: 10n, runBudget: 20n, maxCalls: 10 });
    expect(l.reserve('notary', 2n)).toBe(true);
    // The tab opened at 5: what is reserved so far plus 5 more.
    l.capSeller('notary', 5n);
    expect(l.remaining('notary')).toBe(5n);
    expect(l.reserve('notary', 2n)).toBe(true);
    expect(l.reserve('notary', 2n)).toBe(true);
    expect(l.shortfall('notary', 2n)).toBe('tab_limit');
    expect(l.reserve('notary', 2n)).toBe(false);
    expect(l.remaining('notary')).toBe(1n);
    // A cap only tightens; other sellers keep their budgets.
    l.capSeller('notary', 100n);
    expect(l.remaining('notary')).toBe(1n);
    expect(l.shortfall('meter', 10n)).toBeNull();
    expect(l.shortfall('meter', 11n)).toBe('budget');
    expect(l.reserve('notary', 1n)).toBe(true);
    expect(l.shortfall('notary', 0n)).toBeNull();
  });

  it('drops a seller\'s tab cap when no tab is held any more', () => {
    const l = new SpendLedger({ ...policy, sellerBudget: 10n, runBudget: 20n, maxCalls: 10 });
    l.capSeller('notary', 2n);
    expect(l.reserve('notary', 2n)).toBe(true);
    expect(l.shortfall('notary', 2n)).toBe('tab_limit');
    l.uncapSeller('notary');
    expect(l.shortfall('notary', 2n)).toBeNull();
    expect(l.remaining('notary')).toBe(8n);
    // A new tab of 3: reserved so far plus 3 more, not the old tab's cap.
    l.capSeller('notary', 3n);
    expect(l.remaining('notary')).toBe(3n);
  });

  it('caps the number of calls and refuses negative amounts', () => {
    const l = new SpendLedger({ ...policy, maxCalls: 1 });
    expect(l.hasRoom('a', -1n)).toBe(false);
    expect(l.reserve('a', 0n)).toBe(true);
    expect(l.reserve('a', 0n)).toBe(false);
  });
});

describe('vetSeller', () => {
  const sellerAgent = { ...makeAgent(201n, SELLER_OWNER, { wallet: SELLER_WALLET }).view };
  const deps = (opts: Parameters<typeof indexerApp>[0] = { agents: [], sellers: { '201': SELLER_WALLET } }, chain = new FakeChain().addAgent(sellerAgent)) => ({
    chain,
    indexer: indexerClient(indexerApp(opts)),
    now: () => T0,
  });

  it('passes a registered seller whose accepts pay its registry wallet', async () => {
    expect(await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET), deps())).toEqual({ ok: true, reasons: [], wallet: SELLER_WALLET, owner: SELLER_OWNER, registered: true });
  });

  it('lists every failure', async () => {
    const other = addr('somebody else');
    const v = await vetSeller(meter, offerFor('meter', 202n, other), deps({ agents: [], sellers: { '201': other }, flagged: { [SELLER_OWNER]: new Date(T0 + 86_400_000).toISOString() } }));
    expect(v.ok).toBe(false);
    expect(v.reasons).toEqual(['tab_pay_to_not_registry_wallet', 'tab_names_another_seller', 'exact_pay_to_not_registry_wallet', 'bureau_wallet_differs', 'owner_flagged']);
  });

  it('refuses a wallet equal to its owner, a revoked agent and a missing wallet', async () => {
    const same = new FakeChain().addAgent({ ...sellerAgent, agentWallet: SELLER_OWNER, status: 'Revoked' });
    expect((await vetSeller(meter, offerFor('meter', 201n, SELLER_OWNER), deps(undefined, same))).reasons).toEqual(expect.arrayContaining(['agent_revoked', 'wallet_is_owner']));
    const none = new FakeChain().addAgent({ ...sellerAgent, agentWallet: null });
    expect((await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET, { noTab: true, noExact: true }), deps(undefined, none))).reasons).toContain('no_agent_wallet');
  });

  it('accepts an unregistered seller for exact only, with no standing record', async () => {
    const v = await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET, { noTab: true }), deps({ agents: [] }));
    expect(v).toMatchObject({ ok: true, registered: false });
  });

  it('fails closed when the chain or the standing API cannot be read', async () => {
    const down = new FakeChain();
    down.fail = true;
    expect((await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET), deps(undefined, down))).reasons).toEqual(['chain_unavailable: agentOf could not be read']);
    expect((await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET), deps(undefined, new FakeChain()))).reasons).toEqual(['agent_not_found']);
    expect((await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET), deps({ agents: [], sellers: { '201': SELLER_WALLET }, standingDown: true }))).reasons).toEqual(['standing_unavailable']);
  });

  it('ignores an expired flag', async () => {
    const v = await vetSeller(meter, offerFor('meter', 201n, SELLER_WALLET), deps({ agents: [], sellers: { '201': SELLER_WALLET }, flagged: { [SELLER_OWNER]: new Date(T0 - 1).toISOString() } }));
    expect(v.ok).toBe(true);
  });
});

describe('ExactGuard', () => {
  const upstream = (status: number, hdr: string | null): typeof fetch => async () => new Response('{}', { status, headers: hdr === null ? {} : { 'PAYMENT-REQUIRED': hdr } });

  it('passes a 402 whose CCD exact accepts pay the pinned wallet within the cap', async () => {
    const g = new ExactGuard(upstream(402, header([exactAccept()])), NETWORK);
    g.pin(meter.origin, { payTo: SELLER_WALLET, maxAmount: 25n * CCD });
    expect((await g.fetch(`${meter.origin}/v1/agents/1`)).status).toBe(402);
  });

  it('turns a changed payTo, an over-cap price, an unpinned seller or a malformed 402 into a local 409', async () => {
    for (const [hdr, pinned] of [
      [header([exactAccept(addr('attacker'))]), true],
      [header([exactAccept(SELLER_WALLET, '26000000')]), true],
      [header([exactAccept()]), false],
      ['%%%', true],
    ] as const) {
      const g = new ExactGuard(upstream(402, hdr), NETWORK);
      if (pinned) g.pin(meter.origin, { payTo: SELLER_WALLET, maxAmount: 25n * CCD });
      const res = await g.fetch(`${meter.origin}/v1/agents/1`);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'offer_changed' });
    }
  });

  it('leaves paid requests and non-402 answers alone', async () => {
    const g = new ExactGuard(upstream(402, header([exactAccept(addr('attacker'))])), NETWORK);
    expect((await g.fetch(`${meter.origin}/x`, { headers: { 'PAYMENT-SIGNATURE': 'abc' } })).status).toBe(402);
    expect((await new ExactGuard(upstream(200, null), NETWORK).fetch(`${meter.origin}/x`)).status).toBe(200);
  });
});

describe('probing and dry-run payments', () => {
  it('probes the seller path unpaid', async () => {
    const seen: string[] = [];
    const f: typeof fetch = async (input) => {
      seen.push(String(input));
      return new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': header([exactAccept(), batchAccept()]) } });
    };
    const o = await probeSeller(f, meter, NETWORK);
    expect(seen).toEqual(['https://meter.opentab.example/v1/agents?limit=1']);
    expect(o.tab?.maxPricePerCall).toBe(CCD);
    const dry = new ProbeOnlyPayments(f, NETWORK);
    expect((await dry.probe(meter)).exact?.amount).toBe(19n * CCD);
    expect(dry.held()).toBeNull();
    await expect(dry.pay()).rejects.toMatchObject({ code: 'dry_run' });
    await expect(dry.openTab()).rejects.toMatchObject({ code: 'dry_run' });
    expect(await dry.settle()).toBeNull();
  });

  it("probes a Notary seller's paid lint with a POST, as tab-gate prices it", async () => {
    const seen: { method: string; url: string; type: string | null; body: string }[] = [];
    const f: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      seen.push({ method: req.method, url: req.url, type: req.headers.get('content-type'), body: await req.text() });
      return new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': header([batchAccept()]) } });
    };
    const notary: SellerConfig = { id: 'notary', origin: 'https://notary.opentab.example', token: 202n, probePath: '/v1/lint/bulk', api: 'notary' };
    const o = await probeSeller(f, notary, NETWORK);
    expect(seen).toEqual([{ method: 'POST', url: 'https://notary.opentab.example/v1/lint/bulk', type: 'application/json', body: '{}' }]);
    expect(o.tab).not.toBeNull();
    expect(o.exact).toBeNull();
  });
});

describe('seller allow-list entries', () => {
  it('reads a Notary entry with its defaults and its own price cap, and leaves a Meter entry as it was', () => {
    const sellers = SellerConfigSchema.array().parse([
      { id: 'meter', origin: 'https://meter.opentab.example', token: '201' },
      { id: 'notary', origin: 'https://notary.opentab.example', token: '202', api: 'notary', maxPricePerCallMicroCcd: '2000000' },
    ]);
    expect(sellers).toEqual([
      { id: 'meter', origin: 'https://meter.opentab.example', token: 201n, probePath: '/v1/agents?limit=1' },
      { id: 'notary', origin: 'https://notary.opentab.example', token: 202n, probePath: '/v1/lint/bulk', api: 'notary', maxPricePerCall: 2_000_000n },
    ]);
    const [m, n] = sellers as [SellerConfig, SellerConfig];
    expect([sellerApi(m), probeMethod(m), sellerApi(n), probeMethod(n)]).toEqual(['meter', 'GET', 'notary', 'POST']);
    expect(policy.maxPricePerCall).toBe(CCD);
    expect([tabPriceCap(m, policy), tabPriceCap(n, policy)]).toEqual([CCD, 2n * CCD]);
    expect(probeMethod({ ...n, probeMethod: 'GET' })).toBe('GET');
    for (const bad of [{ api: 'bank' }, { probeMethod: 'PUT' }, { maxPricePerCallMicroCcd: '-1' }, { maxPricePerCallMicroCcd: 2 }]) {
      expect(SellerConfigSchema.safeParse({ id: 'x', origin: 'https://x.example.com', token: '1', ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('TabStateFile', () => {
  it('round-trips with owner-only permissions and fails closed on corruption', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scout-tabs-'));
    const state = new TabStateFile(dir);
    expect(await state.load()).toEqual([]);
    const rec = { sellerId: 'meter', origin: meter.origin, sellerToken: '201', tabId: '5', maxPricePerCall: '1000000' };
    await state.save([rec]);
    expect(await state.load()).toEqual([rec]);
    expect((await stat(path.join(dir, 'tabs.json'))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path.join(dir, 'tabs.json'), 'utf8')).version).toBe(1);
    await writeFile(path.join(dir, 'tabs.json'), '{"version":1,"tabs":[{"tabId":"x"}]}');
    await expect(state.load()).rejects.toThrow(/corrupt/);
  });
});

describe('runPool', () => {
  it('keeps order and bounds concurrency', async () => {
    let active = 0;
    let peak = 0;
    const out = await runPool([5, 1, 3, 2, 4], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, n));
      active--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 30, 20, 40]);
    expect(peak).toBe(2);
    expect(await runPool([], 3, async () => 1)).toEqual([]);
    await expect(runPool([1], 0, async () => 1)).rejects.toThrow(RangeError);
  });
});
