/**
 * One export run (src/job.ts) against the synthetic world and the fake Base Sepolia RPC: the
 * planned post, every gate, idempotency (state file, pending transaction, on-chain logs, one post
 * per UTC day, growth), and failing closed on a chain, version or read mismatch. No network.
 */
import { toHex } from '@opentab/codec';
import { parseTransaction, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeCall } from '../src/abi.js';
import { REPUTATION_REGISTRY } from '../src/constants.js';
import { type JobConfig, type JobDeps, type JobOutcome, runOnce, utcMidnight } from '../src/job.js';
import { EvmReader } from '../src/rpc.js';
import { emptyState, MemoryStateStore, withPost } from '../src/state.js';
import { AT, consentFor, FakeEvm, METER_KEY, NOTARY_KEY, O1, OTHER, SCOUT_KEY, standardWorld, testSigner, type World } from './world.js';

const CFG: JobConfig = { sellerToken: 1494n, buyerToken: 1492n, agentId: null, minCycles: 3, windowEndMs: AT('2026-12-05T00:00:00Z'), execute: false };

function setup(over: { world?: World; evm?: FakeEvm; state?: MemoryStateStore; poster?: string } = {}) {
  const world = over.world ?? standardWorld();
  const evm = over.evm ?? new FakeEvm();
  evm.owners.set(7n, SCOUT_KEY.address);
  const state = over.state ?? new MemoryStateStore();
  const deps: JobDeps = {
    evm: new EvmReader(evm),
    ccd: world,
    locator: world.locator(),
    state,
    poster: over.poster ?? METER_KEY.address,
    signer: async () => testSigner(METER_KEY),
    now: () => Number(world.nowMs),
    sleep: async () => undefined,
  };
  return { world, evm, state, deps };
}

const reasons = (o: JobOutcome): readonly string[] => (o.kind === 'refused' || o.kind === 'no-post' ? o.reasons : []);

describe('runOnce: the planned post', () => {
  it('plans giveFeedback(7, 10000, 2, …) from Meter’s key to the Reputation Registry, and sends nothing', async () => {
    const { evm, deps } = setup();
    const o = await runOnce(CFG, deps);
    expect(reasons(o)).toEqual([]);
    expect(o.kind).toBe('planned');
    if (o.kind !== 'planned') return;
    expect(o.feedback.value).toBe(10000);
    expect(o.feedback.file.ccdTab.settledCycles).toBe(20);
    expect(o.feedback.file.ccdTab.seller.tokenId).toBe('1494');
    expect(o.tx).toMatchObject({ chainId: 84532, from: METER_KEY.address, to: REPUTATION_REGISTRY, value: 0n, function: 'giveFeedback', gasEstimate: 380_000n, gas: 456_000n });
    expect(o.tx.maxFeePerGas).toBe(2_001_000n);
    expect(decodeCall(o.tx.data)?.args.slice(0, 5)).toEqual([7n, 10000n, 2n, 'paymentReliability', 'month']);
    expect(evm.sent).toEqual([]);
    expect(evm.calls).not.toContain('eth_sendRawTransaction');
  });

  it('gives the same feedback bytes on every run for the same window', async () => {
    const a = await runOnce(CFG, setup().deps);
    const b = await runOnce(CFG, setup().deps);
    expect(a.kind === 'planned' && b.kind === 'planned' && toHex(a.feedback.bytes) === toHex(b.feedback.bytes)).toBe(true);
  });

  it('takes --agent-id when it equals the consent, and refuses one that differs', async () => {
    expect((await runOnce({ ...CFG, agentId: 7n }, setup().deps)).kind).toBe('planned');
    const o = await runOnce({ ...CFG, agentId: 8n }, setup().deps);
    expect(o.kind).toBe('no-post');
    expect(reasons(o)).toContain('--agent-id 8 differs from the consent’s ERC-8004 agent 7'.replace('’', "'"));
  });

  it('defaults the window end to 00:00 UTC of the run day', () => {
    expect(utcMidnight(Date.parse('2026-12-05T10:00:00Z'))).toBe(AT('2026-12-05T00:00:00Z'));
  });
});

