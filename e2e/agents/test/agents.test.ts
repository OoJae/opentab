/**
 * The agents, end to end on the local world:
 *
 * 1. Scout runs a Counterparty Readiness Report. Its planner (the real SDK tool runner on scripted
 *    turns) reads Meter's 402 offer, opens one tab with one agent-sent openTab, buys every agent's
 *    registry history from Meter behind tab-gate with vouchers (zero chain transactions), and asks
 *    Notary's free lint about one agent. Then it settles with exactly one settleTab that forwards
 *    the charged CCD to Meter's wallet.
 * 2. Lapse-1 (STAGED) opens a tab with Meter, makes its calls and stops paying. After the grace
 *    period Meter's tab-gate answers 403 past_due; once the report window opens it relays
 *    reportDefault from Lapse's own vouchers, and Lapse is refused at Notary's gate (403
 *    owner_defaulted), a seller it never dealt with.
 * 3. The run's evidence bundle (opentab-evidence/v1) parses, and every receipt log in it passes the
 *    CLI's `verify receipts` checks.
 */
import { fakeMessage, type FakeRequest, toolTurn } from '@opentab/agent-kit/testing';
import { clientTabs, COMPRESSED_DRILL, DEFAULT_METER_QUERIES, MemoryStateStore, probeLapse, runLapse } from '@opentab/agent-lapse';
import { runReport, settleTabs } from '@opentab/agent-scout';
import { decodeReportDefaultParams, ed25519Verify, encodeVoucherV1, sha256, toHex, utf8 } from '@opentab/codec';
import { CCD, GENESIS, SETTLE_WINDOW_MS } from '@opentab/e2e-local';
import { parseEvidenceBundle, verifyReceipts } from '@useopentab/cli';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evidenceBundle, receiptLog } from '../src/evidence.js';
import { PROSE, riskRecordFor } from '../src/population.js';
import { METER_PRICES } from '@opentab/agent-meter';
import { type AgentsWorld, startAgentsWorld } from '../src/world.js';

const KINDS = ['agent_detail', 'wallet_history', 'owner_keys'] as const;
/** Kinds Scout buys for each agent; `owner_keys` it buys once per owner (a second agent of the owner answers already_bought). */
const PER_AGENT = KINDS.filter((k) => k !== 'owner_keys');
// Meter's exported price for a data call (GET under /v1).
const METER_PRICE = BigInt(METER_PRICES['GET /v1/*'] ?? '0');
const LAPSE_CALLS = 12;

let w: AgentsWorld;
let scoutTab: { tabId: bigint; openTx: string; settleTx: string };
let lapseTab: { tabId: bigint; openTx: string; provable: bigint };

beforeAll(async () => {
  w = await startAgentsWorld();
});

afterAll(async () => {
  await w.close();
});

