import { describe, expect, it, vi } from 'vitest';
import { probeMethod, type SellerConfig, SellerConfigSchema, sellerApi, tabPriceCap } from '../src/config.js';
import { readOffer } from '../src/money/offers.js';
import { ClientError } from '@opentab/client';
import { ClientPayments, ExactGuard, probeSeller, ProbeOnlyPayments, TabStateFile } from '../src/money/payments.js';
import { decidePayment, type HeldTab, SpendLedger, tabCredit, type VetResult } from '../src/money/policy.js';
import { runPool } from '../src/money/pool.js';
import { vetSeller } from '../src/money/vetting.js';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SettlementGate } from '../src/money/settlement.js';
import { scoutHealth } from '../src/service.js';
import { addr, CCD, NETWORK, T0 } from './support/fixtures.js';
import { FakeChain, indexerApp, indexerClient, memoryLog, offerFor, runConfig } from './support/fakes.js';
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
  it('applies concurrent changes one at a time, so none fails or is lost', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scout-tabs-'));
    const state = new TabStateFile(dir);
    const rec = (i: number) => ({ sellerId: `s${i}`, origin: meter.origin, sellerToken: '201', tabId: String(i), maxPricePerCall: '1000000' });
    await Promise.all(Array.from({ length: 40 }, (_, i) => state.update((tabs) => [...tabs, rec(i)])));
    expect((await state.load()).map((r) => Number(r.tabId)).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i));
    // A failed change does not stop the next one.
    await expect(state.update(() => { throw new Error('bad change'); })).rejects.toThrow('bad change');
    await state.update((tabs) => tabs.slice(0, 1));
    expect(await state.load()).toHaveLength(1);
  });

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

/** A Tab as ClientPayments sees it (TEST ONLY): its view, its buyer status, lane 0's head, fetch and settle(). */
class FakeTab {
  readonly tabId: bigint;
  view: {
    status: 'Active' | 'Defaulted' | 'Closed';
    limit: bigint;
    settledTotal: bigint;
    openedAt: bigint;
    cycleMs: bigint;
    graceMs: bigint;
    settleWindowMs: bigint;
    lastSettledCycle: number | null;
    lineId: bigint;
    maxLanes: number;
    lanes: { seq: bigint; chargedCumulative: bigint }[];
  };
  outstanding = 2n * CCD;
  /** Lane 0's last receipt: its cumulative and the issued_at of the voucher it answers (null: unknown, as after a snapshot resync). */
  head: { cumulative: bigint; voucherIssuedAt: bigint | null } = { cumulative: 0n, voucherIssuedAt: null };
  /** The clock a paid call dates its voucher with. */
  clock: () => number = () => T0;
  readonly settles: string[] = [];
  settleImpl: (() => Promise<{ cycle: number; amount: bigint; acked: boolean; txHash: string } | null>) | null = null;

  constructor(tabId: bigint, status: 'Active' | 'Defaulted' | 'Closed' = 'Active') {
    this.tabId = tabId;
    this.view = {
      status,
      limit: 20n * CCD,
      settledTotal: 0n,
      openedAt: BigInt(T0),
      cycleMs: 1_800_000n,
      graceMs: 180_000n,
      settleWindowMs: 600_000n,
      lastSettledCycle: null,
      lineId: 3n,
      maxLanes: 2,
      lanes: [
        { seq: 0n, chargedCumulative: 0n },
        { seq: 0n, chargedCumulative: 0n },
      ],
    };
  }

  status() {
    return { tabId: this.tabId, limit: this.view.limit, settledTotal: this.view.settledTotal, receiptedTotal: this.outstanding, outstanding: this.outstanding, calls: 0, lanes: [] };
  }

  laneHead(lane: number) {
    const h = lane === 0 ? this.head : { cumulative: 0n, voucherIssuedAt: null };
    return { seq: h.cumulative > 0n ? 1n : 0n, cumulative: h.cumulative, receiptHash: new Uint8Array(32), issuedAt: h.voucherIssuedAt ?? 0n, voucherIssuedAt: h.voucherIssuedAt };
  }

