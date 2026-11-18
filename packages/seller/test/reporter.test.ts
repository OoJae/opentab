import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  contractAddress,
  decodeReportDefaultParams,
  decodeVoucherV1,
  fromHex,
  reportFor,
  ReportV1Codec,
  sha256,
  testnetGenesis,
  toHex,
  type VoucherV1,
  VoucherV1Codec,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  buildReportDefault,
  DefaultReporter,
  provenTotal,
  RelayError,
  type RelayEntrypoint,
  type RelayPort,
  sellerConfig,
} from '../src/index.js';
import { BUYER_PUB, CCD, type Fixture, HOUR, makeTab, SeedSellerSigner, SELLER_PUB, serve, setup, T0 } from './helpers.js';

const VECTORS = join(import.meta.dirname, '..', '..', '..', 'spec', 'vectors');

function vectors<T>(file: string): T {
  return JSON.parse(readFileSync(join(VECTORS, file), 'utf8')) as T;
}

interface MessageVector {
  name: string;
  bytes: string;
  hash: string;
  signer_seed: string;
  public_key: string;
  signature: string;
  fields: Record<string, unknown>;
}
interface TypeVector {
  name: string;
  type: string;
  bytes: string;
  vouchers_hash?: string;
}

class FakeRelay implements RelayPort {
  readonly sent: { entrypoint: RelayEntrypoint; parameter: Uint8Array }[] = [];
  fail: Error | null = null;
  async relay(entrypoint: RelayEntrypoint, parameter: Uint8Array) {
    this.sent.push({ entrypoint, parameter });
    if (this.fail) throw this.fail;
    return { txHash: 'aa'.repeat(32), blockHash: 'bb'.repeat(32) };
  }
}

function reporterFor(f: Fixture, relay = new FakeRelay()) {
  const reporter = new DefaultReporter({ config: f.config, bureau: f.bureau, store: f.store, signer: f.signer, relay, clock: f.clock.fn });
  return { reporter, relay };
}

// Tab: opened T0, 1 h cycles, 10 min grace, 10 min settle window. Cycle 0's report opens at T0 + 1h20m.
const OPENS_0 = T0 + HOUR + 20n * 60_000n;

/** Three calls on lane 0 (1 CCD each) and two on lane 1 (2 CCD each) in cycle 0; the buyer never settles. */
async function unpaidCycle0(): Promise<Fixture> {
  const f = setup({ now: T0 + 60_000n });
  await serve(f, { lane: 0, charge: CCD });
  await serve(f, { lane: 0, charge: CCD });
  await serve(f, { lane: 0, charge: CCD });
  await serve(f, { lane: 1, price: 2n * CCD, maxPrice: 2n * CCD });
  await serve(f, { lane: 1, price: 2n * CCD, maxPrice: 2n * CCD });
  return f;
}