describe('runOnce: no post, with every reason', () => {
  it('without consent', async () => {
    const world = standardWorld();
    world.metadata.clear();
    const o = await runOnce(CFG, setup({ world }).deps);
    expect(o.kind).toBe('no-post');
    expect(reasons(o)).toContain('no ERC-8004 agent id: no consent names one, and --agent-id was not given');
    expect(reasons(o)).toContain("consent at the window's end: no opentab.erc8004/v1 metadata on the buyer agent");
  });

  it('when the consent came after the window’s end (it must hold at the recorded block)', async () => {
    const world = standardWorld();
    world.metadata.clear();
    world.setMetadata(1492n, '2026-12-05T08:00:00Z', consentFor('7'));
    const o = await runOnce(CFG, setup({ world }).deps);
    expect(reasons(o)).toEqual(["consent at the window's end: no opentab.erc8004/v1 metadata on the buyer agent"]);
  });

  it('when the consent was withdrawn since the window’s end', async () => {
    const world = standardWorld();
    world.setMetadata(1492n, '2026-12-05T08:00:00Z', new Uint8Array());
    const o = await runOnce({ ...CFG, agentId: 7n }, setup({ world }).deps);
    expect(reasons(o)).toEqual(['consent now: the consent was withdrawn']);
  });

  it('when the seller is not listed in the consent', async () => {
    const world = standardWorld();
    world.metadata.clear();
    world.setMetadata(1492n, '2026-11-01T00:00:00Z', consentFor('7', { sellers: ['1495'] }));
    const o = await runOnce(CFG, setup({ world }).deps);
    expect(reasons(o)).toContain("consent at the window's end: seller 1494 is not listed in the consent (1495)");
  });

  it('when the buyer agent changed hands (the old owner’s consent dies)', async () => {
    const world = standardWorld();
    world.agent(1492n, OTHER, SCOUT_KEY.keyId);
    const o = await runOnce(CFG, setup({ world }).deps);
    expect(reasons(o).some((r) => r.includes("the agent's owner is"))).toBe(true);
  });

  it('when the poster is not the seller’s bound key, or the key is revoked or displaced', async () => {
    expect(reasons(await runOnce(CFG, setup({ poster: NOTARY_KEY.address }).deps))).toContain(`seller link now: the seller's external_reference is ${METER_KEY.address}, not the poster ${NOTARY_KEY.address}`);
    const revoked = standardWorld();
    revoked.bind(METER_KEY.keyId, O1, 'Revoked');
    expect(reasons(await runOnce(CFG, setup({ world: revoked }).deps))).toContain("seller link now: the seller's EVM key is Revoked in CIS-8");
    const displaced = standardWorld();
    displaced.bind(METER_KEY.keyId, OTHER);
    expect(reasons(await runOnce(CFG, setup({ world: displaced }).deps)).some((r) => r.includes('is bound to') && r.includes(OTHER))).toBe(true);
  });

  it('when Scout’s ERC-8004 identity is not owned by its bound key', async () => {
    const { evm, deps } = setup();
    evm.owners.set(7n, NOTARY_KEY.address);
    expect(reasons(await runOnce(CFG, deps))).toEqual([`buyer link: ERC-8004 agent 7 is owned by ${NOTARY_KEY.address}, not the buyer's bound key ${SCOUT_KEY.address}`]);
  });

  it('below the threshold, below the minimum cycles, or with a default', async () => {
    const late = standardWorld();
    late.settle('2026-11-28T00:00:00Z', 0n, 20, false);
    late.settle('2026-11-28T01:00:00Z', 0n, 21, false);
    late.settle('2026-11-28T02:00:00Z', 0n, 22, false);
    expect(reasons(await runOnce(CFG, setup({ world: late }).deps))).toEqual(['standing: 20 of 23 cycles on time and acknowledged (86.95%), below 90.00%']);
    expect(reasons(await runOnce({ ...CFG, sellerToken: 1495n }, setup({ world: standardWorld(), poster: NOTARY_KEY.address }).deps))).toEqual([
      'standing: 2 settled cycles in the window, fewer than 3',
    ]);
    const def = standardWorld();
    def.tx('2026-11-29T00:00:00Z', [{ type: 'DefaultReported', tabId: 1n, evidenceHash: new Uint8Array(32) }]);
    expect(reasons(await runOnce(CFG, setup({ world: def }).deps))).toEqual(['standing: 1 open default', 'standing: 1 default reported in the window']);
  });
});