  /** One paid call of 1 CCD on lane 0, its voucher dated by `clock`. */
  async fetch(): Promise<Response> {
    this.outstanding += CCD;
    this.head = { cumulative: this.view.settledTotal + this.outstanding, voucherIssuedAt: BigInt(this.clock()) };
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }

  async settle(opts: { through: string }) {
    this.settles.push(opts.through);
    if (this.settleImpl !== null) return this.settleImpl();
    return { cycle: 1, amount: this.outstanding, acked: true, txHash: 'ab'.repeat(32) };
  }

  /** Settles everything receipted through `cycle`, as the chain would record it. */
  settleAll(cycle: number) {
    const amount = this.outstanding;
    this.view = { ...this.view, settledTotal: this.view.settledTotal + amount, lastSettledCycle: cycle, lanes: [{ seq: 1n, chargedCumulative: this.head.cumulative }, { seq: 0n, chargedCumulative: 0n }] };
    this.outstanding = 0n;
    return { cycle, amount, acked: true, txHash: 'ab'.repeat(32) };
  }
}

/** The buyer client's attach/tabAt/openTab over FakeTabs (TEST ONLY). `attachErrors` are thrown first, in order; `attachErrorsFor` and `stall` per tab. */
class FakeBuyer {
  readonly byId = new Map<bigint, FakeTab>();
  readonly #at = new Map<string, FakeTab>();
  readonly attachErrors: unknown[] = [];
  readonly attachErrorsFor = new Map<bigint, unknown[]>();
  /** An attach of this tab waits for the promise first. */
  readonly stall = new Map<bigint, Promise<void>>();
  attachCalls = 0;
  #opened = 100n;

  async attach(tabId: bigint, opts: { url: string; maxPricePerCall: bigint }): Promise<FakeTab> {
    this.attachCalls += 1;
    const stalled = this.stall.get(tabId);
    if (stalled !== undefined) await stalled;
    const err = this.attachErrorsFor.get(tabId)?.shift() ?? this.attachErrors.shift();
    if (err !== undefined) throw err;
    const tab = this.byId.get(tabId);
    if (tab === undefined) throw new ClientError('unknown_tab', `tab ${tabId} does not exist`);
    if (tab.view.lineId !== 3n) throw new ClientError('wrong_line', `tab ${tabId} belongs to line ${tab.view.lineId}`);
    this.#at.set(new URL(opts.url).origin, tab);
    return tab;
  }

  tabAt(url: string): FakeTab | undefined {
    return this.#at.get(new URL(url).origin);
  }

  /** The next openTab opens its tab on chain, then fails with this error naming it (COR-15). */
  failAfterOpen: ((tabId: bigint) => unknown) | null = null;