describe('DefaultReporter: timing', () => {
  it('waits until end + grace + settle window: just before, at and after', async () => {
    const f = await unpaidCycle0();
    const { reporter, relay } = reporterFor(f);
    f.clock.now = OPENS_0 - 1n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'skipped', reason: 'not_due' });
    expect(relay.sent).toHaveLength(0);
    f.clock.now = OPENS_0;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', cycle: 0 });
    expect(relay.sent).toHaveLength(1);
    // Right after, the chain records the report: nothing more to prove.
    const proven = decodeReportDefaultParams(relay.sent[0]!.parameter);
    f.bureau.update(f.tabId, { status: 'Defaulted', reportedTotal: provenTotal(makeTab(), proven.vouchers) });
    f.clock.now = OPENS_0 + 1n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'skipped', reason: 'no_debt' });
  });

  it('reports what the vouchers prove: the highest voucher per lane issued by the end of the cycle', async () => {
    const f = await unpaidCycle0();
    const { reporter, relay } = reporterFor(f);
    // A call in cycle 1 must not be part of the cycle-0 evidence.
    f.clock.now = T0 + HOUR + 60_000n;
    await serve(f, { lane: 0, charge: CCD });
    f.clock.now = OPENS_0;
    const outcome = await reporter.reportTab(f.tabId);
    expect(outcome).toMatchObject({ kind: 'submitted', cycle: 0, proven: 4n * CCD });
    const params = decodeReportDefaultParams(relay.sent[0]!.parameter);
    expect(relay.sent[0]!.entrypoint).toBe('reportDefault');
    expect(params.tabId).toBe(f.tabId);
    expect(params.cycle).toBe(0);
    // Lane 0: voucher seq 3 proves 2 CCD (receipts 1-2); lane 1: seq 2 proves 2 CCD.
    expect(params.vouchers.map((v) => [v.voucher.lane, v.voucher.seq, v.voucher.ackedCumulative])).toEqual([
      [0, 3n, 2n * CCD],
      [1, 2n, 2n * CCD],
    ]);
    for (const v of params.vouchers) expect(VoucherV1Codec.verify(v.voucher, v.sig, BUYER_PUB)).toBe(true);
    // The ReportV1 signature is what reportDefault rebuilds and verifies.
    const report = reportFor({ genesis: f.config.genesis, bureau: f.config.bureau, tabId: f.tabId, cycle: 0, vouchers: params.vouchers, openedAt: T0, cycleMs: HOUR });
    expect(report.issuedAt).toBe(T0 + HOUR);
    expect(ReportV1Codec.verify(report, params.reportSig!, SELLER_PUB)).toBe(true);
    const recorded = await f.store.reports(f.tabId);
    expect(recorded).toMatchObject([{ cycle: 0, proven: 4n * CCD, status: 'submitted', txHash: 'aa'.repeat(32) }]);
    expect(toHex(recorded[0]!.vouchersHash)).toBe(toHex(report.vouchersHash));
  });

  it('keeps reporting later cycles while the tab stays Defaulted', async () => {
    const f = await unpaidCycle0();
    const { reporter, relay } = reporterFor(f);
    // Two more calls early in cycle 1, inside cycle 0's grace period.
    f.clock.now = T0 + HOUR + 2n * 60_000n;
    await serve(f, { lane: 0, charge: CCD });
    await serve(f, { lane: 0, charge: CCD });
    f.clock.now = OPENS_0;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', cycle: 0, proven: 4n * CCD });
    f.bureau.update(f.tabId, { status: 'Defaulted', reportedTotal: 4n * CCD });
    f.clock.now = OPENS_0 + HOUR - 1n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'skipped', reason: 'no_debt' });
    f.clock.now = OPENS_0 + HOUR;
    // Lane 0's seq-5 voucher proves 4 CCD, lane 1's seq-2 voucher 2 CCD.
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', cycle: 1, proven: 6n * CCD });
    expect(decodeReportDefaultParams(relay.sent[1]!.parameter).cycle).toBe(1);
  });

  it('skips a tab whose settlements cover what the vouchers prove', async () => {
    const f = await unpaidCycle0();
    const { reporter, relay } = reporterFor(f);
    f.bureau.update(f.tabId, {
      settledTotal: 4n * CCD,
      lanes: [{ seq: 2n, chargedCumulative: 2n * CCD }, { seq: 1n, chargedCumulative: 2n * CCD }, ...makeTab().lanes.slice(2)],
    });
    f.clock.now = OPENS_0 + 5n * HOUR;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'skipped', reason: 'no_debt' });
    expect(relay.sent).toHaveLength(0);
  });

  it('includes only lanes whose voucher proves more than the recorded lane', async () => {
    const f = await unpaidCycle0();
    const { reporter, relay } = reporterFor(f);
    f.bureau.update(f.tabId, {
      settledTotal: 2n * CCD,
      lanes: [{ seq: 1n, chargedCumulative: CCD }, { seq: 1n, chargedCumulative: 2n * CCD }, ...makeTab().lanes.slice(2)],
    });
    f.clock.now = OPENS_0;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', proven: 4n * CCD });
    expect(decodeReportDefaultParams(relay.sent[0]!.parameter).vouchers.map((v) => v.voucher.lane)).toEqual([0]);
  });

  it('caps the proven total at settled_total + limit, as the contract does', () => {
    const tab = makeTab({ limit: 3n * CCD, settledTotal: CCD });
    const v = { voucher: { lane: 0, ackedCumulative: 10n * CCD } as VoucherV1, sig: new Uint8Array(64) };
    expect(provenTotal(tab, [v])).toBe(4n * CCD);
  });

  it('retires Closed tabs and skips tabs of other sellers or unknown tabs', async () => {
    const f = await unpaidCycle0();
    const { reporter } = reporterFor(f);
    f.clock.now = OPENS_0;
    f.bureau.update(f.tabId, { sellerToken: 1n });
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ reason: 'wrong_seller' });
    expect(await reporter.reportTab(99n)).toMatchObject({ reason: 'unknown_tab' });
    f.bureau.update(f.tabId, { sellerToken: f.config.sellerToken, status: 'Closed' });
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ reason: 'closed' });
    expect(await f.store.trackedTabs()).toEqual([]);
    f.bureau.failWith = new Error('down');
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ reason: 'chain_unavailable' });
  });

  it('records a failed relay, backs off, then retries', async () => {
    const f = await unpaidCycle0();
    const relay = new FakeRelay();
    relay.fail = new RelayError(503, 'sponsor_unavailable', 'sponsor dry');
    const { reporter } = reporterFor(f, relay);
    f.clock.now = OPENS_0;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'failed', error: expect.stringContaining('sponsor_unavailable') });
    f.clock.now = OPENS_0 + 59_999n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ reason: 'backoff' });
    relay.fail = null;
    f.clock.now = OPENS_0 + 60_000n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted' });
    expect((await f.store.reports(f.tabId)).map((r) => r.status)).toEqual(['failed', 'submitted']);
    // The same cycle is not sent again while the chain has not caught up.
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ reason: 'already_reported' });
  });

  it('retries a TooEarly refusal shortly after the window opens on chain, not after the generic backoff', async () => {
    const f = await unpaidCycle0();
    const relay = new FakeRelay();
    // The reporter's clock says the window is open; the chain's block time has not got there yet.
    relay.fail = new RelayError(422, 'dry_run_failed', 'dry run rejected: TooEarly', { bureauError: 'TooEarly', rejectCode: -7326 });
    const reporter = new DefaultReporter({ config: f.config, bureau: f.bureau, store: f.store, signer: f.signer, relay, clock: f.clock.fn, tooEarlyRetryMs: 5_000 });
    f.clock.now = OPENS_0;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'failed', cycle: 0, errorCode: 'TooEarly' });
    expect(await f.store.reports(f.tabId)).toMatchObject([{ status: 'failed', errorCode: 'TooEarly' }]);
    f.clock.now = OPENS_0 + 4_999n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'skipped', reason: 'too_early' });
    expect(relay.sent).toHaveLength(1);
    relay.fail = null;
    // Well before the generic 60 s backoff.
    f.clock.now = OPENS_0 + 5_000n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', cycle: 0 });
    expect(relay.sent).toHaveLength(2);
  });

  it('defaults the TooEarly retry to 10 s', async () => {
    const f = await unpaidCycle0();
    const relay = new FakeRelay();
    relay.fail = new RelayError(422, 'dry_run_failed', 'TooEarly', { bureauError: 'TooEarly', rejectCode: -7326 });
    const { reporter } = reporterFor(f, relay);
    f.clock.now = OPENS_0;
    await reporter.reportTab(f.tabId);
    f.clock.now = OPENS_0 + 9_999n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ reason: 'too_early' });
    f.clock.now = OPENS_0 + 10_000n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'failed', errorCode: 'TooEarly' });
    expect(relay.sent).toHaveLength(2);
  });

  it('stops on NoDebt: no resubmission on later ticks, until the evidence proves more', async () => {
    // A small limit caps what cycle 0 can prove at settled_total + limit = 3 CCD.
    const f = await unpaidCycle0();
    f.bureau.update(f.tabId, { limit: 3n * CCD });
    const relay = new FakeRelay();
    relay.fail = new RelayError(422, 'dry_run_failed', 'dry run rejected: NoDebt', { bureauError: 'NoDebt', rejectCode: -7327 });
    const { reporter } = reporterFor(f, relay);
    f.clock.now = OPENS_0;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'failed', proven: 3n * CCD, errorCode: 'NoDebt' });
    for (const later of [1n, 60_000n, 10n * 60_000n, HOUR - 1n]) {
      f.clock.now = OPENS_0 + later;
      expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'skipped', reason: 'no_debt' });
    }
    expect(relay.sent).toHaveLength(1);
    // The limit is raised: the same vouchers now prove 4 CCD, more than the chain refused.
    f.bureau.update(f.tabId, { limit: 100n * CCD });
    relay.fail = null;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', cycle: 0, proven: 4n * CCD });
    expect(relay.sent).toHaveLength(2);
  });

  it('tick goes over every tracked tab and reports each outcome', async () => {
    const f = await unpaidCycle0();
    const outcomes: unknown[] = [];
    const reporter = new DefaultReporter({
      config: f.config,
      bureau: f.bureau,
      store: f.store,
      signer: f.signer,
      relay: new FakeRelay(),
      clock: f.clock.fn,
      onOutcome: (o) => outcomes.push(o),
    });
    f.clock.now = OPENS_0;
    const [a, b] = await Promise.all([reporter.tick(), reporter.tick()]);
    expect(a).toBe(b);
    expect(a).toHaveLength(1);
    expect(outcomes).toHaveLength(1);
  });
});