describe('runOnce: idempotency', () => {
  it('skips a window the state file records as posted', async () => {
    const first = await runOnce(CFG, setup().deps);
    if (first.kind !== 'planned') throw new Error('expected a plan');
    const state = new MemoryStateStore(
      withPost(emptyState(1494n, METER_KEY.address), {
        buyerToken: '1492',
        agentId: '7',
        windowTo: '2026-12-05T00:00:00Z',
        feedbackHash: `0x${toHex(first.feedback.hash)}`,
        settledCycles: 20,
        txHash: `0x${'12'.repeat(32)}`,
        status: 'confirmed',
        feedbackIndex: '1',
        updatedAt: '',
      }),
    );
    const o = await runOnce(CFG, setup({ state }).deps);
    expect(o).toMatchObject({ kind: 'skip', reason: `already posted in 0x${'12'.repeat(32)}` });
  });

  it('never sends again while a recorded transaction is pending', async () => {
    const state = new MemoryStateStore(
      withPost(emptyState(1494n, METER_KEY.address), {
        buyerToken: '1492',
        agentId: '7',
        windowTo: '2026-12-05T00:00:00Z',
        feedbackHash: '0x',
        settledCycles: 20,
        txHash: `0x${'34'.repeat(32)}`,
        status: 'pending',
        feedbackIndex: null,
        updatedAt: '',
      }),
    );
    const { evm, deps } = setup({ state });
    const o = await runOnce({ ...CFG, execute: true }, deps);
    expect(o).toMatchObject({ kind: 'skip', reason: `transaction 0x${'34'.repeat(32)} for this window is still pending; not sending again` });
    expect(evm.sent).toEqual([]);
  });

  it('skips when the same feedback is already on chain (state file lost)', async () => {
    const first = await runOnce(CFG, setup().deps);
    if (first.kind !== 'planned') throw new Error('expected a plan');
    const evm = new FakeEvm();
    evm.addFeedback(METER_KEY.address, first.feedback.calldata, `0x${'56'.repeat(32)}`);
    const o = await runOnce(CFG, setup({ evm }).deps);
    expect(o).toMatchObject({ kind: 'skip', reason: `already posted (feedback index 1, 0x${'56'.repeat(32)})` });
  });

  it('posts at most once per UTC day, and only when the settled cycles grew', async () => {
    const earlier = await runOnce({ ...CFG, windowEndMs: AT('2026-12-04T00:00:00Z') }, setup().deps);
    if (earlier.kind !== 'planned') throw new Error('expected a plan');
    const evm = new FakeEvm();
    evm.addFeedback(METER_KEY.address, earlier.feedback.calldata, `0x${'78'.repeat(32)}`);
    // The same 20 cycles a day later: no growth.
    expect(await runOnce(CFG, setup({ evm }).deps)).toMatchObject({ kind: 'skip', reason: 'settled cycles did not grow since the last post (20 ≤ 20)' });
    // One more cycle: a post.
    const world = standardWorld();
    world.settle('2026-12-04T12:00:00Z', 0n, 20);
    expect((await runOnce(CFG, setup({ world, evm }).deps)).kind).toBe('planned');
    // A second window end on the same UTC day as an earlier post: skipped.
    const sameDay = await runOnce({ ...CFG, windowEndMs: AT('2026-12-04T06:00:00Z') }, setup({ world, evm }).deps);
    expect(sameDay).toMatchObject({ kind: 'skip', reason: 'a post for the UTC day of 2026-12-04T06:00:00Z exists (feedback index 1)' });
  });

  it('refuses when getLastIndex counts a post that cannot be found on chain', async () => {
    const first = await runOnce(CFG, setup().deps);
    if (first.kind !== 'planned') throw new Error('expected a plan');
    const evm = new FakeEvm();
    const log = evm.addFeedback(METER_KEY.address, first.feedback.calldata, `0x${'9a'.repeat(32)}`);
    Object.assign(log, { blockNumber: 1n });
    const o = await runOnce(CFG, setup({ evm }).deps);
    expect(o.kind).toBe('refused');
    expect(reasons(o)[0]).toMatch(/getLastIndex says 1 posts by .*, but they could not all be read: feedback 1 by .* was not found at block 67870000/);
  });

  it('with --execute, records the transaction hash before sending, then the confirmation', async () => {
    const { evm, state, deps } = setup();
    const saved: string[] = [];
    const save = state.save.bind(state);
    state.save = async (s) => {
      saved.push(`${s.posts[0]?.status}:${evm.sent.length}`);
      return save(s);
    };
    const realRequest = evm.request.bind(evm);
    evm.request = async (method, params) => {
      const out = await realRequest(method, params);
      if (method === 'eth_sendRawTransaction') evm.confirm(String(params[0]), METER_KEY.address);
      return out;
    };
    const o = await runOnce({ ...CFG, execute: true }, deps);
    expect(o).toMatchObject({ kind: 'sent', status: 'confirmed' });
    expect(saved).toEqual(['pending:0', 'confirmed:1']);
    const tx = parseTransaction(evm.sent[0] as Hex);
    expect(tx).toMatchObject({ chainId: 84532, to: REPUTATION_REGISTRY.toLowerCase(), gas: 456_000n, type: 'eip1559' });
    expect(tx.value ?? 0n).toBe(0n);
    // A second run finds the post and sends nothing.
    expect(await runOnce({ ...CFG, execute: true }, deps)).toMatchObject({ kind: 'skip' });
    expect(evm.sent).toHaveLength(1);
  });
});