  async openTab(opts: { url: string; limit: bigint }) {
    await new Promise((r) => setTimeout(r, 0));
    if (this.failAfterOpen !== null) {
      const fail = this.failAfterOpen;
      this.failAfterOpen = null;
      this.#opened += 1n;
      const lost = new FakeTab(this.#opened);
      lost.outstanding = 0n;
      this.byId.set(lost.tabId, lost);
      throw fail(lost.tabId);
    }
    this.#opened += 1n;
    const tab = new FakeTab(this.#opened);
    tab.outstanding = 0n;
    this.byId.set(tab.tabId, tab);
    this.#at.set(new URL(opts.url).origin, tab);
    return { tab, limit: opts.limit, openTx: { txHash: 'ef'.repeat(32) } };
  }

  async payExact(): Promise<never> {
    throw new Error('unused');
  }
}

const unavailable = (): Error => Object.assign(new Error('14 UNAVAILABLE: Received HTTP status code 429'), { code: 'UNAVAILABLE' });

describe('ClientPayments with saved tabs', () => {
  const notary: SellerConfig = { id: 'notary', origin: 'https://notary.opentab.example', token: 202n, probePath: '/v1/lint/bulk', api: 'notary' };
  const rec = (seller: SellerConfig, tabId: bigint) => ({ sellerId: seller.id, origin: seller.origin, sellerToken: seller.token.toString(), tabId: tabId.toString(), maxPricePerCall: '1000000' });

  async function setup(records: ReturnType<typeof rec>[], opts: { attempts?: number; chain?: Map<bigint, FakeTab['view'] | null>; now?: () => number } = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'scout-pay-'));
    const state = new TabStateFile(dir);
    await state.save(records);
    const buyer = new FakeBuyer();
    const sleeps: number[] = [];
    const log = memoryLog();
    const payments = new ClientPayments({
      client: buyer as never,
      guard: new ExactGuard(fetch, NETWORK),
      fetch,
      network: NETWORK,
      state,
      retry: { attempts: opts.attempts ?? 3, baseDelayMs: 10, sleep: async (ms) => void sleeps.push(ms) },
      ...(opts.chain === undefined ? {} : { chain: { tabOf: async (id: bigint) => (opts.chain?.get(id) ?? null) as never } }),
      ...(opts.now === undefined ? {} : { now: opts.now }),
      log,
    });
    return { state, buyer, payments, sleeps, log };
  }

  it('keeps a saved tab through one UNAVAILABLE at restore and attaches it on the retry', async () => {
    const { state, buyer, payments, sleeps } = await setup([rec(meter, 33n)]);
    buyer.byId.set(33n, new FakeTab(33n));
    buyer.attachErrors.push(unavailable());
    expect(await payments.restore([meter])).toEqual({ attached: 1, defaulted: 0, pending: 0, dropped: 0, unmatched: 0 });
    expect(buyer.attachCalls).toBe(2);
    expect(sleeps).toEqual([10]);
    expect(await state.load()).toEqual([rec(meter, 33n)]);
    expect(payments.held(meter)).toMatchObject({ tabId: 33n, outstanding: 2n * CCD });
  });

  it('saves and attaches a tab its failed openTab opened on chain, and opens no second one (COR-15)', async () => {
    const { state, buyer, payments } = await setup([]);
    buyer.failAfterOpen = (tabId) =>
      new ClientError('submitted_unconfirmed', `tab ${tabId} with this agreement is open on chain: attach it`, { details: { agreementHash: 'aa'.repeat(32), tabId: tabId.toString() } });
    await expect(payments.openTab(meter, offerFor('meter', 201n, SELLER_WALLET).tab as never, policy.tab)).rejects.toMatchObject({ code: 'submitted_unconfirmed' });
    expect(payments.held(meter)).toMatchObject({ tabId: 101n });
    expect((await state.load()).map((r) => r.tabId)).toEqual(['101']);
    // An error that names no tab changes nothing.
    buyer.failAfterOpen = () => new ClientError('handshake_failed', 'refused', { details: {} });
    await expect(payments.openTab(notary, offerFor('notary', 202n, SELLER_WALLET).tab as never, policy.tab)).rejects.toMatchObject({ code: 'handshake_failed' });
    expect(payments.held(notary)).toBeNull();
    expect((await state.load()).map((r) => r.tabId)).toEqual(['101']);
  });

  it('keeps a tab it cannot attach yet, refuses to open another or settle it, and attaches it on the next try', async () => {
    const { state, buyer, payments } = await setup([rec(meter, 33n)]);
    buyer.byId.set(33n, new FakeTab(33n));
    buyer.attachErrors.push(unavailable(), unavailable(), unavailable());
    expect(await payments.restore([meter])).toEqual({ attached: 0, defaulted: 0, pending: 1, dropped: 0, unmatched: 0 });
    // The record stays: before the fix, one error rewrote tabs.json without it.
    expect(await state.load()).toEqual([rec(meter, 33n)]);
    expect(payments.held(meter)).toBeNull();
    expect(payments.pending()).toEqual([{ sellerId: 'meter', tabId: 33n, failures: 3, error: 'UNAVAILABLE' }]);
    await expect(payments.openTab(meter, offerFor('meter', 201n, SELLER_WALLET).tab as never, policy.tab)).rejects.toMatchObject({ code: 'tab_pending' });
    await expect(payments.settle(meter, 'previous')).rejects.toMatchObject({ code: 'tab_pending' });

    await payments.reattach();
    expect(payments.pending()).toEqual([]);
    expect(payments.held(meter)).toMatchObject({ tabId: 33n });
    expect(await payments.settle(meter, 'previous')).toMatchObject({ sellerId: 'meter', tabId: 33n, amount: 2n * CCD });
  });

  it('drops a record only when the chain says the tab is gone: unknown, Closed or on another line', async () => {
    const other: SellerConfig = { ...meter, id: 'old', origin: 'https://old.opentab.example' };
    const closed = new FakeTab(40n, 'Closed');
    const foreign = new FakeTab(41n);
    foreign.view.lineId = 9n;
    const chain = new Map<bigint, FakeTab['view'] | null>([
      [40n, closed.view],
      [41n, foreign.view],
      [33n, new FakeTab(33n).view],
    ]);
    const { state, buyer, payments } = await setup([rec(meter, 39n), rec(notary, 40n), { ...rec(meter, 41n), sellerId: 'third' }, rec(other, 33n), rec(other, 40n)], { chain });
    buyer.byId.set(41n, foreign);
    const third: SellerConfig = { ...meter, id: 'third' };
    expect(await payments.restore([meter, notary, third])).toEqual({ attached: 0, defaulted: 0, pending: 0, dropped: 4, unmatched: 1 });
    // The tab of a seller no longer configured the same way stays saved (it may still owe), and is
    // listed for /healthz; one the chain shows Closed is dropped.
    expect(await state.load()).toEqual([rec(other, 33n)]);
    expect(payments.unmatched()).toEqual([{ sellerId: 'old', tabId: 33n }]);
  });

  it("keeps a tab the chain shows Active when the seller answers 404 unknown_tab: a seller's answer never drops a record", async () => {
    const live = new FakeTab(33n);
    const { state, buyer, payments } = await setup([rec(meter, 33n)], { chain: new Map([[33n, live.view]]) });
    buyer.byId.set(33n, live);
    // The seller refuses the tab (a tab-gate that cannot see it yet, a stale cache, or a hostile seller).
    const refused = () => new ClientError('unknown_tab', 'no such tab', { status: 404 });
    buyer.attachErrors.push(refused(), refused(), refused());
    expect(await payments.restore([meter])).toEqual({ attached: 0, defaulted: 0, pending: 1, dropped: 0, unmatched: 0 });
    expect(await state.load()).toEqual([rec(meter, 33n)]);
    expect(payments.pending()).toEqual([{ sellerId: 'meter', tabId: 33n, failures: 3, error: 'unknown_tab' }]);
    // Once the seller answers again, the tab attaches and settles.
    await payments.reattach();
    expect(payments.held(meter)).toMatchObject({ tabId: 33n });
    expect(await payments.settle(meter, 'previous')).toMatchObject({ sellerId: 'meter', tabId: 33n, amount: 2n * CCD });
  });

  it('attaches a Defaulted tab and settles it through the current cycle, which cures it', async () => {
    const { buyer, payments } = await setup([rec(meter, 48n)]);
    const tab = new FakeTab(48n, 'Defaulted');
    tab.settleImpl = async () => {
      tab.view = { ...tab.view, status: 'Active', settledTotal: tab.outstanding };
      return { cycle: 3, amount: tab.outstanding, acked: false, txHash: 'cd'.repeat(32) };
    };
    buyer.byId.set(48n, tab);
    expect(await payments.restore([meter])).toEqual({ attached: 1, defaulted: 1, pending: 0, dropped: 0, unmatched: 0 });
    expect(payments.held(meter)).toMatchObject({ tabId: 48n, defaulted: true });
    expect(await payments.settle(meter, 'previous')).toMatchObject({ tabId: 48n, cycle: 3 });
    expect(tab.settles).toEqual(['current']);
    expect(payments.held(meter)?.defaulted).toBeUndefined();
  });

  it('answers settle_in_flight while an earlier settlement with the seller still runs', async () => {
    const { buyer, payments } = await setup([rec(meter, 33n)]);
    const tab = new FakeTab(33n);
    let finish!: () => void;
    tab.settleImpl = () =>
      new Promise((resolve) => {
        finish = () => resolve({ cycle: 1, amount: 1n, acked: true, txHash: 'ab'.repeat(32) });
      });
    buyer.byId.set(33n, tab);
    await payments.restore([meter]);
    const first = payments.settle(meter, 'previous');
    await expect(payments.settle(meter, 'previous')).rejects.toMatchObject({ code: 'settle_in_flight' });
    finish();
    expect(await first).toMatchObject({ tabId: 33n });
    tab.settleImpl = null;
    expect(await payments.settle(meter, 'previous')).toMatchObject({ tabId: 33n });
  });

  it('reports each attached tab\'s next settlement deadline, due when a lane holds a receipt of a finished cycle', async () => {
    const { buyer, payments } = await setup([rec(meter, 33n)]);
    const tab = new FakeTab(33n);
    // 2 CCD outstanding on lane 0, its last receipt answering a voucher of cycle 0.
    tab.head = { cumulative: 2n * CCD, voucherIssuedAt: BigInt(T0 + 60_000) };
    buyer.byId.set(33n, tab);
    await payments.restore([meter]);
    const cycle = 1_800_000;
    // 31 minutes in: cycle 0 finished with its receipt unsettled.
    expect(payments.deadlines(T0 + cycle + 60_000)).toEqual([
      { sellerId: 'meter', tabId: 33n, status: 'Active', cycle: 1, settledThrough: null, due: true, dueCycle: 0, onTimeUntil: T0 + cycle + 180_000, reportableFrom: T0 + cycle + 180_000 + 600_000 },
    ]);
    // Inside cycle 0 nothing is due yet; the next deadline is cycle 0's end plus grace.
    expect(payments.deadlines(T0 + 60_000)[0]).toMatchObject({ cycle: 0, due: false, dueCycle: null, onTimeUntil: T0 + cycle + 180_000 });
  });

  it('does not call receipts of the current cycle due, however old the last settlement, and raises no alarm for them', async () => {
    const cycleMs = 1_800_000;
    const cycleStart = (c: number): number => T0 + c * cycleMs;
    let now = cycleStart(200) + 5 * 60_000;
    const { buyer, payments } = await setup([rec(meter, 33n)], { now: () => now });
    const tab = new FakeTab(33n);
    // Settled a week ago (cycle 155), nothing outstanding at restore; the run calls at minute 5 of cycle 200.
    tab.outstanding = 0n;
    tab.view.lastSettledCycle = 155;
    tab.clock = () => now;
    tab.settleImpl = async () => tab.settleAll(200);
    buyer.byId.set(33n, tab);
    await payments.restore([meter]);
    expect((await payments.pay(meter, 'tab', '/v1/agents/1')).status).toBe(200);
    const health = (at: number) => {
      const gate = new SettlementGate();
      gate.record({ at: new Date(at - 1_000).toISOString(), settled: 0, failed: 0, timedOut: 0 });
      return scoutHealth({ runner: { state: 'ready', error: null, since: at - 60_000 }, settleEveryMs: 15_000, gate, tabs: { deadlines: (n) => payments.deadlines(n), pending: () => payments.pending(), unmatched: () => payments.unmatched() } }, at);
    };
    // Minute 13 of cycle 200: before the fix this was settlement_overdue (and the uptime check failed).
    now = cycleStart(200) + 13 * 60_000;
    expect(payments.deadlines(now)).toEqual([
      { sellerId: 'meter', tabId: 33n, status: 'Active', cycle: 200, settledThrough: 155, due: false, dueCycle: null, onTimeUntil: cycleStart(201) + 180_000, reportableFrom: cycleStart(201) + 780_000 },
    ]);
    expect(health(now)).toMatchObject({ status: 'ok', alarms: [] });
    // Once cycle 200 ends its receipt is due, on time until the grace period ends.
    now = cycleStart(201) + 60_000;
    expect(payments.deadlines(now)[0]).toMatchObject({ cycle: 201, due: true, dueCycle: 200, onTimeUntil: cycleStart(201) + 180_000 });
    expect(health(now)).toMatchObject({ status: 'ok' });
    expect(health(cycleStart(201) + 200_000).alarms).toEqual(['settlement_late']);
    // The check settles it: nothing is due any more.
    expect(await payments.settle(meter, 'previous')).toMatchObject({ cycle: 200, amount: CCD });
    expect(payments.deadlines(now)[0]).toMatchObject({ due: false, dueCycle: null });
  });

  it('marks receipts it cannot date after a restart as unknown, raising no alarm, until a lane shows a finished cycle', async () => {
    const cycleMs = 1_800_000;
    const now = T0 + 200 * cycleMs + 13 * 60_000;
    const { buyer, payments } = await setup([rec(meter, 33n)], { now: () => now });
    const tab = new FakeTab(33n);
    tab.view.lastSettledCycle = 155;
    tab.head = { cumulative: 2n * CCD, voucherIssuedAt: null };
    buyer.byId.set(33n, tab);
    await payments.restore([meter]);
    expect(payments.deadlines(now)[0]).toMatchObject({ cycle: 200, due: null, dueCycle: null, onTimeUntil: T0 + 200 * cycleMs + 180_000 });
    const gate = new SettlementGate();
    gate.record({ at: new Date(now).toISOString(), settled: 0, failed: 0, timedOut: 0 });
    const tabs = { deadlines: (n: number) => payments.deadlines(n), pending: () => payments.pending(), unmatched: () => payments.unmatched() };
    expect(scoutHealth({ runner: { state: 'ready', error: null, since: now }, settleEveryMs: 15_000, gate, tabs }, now).alarms).toEqual([]);
    // The snapshot dates lane 0's last receipt in cycle 190: due, and long past its deadline.
    tab.head = { cumulative: 2n * CCD, voucherIssuedAt: BigInt(T0 + 190 * cycleMs + 1) };
    expect(payments.deadlines(now)[0]).toMatchObject({ due: true, dueCycle: 190 });
    expect(scoutHealth({ runner: { state: 'ready', error: null, since: now }, settleEveryMs: 15_000, gate, tabs }, now).alarms).toEqual(['settlement_overdue']);
  });

  it('settles an attached seller at once while another seller\'s saved tab is still being attached', async () => {
    const { buyer, payments } = await setup([rec(meter, 33n), rec(notary, 48n)]);
    buyer.byId.set(33n, new FakeTab(33n));
    buyer.byId.set(48n, new FakeTab(48n));
    buyer.attachErrorsFor.set(48n, [unavailable(), unavailable(), unavailable()]);
    expect(await payments.restore([meter, notary])).toMatchObject({ attached: 1, pending: 1 });
    let release!: () => void;
    buyer.stall.set(48n, new Promise<void>((r) => (release = r)));
    const reattaching = payments.reattach();
    let notaryDone = false;
    const notarySettled = payments.settle(notary, 'previous').finally(() => (notaryDone = true));
    // Meter does not wait for Notary's attach.
    expect(await payments.settle(meter, 'previous')).toMatchObject({ sellerId: 'meter', tabId: 33n });
    expect(notaryDone).toBe(false);
    // Notary's settlement waits for its own tab's attach, then settles it.
    release();
    expect(await notarySettled).toMatchObject({ sellerId: 'notary', tabId: 48n });
    await reattaching;
    expect(payments.pending()).toEqual([]);
  });

  it('keeps every tabs.json change when a settlement forgets a Closed tab while a run opens another', async () => {
    for (let i = 0; i < 20; i++) {
      const { state, buyer, payments } = await setup([rec(meter, 33n)]);
      const tab = new FakeTab(33n);
      tab.settleImpl = async () => {
        tab.view = { ...tab.view, status: 'Closed' };
        return { cycle: 1, amount: tab.outstanding, acked: true, txHash: 'ab'.repeat(32) };
      };
      buyer.byId.set(33n, tab);
      await payments.restore([meter]);
      const [settled, opened] = await Promise.all([payments.settle(meter, 'previous'), payments.openTab(notary, offerFor('notary', 202n, SELLER_WALLET).tab as never, policy.tab)]);
      expect(settled).toMatchObject({ tabId: 33n });
      expect(await state.load()).toEqual([{ ...rec(notary, opened.tabId), maxPricePerCall: CCD.toString() }]);
    }
  });

  it('retries a saved tab after a referenced wait, so a CLI restore is not cut short by an empty event loop', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scout-pay-'));
    const state = new TabStateFile(dir);
    await state.save([rec(meter, 33n)]);
    const buyer = new FakeBuyer();
    buyer.byId.set(33n, new FakeTab(33n));
    buyer.attachErrors.push(unavailable());
    const timers: NodeJS.Timeout[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      const t = real(fn, ms);
      if (ms === 7) timers.push(t);
      return t;
    }) as typeof setTimeout);
    try {
      const payments = new ClientPayments({ client: buyer as never, guard: new ExactGuard(fetch, NETWORK), fetch, network: NETWORK, state, retry: { attempts: 2, baseDelayMs: 7 } });
      expect(await payments.restore([meter])).toMatchObject({ attached: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(timers).toHaveLength(1);
    expect(timers[0]?.hasRef()).toBe(true);
  });

  it('runs openTab and exact payments through the wallet coordination it is given', async () => {
    const { buyer } = await setup([]);
    const dir = await mkdtemp(path.join(tmpdir(), 'scout-pay-'));
    const tasks: string[] = [];
    const payments = new ClientPayments({
      client: buyer as never,
      guard: new ExactGuard(fetch, NETWORK),
      fetch,
      network: NETWORK,
      state: new TabStateFile(dir),
      walletTask: async (task) => {
        tasks.push('wallet');
        return task();
      },
    });
    await payments.openTab(notary, offerFor('notary', 202n, SELLER_WALLET).tab as never, policy.tab);
    expect(tasks).toEqual(['wallet']);
    await expect(payments.pay(meter, 'exact', '/v1/agents/1')).rejects.toThrow('unused');
    expect(tasks).toEqual(['wallet', 'wallet']);
  });

  it('returns a settlement that went through even when tabs.json cannot be updated after it, and logs it', async () => {
    const { state, buyer, payments, log } = await setup([rec(meter, 33n)]);
    const tab = new FakeTab(33n);
    tab.settleImpl = async () => {
      tab.view = { ...tab.view, status: 'Closed' };
      return { cycle: 1, amount: tab.outstanding, acked: true, txHash: 'ab'.repeat(32) };
    };
    buyer.byId.set(33n, tab);
    await payments.restore([meter]);
    state.update = () => Promise.reject(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
    expect(await payments.settle(meter, 'previous')).toMatchObject({ tabId: 33n, amount: 2n * CCD });
    expect(log.lines.find((l) => l.msg === 'closed tab not removed from tabs.json')?.fields).toMatchObject({ seller: 'meter', error: 'ENOSPC' });
    expect(payments.held(meter)).toBeNull();
  });
});

describe('decidePayment with a Defaulted tab', () => {
  it('refuses new calls, on the tab and exact, until a settlement cures it', () => {
    const held: HeldTab = { tabId: 48n, maxPricePerCall: CCD, limit: 5n * CCD, outstanding: 0n, defaulted: true };
    const base = { seller: meter, offer: offerFor('meter', 201n, SELLER_WALLET), vet: okVet, held, policy, ledger: new SpendLedger(policy) } as const;
    expect(decidePayment({ ...base, requested: 'tab' }).policy).toMatch(/^tab_defaulted: tab 48 is Defaulted/);
    expect(decidePayment({ ...base, requested: 'exact' }).policy).toMatch(/^tab_defaulted/);
    expect(decidePayment({ ...base, held: { ...held, defaulted: undefined } as never, requested: 'tab' })).toMatchObject({ outcome: 'accepted', action: 'use_tab' });
  });
});