describe('report bytes match what the contract expects (spec §2.8, golden vectors)', () => {
  const voucherVectors = vectors<MessageVector[]>('VoucherV1.json');
  const reportVectors = vectors<MessageVector[]>('ReportV1.json');
  const typeVectors = vectors<TypeVector[]>('contract-types.json');

  it('rebuilds ReportDefaultParams/1 and the ReportV1/1 signature byte for byte', async () => {
    const v1 = voucherVectors[0]!;
    const voucher = decodeVoucherV1(fromHex(v1.bytes));
    const sig = fromHex(v1.signature);
    const reportVector = reportVectors[0]!;
    const signer = new SeedSellerSigner(fromHex(reportVector.signer_seed));
    // ReportV1/1: tab 0 opened one hour before the end of cycle 0, 1 h cycles.
    const built = await buildReportDefault(
      {
        genesis: testnetGenesis(),
        bureau: contractAddress(13042n, 0n),
        tabId: 0n,
        cycle: 0,
        vouchers: [{ voucher, sig }],
        openedAt: 1_795_525_200_000n - HOUR,
        cycleMs: HOUR,
      },
      signer,
    );
    const expected = typeVectors.find((t) => t.name.startsWith('ReportDefaultParams/1'))!;
    expect(toHex(built.parameter)).toBe(expected.bytes);
    expect(toHex(built.vouchersHash)).toBe(expected.vouchers_hash);
    expect(toHex(built.reportSig)).toBe(reportVector.signature);
    expect(toHex(sha256(ReportV1Codec.encode(reportFor({ genesis: testnetGenesis(), bureau: contractAddress(13042n, 0n), tabId: 0n, cycle: 0, vouchers: [{ voucher, sig }], openedAt: 1_795_525_200_000n - HOUR, cycleMs: HOUR }))))).toBe(reportVector.hash);
  });

  it('agrees with ReportDefaultParams/2 on the voucher list encoding (lanes 0 and 3)', async () => {
    const expected = typeVectors.find((t) => t.name.startsWith('ReportDefaultParams/2'))!;
    const decoded = decodeReportDefaultParams(fromHex(expected.bytes));
    expect(decoded.reportSig).toBeNull();
    const built = await buildReportDefault(
      {
        genesis: testnetGenesis(),
        bureau: contractAddress(13042n, 0n),
        tabId: decoded.tabId,
        cycle: decoded.cycle,
        vouchers: decoded.vouchers,
        openedAt: T0,
        cycleMs: HOUR,
      },
      new SeedSellerSigner(),
    );
    // Same vouchers, same hash; only the report signature differs (this one is signed).
    expect(toHex(built.vouchersHash)).toBe(expected.vouchers_hash);
    expect(toHex(built.parameter).slice(0, expected.bytes.length - 2)).toBe(expected.bytes.slice(0, -2));
  });

  it('refuses more than 16 vouchers', async () => {
    const config = sellerConfig({ genesis: testnetGenesis(), bureau: contractAddress(1n, 0n), sellerToken: 1n });
    const v = decodeVoucherV1(fromHex(voucherVectors[0]!.bytes));
    const many = Array.from({ length: 17 }, (_, lane) => ({ voucher: { ...v, lane }, sig: new Uint8Array(64) }));
    await expect(
      buildReportDefault({ genesis: config.genesis, bureau: config.bureau, tabId: 0n, cycle: 0, vouchers: many, openedAt: 0n, cycleMs: HOUR }, new SeedSellerSigner()),
    ).rejects.toThrow(RangeError);
  });
});