describe('runOnce: fails closed', () => {
  it('on another chain id', async () => {
    const evm = new FakeEvm();
    evm.chainId = 8453;
    expect(await runOnce(CFG, setup({ evm }).deps)).toMatchObject({ kind: 'refused', reasons: ['the RPC is chain 8453, not Base Sepolia (84532)'] });
  });

  it('on another registry version', async () => {
    const evm = new FakeEvm();
    evm.versions[REPUTATION_REGISTRY.toLowerCase()] = '2.1.0';
    expect(await runOnce(CFG, setup({ evm }).deps)).toMatchObject({ kind: 'refused', reasons: ['ReputationRegistry getVersion() is "2.1.0", not "2.0.0"'] });
  });

  it('on a Concordium node that is not testnet, or a window that has not closed', async () => {
    const world = standardWorld();
    world.genesisHex = '00'.repeat(32);
    expect(await runOnce(CFG, setup({ world }).deps)).toMatchObject({ kind: 'refused', reasons: [`the Concordium node is not testnet (genesis ${'00'.repeat(32)})`] });
    const o = await runOnce({ ...CFG, windowEndMs: AT('2026-12-06T00:00:00Z') }, setup().deps);
    expect(o.kind).toBe('refused');
    expect(reasons(o)[0]).toMatch(/the window has not closed/);
  });

  it('when the indexer missed events the node’s views show', async () => {
    const world = standardWorld();
    world.tx('2026-11-29T00:00:00Z', [{ type: 'TabSettled', tabId: 0n, cycle: 30, onTime: false, acked: true }], { hidden: true });
    const o = await runOnce(CFG, setup({ world }).deps);
    expect(o).toMatchObject({ kind: 'refused', reasons: ["events: tab 0's last settlement (cycle 30) was not located"] });
  });

  it('when the gas or the fee is above the allow-list ceiling', async () => {
    const evm = new FakeEvm();
    evm.gasEstimate = 700_000n;
    expect(reasons(await runOnce(CFG, setup({ evm }).deps))).toEqual(['gas 840000 is above 800000']);
    const fee = new FakeEvm();
    fee.baseFee = 600_000_000n;
    expect(reasons(await runOnce(CFG, setup({ evm: fee }).deps))).toEqual(['maxFeePerGas 1200001000 is above 1000000000']);
  });

  it('when the state file belongs to another seller', async () => {
    const state = new MemoryStateStore(emptyState(1495n, NOTARY_KEY.address));
    expect(reasons(await runOnce(CFG, setup({ state }).deps))[0]).toMatch(/the state file belongs to seller 1495/);
  });
});
