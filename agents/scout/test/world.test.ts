/**
 * End to end over the local world: Scout's planner (the real SDK tool runner, scripted turns)
 * reads both accepts of the real tab-gate's 402, opens one tab with one agent-sent openTab, makes
 * every paid call with vouchers (zero chain transactions, the wallet nonce unchanged), and settles
 * the tab with exactly one settleTab that forwards the charged CCD to the seller's wallet. With a
 * Notary seller too, each seller gets its own tab and its own settleTab; a Notary with Meter's owner
 * gets the per-seller room Meter's tab left on the line.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fakeMessage } from '@opentab/agent-kit/testing';
import { silentLogger } from '@opentab/agent-kit';
import { ed25519Verify, fromHex, sha256, toHex } from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { LiveRuns, RunLock } from '../src/liveRun.js';
import { runReport, settleTabs } from '../src/run.js';
import { CCD, PROSE, riskRecordFor, type FixtureAgent } from './support/fixtures.js';
import { toolTurn } from './support/fakes.js';
import { startScoutWorld, type ScoutWorld } from './support/world.js';
import type { FakeRequest } from '@opentab/agent-kit/testing';

const KINDS = ['agent_detail', 'wallet_history', 'owner_keys'] as const;

/** The paid calls of a full run: detail and wallet history per agent, and the keys of each owner once (owner_keys is bought per owner). */
function fullRunCalls(agents: readonly FixtureAgent[]): number {
  return agents.length * 2 + new Set(agents.map((a) => a.owner)).size;
}

function scriptRun(w: ScoutWorld, opts: { readonly expectHeldTab?: boolean } = {}): void {
  const tokens = w.agents.map((a) => a.token.toString());
  w.fake.script(
    'scout.plan',
    toolTurn({ name: 'meter_catalog', input: {} }),
    toolTurn({ name: 'choose_payment', input: { seller: 'meter', method: 'tab', reason: opts.expectHeldTab === true ? 'Keep using the open tab.' : 'Meter offers a tab; vouchers cost less than exact payments.' } }),
    ...KINDS.map((kind) => toolTurn({ name: 'meter_query', input: { seller: 'meter', queries: tokens.map((token) => ({ kind, token })) } })),
    toolTurn({ name: 'write_report', input: { highlights: ['A third of the agents changed wallets recently.'], scopeNote: 'Every Active testnet agent.' } }),
    fakeMessage.text('Research done.'),
  );
  scriptAfterPlanner(w);
}

/** Extraction answers each agent's own RiskRecord (calls run concurrently), then the prose. */
function scriptAfterPlanner(w: ScoutWorld): void {
  const extractor = (agents: readonly FixtureAgent[]) => (req: FakeRequest) => {
    const m = /agent token (\d+)/.exec(JSON.stringify(req.params));
    const a = agents.find((x) => x.token.toString() === m?.[1]);
    return a === undefined ? fakeMessage.refusal() : fakeMessage.json(riskRecordFor(a));
  };
  w.fake.script('scout.extract', ...w.agents.map(() => extractor(w.agents)));
  w.fake.script('scout.synthesize', fakeMessage.json(PROSE));
}