async function until(what: string, ok: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Scout's paid calls to Meter: each agent's detail and wallet history, and each owner's keys once. */
function scoutCalls(): number {
  return w.subjects.length * PER_AGENT.length + new Set(w.subjects.map((s) => s.owner)).size;
}

function scriptScout(): void {
  const tokens = w.subjects.map((s) => s.token.toString());
  w.fake.script(
    'scout.plan',
    toolTurn({ name: 'meter_catalog', input: {} }),
    toolTurn({ name: 'choose_payment', input: { seller: 'meter', method: 'tab', reason: 'Meter offers a tab; vouchers cost less than exact payments.' } }),
    ...KINDS.map((kind) => toolTurn({ name: 'meter_query', input: { seller: 'meter', queries: tokens.map((token) => ({ kind, token })) } })),
    toolTurn({ name: 'notary_lint', input: { token: tokens[0] } }),
    toolTurn({ name: 'write_report', input: { highlights: ['Some agents changed wallets recently.'], scopeNote: 'Every Active agent in this local simulation.' } }),
    fakeMessage.text('Research done.'),
  );
  scriptAfterPlanner();
}

/** Extraction answers each subject's own RiskRecord, then the prose. */
function scriptAfterPlanner(): void {
  w.fake.script(
    'scout.extract',
    ...w.subjects.map(() => (req: FakeRequest) => {
      const m = /agent token (\d+)/.exec(JSON.stringify(req.params));
      const s = w.subjects.find((x) => x.token.toString() === m?.[1]);
      return s === undefined ? fakeMessage.refusal() : fakeMessage.json(riskRecordFor(s));
    }),
  );
  w.fake.script('scout.synthesize', fakeMessage.json(PROSE));
}

describe('agents on the local world', () => {
  it('Scout buys from Meter behind tab-gate: one openTab, then every call with vouchers and no chain transaction', async () => {
    const deps = await w.scoutDeps();
    scriptScout();
    const wallet = w.scout.wallet.address;
    const sellerBefore = w.node.balanceOf(w.meter.party.wallet.address);

    const r = await runReport(deps, { dryRun: false });
    const calls = scoutCalls();
    // Nine agents under four owners (population.ts): 9 + 9 + 4.
    expect(calls).toBe(22);
    expect(r.planner.status).toBe('completed');
    expect(r.report.payments.decisions[0]).toMatchObject({ requested: 'tab', outcome: 'accepted', action: 'open_tab' });
    expect(r.report.payments.paidCalls).toBe(calls);
    expect(r.report.payments.sellers[0]).toMatchObject({ seller: 'meter', calls, failedCalls: 0, chargedMicroCcd: String(BigInt(calls) * METER_PRICE), byMethod: { tab: calls, exact: 0 } });
    // Meter's paid API answered every call through tab-gate.
    expect(w.meter.served()).toBe(calls);
    // One chain transaction so far: the agent-sent openTab.
    expect(w.node.sent).toHaveLength(1);
    expect(w.node.sent[0]).toMatchObject({ sender: wallet, receiveName: 'tab_bureau.openTab', ok: true });
    const openTx = w.node.sent[0]?.hash ?? '';
    const nonceAfterOpen = w.node.nonceOf(wallet);
    // The checks used the data bought from Meter and Notary's free lint.
    expect(r.report.checks.recent_changes.warn).toBeGreaterThan(0);
    expect(r.report.checks.badge_valid.pass).toBe(w.subjects.length);
    expect(toHex(w.anchors[0]?.slice(6) ?? new Uint8Array())).toBe(r.hash);

    // Settle: exactly one more transaction, forwarding the charged CCD to Meter's wallet.
    const settled = await settleTabs(deps, 'current');
    expect(settled).toEqual([expect.objectContaining({ sellerId: 'meter', cycle: 0, amount: BigInt(calls) * METER_PRICE, acked: true })]);
    expect(w.node.sent).toHaveLength(2);
    expect(w.node.sent[1]).toMatchObject({ sender: wallet, receiveName: 'tab_bureau.settleTab', amount: BigInt(calls) * METER_PRICE, ok: true });
    expect(w.node.nonceOf(wallet)).toBe(nonceAfterOpen + 1n);
    expect(w.node.balanceOf(w.meter.party.wallet.address) - sellerBefore).toBe(BigInt(calls) * METER_PRICE);
    const tabId = settled[0]?.tabId ?? 0n;
    expect(w.bureau.tabOf(tabId)?.settledTotal).toBe(BigInt(calls) * METER_PRICE);
    scoutTab = { tabId, openTx, settleTx: w.node.sent[1]?.hash ?? '' };
  }, 120_000);

  it('Lapse-1 (STAGED) buys from Meter on its own tab, then stops paying', async () => {
    const client = w.lapseClient();
    const offerUrl = `${w.meter.url}/v1/agents/${w.lapse.token}`;
    const report = await runLapse({
      agent: 'Lapse-1',
      agentToken: w.lapse.token,
      meterOrigin: w.meter.url,
      menu: DEFAULT_METER_QUERIES,
      tabs: clientTabs({ client, offerUrl, sellerToken: w.meter.party.token, limit: 50n * CCD, cycleMs: COMPRESSED_DRILL.cycleMs, maxLanes: 4 }),
      store: new MemoryStateStore(),
      switchAfterCalls: LAPSE_CALLS,
      drill: COMPRESSED_DRILL,
      intervalMs: 0,
      sleep: async () => {},
    });
    expect(report).toMatchObject({ staged: true, settled: false, stoppedBy: 'switch', calls: LAPSE_CALLS, start: 'opened' });
    // The last voucher acknowledges every receipt before it: all calls but the last are provable.
    expect(report.evidence).toEqual({ provableMicroCcd: (BigInt(LAPSE_CALLS - 1) * METER_PRICE).toString(), defaultProvable: true });
    const open = w.node.sent.filter((t) => t.receiveName === 'tab_bureau.openTab' && t.sender === w.lapse.wallet.address);
    expect(open).toHaveLength(1);
    lapseTab = { tabId: BigInt(report.tabId), openTx: open[0]?.hash ?? '', provable: BigInt(report.evidence?.provableMicroCcd ?? '0') };
    expect(w.bureau.tabOf(lapseTab.tabId)).toMatchObject({ status: 'Active', settledTotal: 0n });
  }, 60_000);

  it("Meter's gate refuses Lapse as past due, then reports the default from Lapse's own vouchers", async () => {
    const view = w.bureau.tabOf(lapseTab.tabId);
    if (view === null) throw new Error('no Lapse tab');
    w.clock.ms = Number(view.openedAt + view.cycleMs + view.graceMs + 1_000n);
    const client = w.lapseClient();
    const tab = await client.attach(lapseTab.tabId, { url: `${w.meter.url}/v1/agents/${w.lapse.token}`, maxPricePerCall: METER_PRICE });
    const refused = await tab.fetch(`${w.meter.url}/v1/agents/${w.lapse.token}`);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe('past_due');

    w.meter.gate.start(25);
    w.clock.ms = Number(view.openedAt + view.cycleMs + view.graceMs + SETTLE_WINDOW_MS + 1_000n);
    await until('the relayed reportDefault', () => w.node.sent.some((t) => t.receiveName === 'tab_bureau.reportDefault' && t.ok));
    const tx = w.node.sent.find((t) => t.receiveName === 'tab_bureau.reportDefault' && t.ok);
    expect(tx?.sender).toBe(w.relay.address);
    const params = decodeReportDefaultParams(tx?.parameter ?? new Uint8Array());
    expect(params.tabId).toBe(lapseTab.tabId);
    for (const { voucher, sig } of params.vouchers) expect(ed25519Verify(sig, encodeVoucherV1(voucher), w.lapse.publicKey, { strict: true })).toBe(true);
    // The run's evidence estimate is the debt the seller proved on chain: the proven total, which
    // reported_total records, less what the tab has settled.
    const reported = w.bureau.tabOf(lapseTab.tabId);
    expect(reported).toMatchObject({ status: 'Defaulted', reportedTotal: (reported?.settledTotal ?? 0n) + lapseTab.provable });
    expect(w.bureau.standingOf({ kind: 'account', account: w.lapse.owner.raw }).openDefaults).toBe(1);
  }, 60_000);

  it("Lapse is refused at Notary's gate (403 owner_defaulted), a seller it never dealt with; Scout is not", async () => {
    const client = w.lapseClient();
    const probe = await probeLapse({
      agent: 'Lapse-1',
      // The probe reads the line's standing first and dials only while the owner is flagged.
      chain: { lineStanding: async () => ({ own: w.bureau.standingOf({ kind: 'account', account: w.lapse.owner.raw }), linked: null }) },
      store: new MemoryStateStore(),
      now: () => w.clock.ms,
      tabs: {
        openTab: async () => (await client.openTab({ url: w.notary.url, sellerToken: w.notary.party.token, limit: 10n * CCD, cycleMs: 3_600_000n, maxLanes: 1, maxPricePerCall: 2n * CCD })).tab,
        attach: async () => {
          throw new Error('Lapse holds no tab with Notary');
        },
      },
    });
    expect(probe).toMatchObject({ staged: true, verdict: 'owner_defaulted', refused: true, bySeller: true, code: 'seller_rejected', remoteStatus: 403, remoteCode: 'owner_defaulted' });
    expect(w.notary.served()).toBe(0);
    // The honest buyer's tab is unaffected.
    expect(w.bureau.checkSpend(scoutTab.tabId, 0n, BigInt(w.clock.ms))).toEqual({ go: true });
  });

  it('writes an evidence bundle that parses and whose receipt logs pass `opentab verify receipts`', async () => {
    const scoutLog = receiptLog({ wire: w.wire, genesis: GENESIS, bureau: w.bureau.config.address, tabId: scoutTab.tabId, buyerKey: w.scout.publicKey, sellerKey: w.meter.party.publicKey });
    const lapseLog = receiptLog({ wire: w.wire, genesis: GENESIS, bureau: w.bureau.config.address, tabId: lapseTab.tabId, buyerKey: w.lapse.publicKey, sellerKey: w.meter.party.publicKey });
    expect(scoutLog.calls).toHaveLength(scoutCalls());
    expect(lapseLog.calls).toHaveLength(LAPSE_CALLS);
    const bundle = evidenceBundle({
      runId: `local-${toHex(sha256(utf8(String(w.clock.ms)))).slice(0, 8)}`,
      label: 'LOCAL SIMULATION: fake chain, scripted model; Lapse-1 is STAGED',
      genesis: GENESIS,
      bureau: w.bureau.config.address,
      generatedAt: new Date(w.clock.ms).toISOString(),
      sent: w.node.sent,
      tabs: [
        { tabId: scoutTab.tabId, openTx: scoutTab.openTx, settlements: [scoutTab.settleTx] },
        { tabId: lapseTab.tabId, openTx: lapseTab.openTx, settlements: [] },
      ],
      receipts: [scoutLog, lapseLog],
    });
    const parsed = parseEvidenceBundle(new TextEncoder().encode(JSON.stringify(bundle)));
    expect(parsed.transactions.map((t) => t.kind)).toEqual(['openTab', 'settleTab', 'openTab', 'reportDefault']);
    for (const log of parsed.receipts) {
      const report = await verifyReceipts(log, null, GENESIS);
      expect(report.ok, JSON.stringify(report.checks.filter((c) => !c.ok))).toBe(true);
    }
    // A tampered receipt fails the same checks.
    const call = scoutLog.calls[0];
    if (call === undefined) throw new Error('no calls');
    const tampered = { ...scoutLog, calls: [{ ...call, receiptSig: `${call.receiptSig.slice(0, -2)}${call.receiptSig.endsWith('00') ? '01' : '00'}` }, ...scoutLog.calls.slice(1)] };
    expect((await verifyReceipts(tampered, null, GENESIS)).ok).toBe(false);
  });

  // Last: it adds transactions the evidence bundle above does not list.
  it("Scout buys Notary's detailed lint through Notary's real API on a second tab, and settles that tab on its own", async () => {
    const deps = await w.scoutDeps({ notarySeller: true });
    const tokens = w.subjects.slice(0, 2).map((s) => s.token.toString());
    w.fake.script(
      'scout.plan',
      toolTurn({ name: 'meter_catalog', input: {} }),
      toolTurn({ name: 'choose_payment', input: { seller: 'notary', method: 'tab', reason: 'Notary sells detailed lints on a tab.' } }),
      toolTurn({ name: 'notary_bulk_lint', input: { seller: 'notary', tokens } }),
      toolTurn({ name: 'write_report', input: { highlights: ['Two cards linted in detail.'], scopeNote: 'Two agents in this local simulation.' } }),
      fakeMessage.text('Research done.'),
    );
    scriptAfterPlanner();
    const wallet = w.scout.wallet.address;
    const sentBefore = w.node.sent.length;
    const notaryBefore = w.node.balanceOf(w.notary.party.wallet.address);

    const r = await runReport(deps, { dryRun: false });
    // Notary's real reports pass Scout's checks: about the agent asked for, consistent, token mode.
    expect(r.report.payments.decisions.map((d) => [d.sellerId, d.outcome, d.action])).toEqual([['notary', 'accepted', 'open_tab']]);
    expect(r.report.payments.sellers).toEqual([expect.objectContaining({ seller: 'notary', calls: 2, failedCalls: 0, chargedMicroCcd: String(4n * CCD), byMethod: { tab: 2, exact: 0 } })]);
    expect(w.notary.served()).toBe(2);
    expect(w.node.sent.slice(sentBefore).map((t) => [t.sender, t.receiveName, t.ok])).toEqual([[wallet, 'tab_bureau.openTab', true]]);

    // Meter's tab was settled before; only Notary's is due, and its settleTab pays Notary's wallet.
    const settled = await settleTabs(deps, 'current');
    expect(settled).toEqual([expect.objectContaining({ sellerId: 'notary', cycle: 0, amount: 4n * CCD, acked: true })]);
    expect(w.node.sent.slice(sentBefore + 1).map((t) => [t.sender, t.receiveName, t.amount, t.ok])).toEqual([[wallet, 'tab_bureau.settleTab', 4n * CCD, true]]);
    expect(w.node.balanceOf(w.notary.party.wallet.address) - notaryBefore).toBe(4n * CCD);
  }, 120_000);
});