describe('Scout over the local world', () => {
  let w: ScoutWorld | undefined;
  afterEach(async () => {
    await w?.close();
    w = undefined;
  });

  it('runs a full report with many paid calls and zero chain transactions until settle', async () => {
    w = await startScoutWorld();
    const deps = await w.scoutDeps();
    scriptRun(w);
    const wallet = w.scout.wallet.address;
    const sellerBefore = w.node.balanceOf(w.meter.wallet.address);

    const r = await runReport(deps, { dryRun: false });

    // Both accepts were read; the planner's tab choice was accepted and opened one tab.
    const catalog = JSON.stringify(w.fake.requestsFor('scout.plan')[1]?.params);
    expect(catalog).toContain('maxPricePerCallMicroCcd');
    expect(catalog).toContain('amountMicroCcd');
    expect(r.report.payments.decisions).toHaveLength(1);
    expect(r.report.payments.decisions[0]).toMatchObject({ requested: 'tab', outcome: 'accepted', action: 'open_tab', offer: { tabMaxPerCall: '1000000', exactAmount: '19000000' } });

    // One chain transaction (the agent-sent openTab), then 33 paid calls with none (14 agents of 5 owners).
    const calls = fullRunCalls(w.agents);
    expect(calls).toBe(33);
    expect(r.report.payments.paidCalls).toBe(calls);
    expect(r.report.payments.sellers).toEqual([
      { seller: 'meter', calls, failedCalls: 0, failedBy: {}, reservedMicroCcd: String(calls * 1_000_000), chargedMicroCcd: String(calls * 1_000_000), byMethod: { tab: calls, exact: 0 } },
    ]);
    expect(w.upstreamServed()).toBe(calls);
    expect(w.node.sent).toHaveLength(1);
    expect(w.node.sent[0]).toMatchObject({ sender: wallet, receiveName: 'tab_bureau.openTab', ok: true });
    expect(r.report.payments.openTabTxs).toEqual([w.node.sent[0]?.hash]);
    const nonceAfterOpen = w.node.nonceOf(wallet);

    // The checks used the bought data.
    expect(r.report.checks.recent_changes).toMatchObject({ warn: 4, pass: 10, unknown: 0 });
    expect(r.report.checks.badge_valid.pass).toBe(14);

    // Files: the public report hashes to the anchored hash; private files stay owner-only.
    const json = new Uint8Array(await readFile(r.saved.publicJson));
    expect(toHex(sha256(json))).toBe(r.hash);
    expect(toHex(w.anchors[0]?.slice(6) ?? new Uint8Array())).toBe(r.hash);
    for (const f of await readdir(r.saved.privateDir)) expect((await stat(path.join(r.saved.privateDir, f))).mode & 0o777).toBe(0o600);

    // Settle: exactly one more transaction, forwarding the charged CCD to the seller's wallet.
    const settled = await settleTabs(deps, 'current');
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ sellerId: 'meter', cycle: 0, amount: BigInt(calls) * 1_000_000n, acked: true });
    expect(w.node.sent).toHaveLength(2);
    expect(w.node.sent[1]).toMatchObject({ sender: wallet, receiveName: 'tab_bureau.settleTab', amount: BigInt(calls) * 1_000_000n, ok: true });
    expect(w.node.nonceOf(wallet)).toBe(nonceAfterOpen + 1n);
    expect(w.node.balanceOf(w.meter.wallet.address) - sellerBefore).toBe(BigInt(calls) * 1_000_000n);
    expect(w.bureau.tabOf(settled[0]?.tabId ?? 0n)?.settledTotal).toBe(BigInt(calls) * 1_000_000n);
  }, 60_000);

  it('buys from Meter and Notary on a tab each, and settles each with its own settleTab', async () => {
    w = await startScoutWorld({ notary: true });
    const notary = w.notary;
    if (notary === null) throw new Error('the world has no Notary');
    const deps = await w.scoutDeps();
    const tokens = w.agents.map((a) => a.token.toString());
    const linted = tokens.slice(0, 3);
    w.fake.script(
      'scout.plan',
      toolTurn({ name: 'meter_catalog', input: {} }),
      toolTurn({ name: 'choose_payment', input: { seller: 'meter', method: 'tab', reason: 'Meter offers a tab.' } }),
      toolTurn({ name: 'choose_payment', input: { seller: 'notary', method: 'tab', reason: 'Notary sells detailed lints on a tab.' } }),
      toolTurn({ name: 'meter_query', input: { seller: 'meter', queries: tokens.map((token) => ({ kind: 'agent_detail', token })) } }),
      toolTurn({ name: 'notary_bulk_lint', input: { seller: 'notary', tokens: linted } }),
      toolTurn({ name: 'write_report', input: { highlights: ['Half of the cards lack the badge.'], scopeNote: 'Every Active testnet agent.' } }),
      fakeMessage.text('Research done.'),
    );
    scriptAfterPlanner(w);
    const wallet = w.scout.wallet.address;
    const meterBefore = w.node.balanceOf(w.meter.wallet.address);
    const notaryBefore = w.node.balanceOf(notary.party.wallet.address);

    const r = await runReport(deps, { dryRun: false });

    // The planner saw what each seller sells; two agent-sent openTabs, then only vouchers.
    const catalog = JSON.stringify(w.fake.requestsFor('scout.plan')[1]?.params);
    expect(catalog).toContain('detailed card lints (buy with notary_bulk_lint)');
    expect(r.report.payments.decisions.map((d) => [d.sellerId, d.outcome, d.action])).toEqual([
      ['meter', 'accepted', 'open_tab'],
      ['notary', 'accepted', 'open_tab'],
    ]);
    expect(w.node.sent.map((t) => [t.sender, t.receiveName, t.ok])).toEqual([
      [wallet, 'tab_bureau.openTab', true],
      [wallet, 'tab_bureau.openTab', true],
    ]);
    expect(r.report.payments.sellers).toEqual([
      { seller: 'meter', calls: tokens.length, failedCalls: 0, failedBy: {}, reservedMicroCcd: String(tokens.length * 1_000_000), chargedMicroCcd: String(tokens.length * 1_000_000), byMethod: { tab: tokens.length, exact: 0 } },
      { seller: 'notary', calls: 3, failedCalls: 0, failedBy: {}, reservedMicroCcd: '6000000', chargedMicroCcd: '6000000', byMethod: { tab: 3, exact: 0 } },
    ]);
    expect(notary.served()).toBe(3);

    // The bought lints reached the owners' private files.
    const owner = w.agents[1]?.owner ?? '';
    const ownerFile = JSON.parse(await readFile(path.join(r.saved.privateDir, `${owner}.json`), 'utf8')) as { agents: { token: string; notary: { pass: boolean; issues: string[] } | null }[] };
    expect(ownerFile.agents.find((a) => a.token === '1001')?.notary).toEqual({ pass: false, issues: ['failed: badge.present: the card carries no badge'] });

    // One settleTab per seller, each forwarding exactly what that seller charged to its wallet.
    const settled = await settleTabs(deps, 'current');
    expect(settled.map((s) => [s.sellerId, s.amount, s.acked])).toEqual([
      ['meter', BigInt(tokens.length) * 1_000_000n, true],
      ['notary', 6_000_000n, true],
    ]);
    expect(w.node.sent.slice(2).map((t) => [t.receiveName, t.amount, t.ok])).toEqual([
      ['tab_bureau.settleTab', BigInt(tokens.length) * 1_000_000n, true],
      ['tab_bureau.settleTab', 6_000_000n, true],
    ]);
    expect(w.node.balanceOf(w.meter.wallet.address) - meterBefore).toBe(BigInt(tokens.length) * 1_000_000n);
    expect(w.node.balanceOf(notary.party.wallet.address) - notaryBefore).toBe(6_000_000n);
  }, 60_000);

  it('opens the second of two same-owner sellers at the room the first left on the line, and budgets with it', async () => {
    // Testnet line 3 on 26 Nov 2026 (Scout run 20261125T235215Z-e97322): per_seller_max 25 CCD,
    // Meter's tab holds 20 CCD, Notary has Meter's owner. A 20 CCD Notary tab failed the dry run
    // (OverLimit); it now opens at the 5 CCD left.
    w = await startScoutWorld({ notary: true, sameOwner: true, perSellerMax: 25n * CCD, tabLimit: 20n * CCD });
    const notary = w.notary;
    if (notary === null) throw new Error('the world has no Notary');
    const deps = await w.scoutDeps();
    const tokens = w.agents.map((a) => a.token.toString());
    w.fake.script(
      'scout.plan',
      toolTurn({ name: 'meter_catalog', input: {} }),
      toolTurn({ name: 'choose_payment', input: { seller: 'meter', method: 'tab', reason: 'Meter offers a tab.' } }),
      toolTurn({ name: 'choose_payment', input: { seller: 'notary', method: 'tab', reason: 'Notary sells detailed lints on a tab.' } }),
      toolTurn({ name: 'meter_query', input: { seller: 'meter', queries: tokens.map((token) => ({ kind: 'agent_detail', token })) } }),
      toolTurn({ name: 'notary_bulk_lint', input: { seller: 'notary', tokens: tokens.slice(0, 3) } }),
      toolTurn({ name: 'write_report', input: { highlights: ['Half of the cards lack the badge.'], scopeNote: 'Every Active testnet agent.' } }),
      fakeMessage.text('Research done.'),
    );
    scriptAfterPlanner(w);

    const r = await runReport(deps, { dryRun: false });

    // Two openTabs, both accepted: Meter's at the 20 CCD asked, Notary's at the 5 CCD left.
    expect(w.node.sent.map((t) => [t.receiveName, t.ok])).toEqual([
      ['tab_bureau.openTab', true],
      ['tab_bureau.openTab', true],
    ]);
    const line = w.bureau.lineOf(1n);
    expect(line?.openTabs.map((id) => [w?.bureau.tabOf(id)?.sellerToken, w?.bureau.tabOf(id)?.limit])).toEqual([
      [w.meter.token, 20n * CCD],
      [notary.party.token, 5n * CCD],
    ]);
    expect(line?.openTotal).toBe(25n * CCD);
    expect(r.report.payments.decisions.map((d) => [d.sellerId, d.outcome, d.action, d.tabLimit])).toEqual([
      ['meter', 'accepted', 'open_tab', String(20n * CCD)],
      ['notary', 'accepted', 'open_tab', String(5n * CCD)],
    ]);
    expect(r.report.payments.decisions[1]?.policy).toBe(`open a tab: limit ${5n * CCD} of the ${20n * CCD} microCCD asked, the room the line leaves for this seller`);
    // The planner was told the limit the tab got and what is left to spend with Notary.
    const chosen = JSON.stringify(w.fake.requestsFor('scout.plan')[3]?.params);
    expect(chosen).toContain(`\\"tabLimitMicroCcd\\":\\"${5n * CCD}\\"`);

    // Scout budgets with the 5 CCD: two lints at 2 CCD fit, the third is not attempted.
    expect(notary.served()).toBe(2);
    expect(r.report.payments.sellers).toEqual([
      { seller: 'meter', calls: tokens.length, failedCalls: 0, failedBy: {}, reservedMicroCcd: String(BigInt(tokens.length) * CCD), chargedMicroCcd: String(BigInt(tokens.length) * CCD), byMethod: { tab: tokens.length, exact: 0 } },
      { seller: 'notary', calls: 2, failedCalls: 0, failedBy: {}, reservedMicroCcd: String(4n * CCD), chargedMicroCcd: String(4n * CCD), byMethod: { tab: 2, exact: 0 } },
    ]);
    const lintAnswer = JSON.stringify(w.fake.requestsFor('scout.plan')[5]?.params);
    expect(lintAnswer).toContain('tab_limit_reached');
    // The public report shows the limit each tab got.
    expect(await readFile(r.saved.publicMarkdown, 'utf8')).toContain('| open a tab: limit 5000000 of the 20000000 microCCD asked, the room the line leaves for this seller | 5 CCD |');
  }, 60_000);

  it('re-attaches the saved tab after a restart instead of opening another', async () => {
    w = await startScoutWorld();
    scriptRun(w);
    await runReport(await w.scoutDeps(), { dryRun: false });
    expect(w.node.sent).toHaveLength(1);

    const restarted = await w.scoutDeps();
    expect(restarted.payments.held(w.seller)).not.toBeNull();
    scriptRun(w, { expectHeldTab: true });
    const r = await runReport(restarted, { dryRun: false });
    expect(r.report.payments.decisions[0]).toMatchObject({ action: 'use_tab', txHash: null });
    expect(r.report.payments.paidCalls).toBe(fullRunCalls(w.agents));
    expect(w.node.sent).toHaveLength(1);
  }, 60_000);

  it('makes a live run on the held tab: receipts that verify under the tab\'s seller key, no chain transaction', async () => {
    w = await startScoutWorld();
    const deps = await w.scoutDeps();
    scriptRun(w);
    await runReport(deps, { dryRun: false });
    const wallet = w.scout.wallet.address;
    const sent = w.node.sent.length;
    const nonce = w.node.nonceOf(wallet);
    const held = deps.payments.held(w.seller);
    if (held === null) throw new Error('the report opened no tab');
    const subject = w.agents[0]?.token ?? 0n;
    const runs = new LiveRuns({
      config: { calls: 8, minIntervalMs: 10_000, dailyCap: 30, reserve: 0n, sellerId: 'meter', concurrency: 4 },
      lock: new RunLock(),
      paid: () => ({ sellers: deps.config.sellers, payments: deps.payments, reportMaxCalls: 0, subject, walletBusy: () => null }),
      log: silentLogger,
      now: w.clock.now,
    });
    const started = runs.start();
    if (!started.ok) throw new Error(started.refusal.message);
    const run = started.run;
    await new Promise<void>((resolve) => {
      const stop = run.listen(() => {
        if (run.done) {
          stop();
          resolve();
        }
      });
    });

    const sellerKey = w.bureau.tabOf(held.tabId)?.sellerKey;
    if (sellerKey === undefined) throw new Error('no tab on chain');
    const calls = run.events.flatMap((e) => (e.type === 'call' ? [e.data] : []));
    expect(calls).toHaveLength(8);
    for (const c of calls) {
      if (!c.ok) throw new Error(`call ${c.n} failed: ${c.error}`);
      const bytes = fromHex(c.receipt);
      expect(ed25519Verify(fromHex(c.sellerSig, 64), bytes, sellerKey)).toBe(true);
      expect(c.receiptHash).toBe(toHex(sha256(bytes)));
      expect([c.tabId, c.chargedMicroCcd, c.maxPriceMicroCcd]).toEqual([held.tabId.toString(), String(CCD), String(CCD)]);
    }
    expect(new Set(calls.map((c) => (c.ok ? `${c.lane}:${c.seq}` : ''))).size).toBe(8);
    expect(run.events.at(-1)).toMatchObject({ type: 'summary', data: { outcome: 'done', receipted: 8, failed: 0, chargedMicroCcd: String(8n * CCD) } });
    // Eight paid calls, no chain transaction, the wallet's nonce unchanged.
    expect(w.node.sent).toHaveLength(sent);
    expect(w.node.nonceOf(wallet)).toBe(nonce);
    expect(deps.payments.held(w.seller)?.outstanding).toBe(held.outstanding + 8n * CCD);
  }, 60_000);

  it('runs through the CLI and settles the current cycle', async () => {
    w = await startScoutWorld();
    const deps = await w.scoutDeps();
    scriptRun(w);
    const out: string[] = [];
    const world = w;
    const code = await runCli(['--settle', 'current'], {
      env: { INDEXER_URL: 'https://indexer.opentab.example', LOG_LEVEL: 'error' },
      stdout: (l) => void out.push(l),
      stderr: () => {},
      build: async () => ({ deps, close: async () => {} }),
    });
    expect(code).toBe(0);
    const line = JSON.parse(out.join('')) as Record<string, unknown> & { settlements: Record<string, unknown>[] };
    expect(line).toMatchObject({ dryRun: false, paidCalls: fullRunCalls(world.agents), planner: 'completed', anchorTx: 'ee'.repeat(32) });
    expect(line.settlements).toEqual([{ seller: 'meter', tabId: expect.any(String), cycle: 0, amountMicroCcd: String(fullRunCalls(world.agents) * 1_000_000), acked: true, txHash: world.node.sent[1]?.hash }]);
    expect(world.node.sent.map((t) => t.receiveName)).toEqual(['tab_bureau.openTab', 'tab_bureau.settleTab']);
  }, 60_000);
});
