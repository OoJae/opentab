/**
 * LOCAL SIMULATION, the handshake with every check on: the loop as the hosted services run it (the
 * P1 checks at both tab-gates and in both buyer clients, tab-gate's default rate limits), over real
 * HTTP and keyd's sockets, with every party's card served over HTTP and pinned in the bureau.
 *
 * - Buyer A opens a tab with seller 1 and pays: badge, card and credential checks pass on both
 *   sides, and the gate's /metrics carries the handshake's latency and its checks.
 * - Latency: cold handshakes (gate 1 restarted, so its caches are empty, and fresh buyer adapters)
 *   and warm ones, p50 and p95, printed as one `[handshake]` line (and written to the file named by
 *   HANDSHAKE_REPORT when set), with the same series on a loop without P1 checks. Reads and cards
 *   answer at once here, so the figures are the stack's own cost: HTTP, keyd's socket, the card
 *   fetches and hashing, signatures. Network delays are the bench's job
 *   (services/tab-gate/scripts/bench-handshake.ts).
 * - Refusals through the stack: an owner credential that ends before the line, a buyer card that no
 *   longer hashes to its pin, and a seller card that declares another origin.
 */
import { writeFile } from 'node:fs/promises';
import { accountAddressToBase58, agentTokenAddress, TESTNET_CIS8004 } from '@opentab/codec';
import { fetchTransport, HANDSHAKE_PATH, HandshakeInitiator } from '@opentab/handshake';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CCD, type Loop, PRICE, startLoop } from '../src/loop.js';

const SAMPLES = 15;

function percentile(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function stats(samples: number[]): { readonly p50: number; readonly p95: number; readonly n: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 10) / 10;
  return { p50: round(percentile(sorted, 0.5)), p95: round(percentile(sorted, 0.95)), n: samples.length };
}

/** One handshake of buyer A with seller 1 (no openTab), with the buyer's checks from `loop.cards` when `checks`. */
async function handshakeA(loop: Loop, checks: ReturnType<NonNullable<Loop['cards']>['adapters']> | null): Promise<number> {
  const initiator = new HandshakeInitiator({
    chain: loop.node.handshakeChain(),
    signer: loop.buyerSigners.a,
    genesis: loop.bureau.config.genesis,
    bureau: loop.bureau.config.address,
    buyerToken: loop.buyerA.token,
    lineId: loop.lineA,
    transport: fetchTransport({ allowPrivateHosts: true }),
    now: loop.clock.now,
    ...(checks === null ? {} : { cards: checks.cards, badges: checks.badges }),
  });
  const started = performance.now();
  await initiator.open({
    url: `${loop.gate1Url}${HANDSHAKE_PATH}`,
    sellerBadge: agentTokenAddress(TESTNET_CIS8004, loop.seller1.token),
    limit: 10n * CCD,
    cycleMs: 600_000n,
    maxLanes: 4,
    maxPricePerCall: PRICE,
    cycleBudget: 10n * CCD,
  });
  return performance.now() - started;
}

/** Cold and warm series. Protocol time moves 10 s per handshake: the per-badge bucket refills one a 10 s. */
async function series(loop: Loop, p1: boolean): Promise<{ cold: number[]; warm: number[] }> {
  const cold: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    await loop.restartGate1();
    loop.clock.advance(10_000);
    cold.push(await handshakeA(loop, p1 ? loop.cards!.adapters() : null));
  }
  await loop.restartGate1();
  const warmChecks = p1 ? loop.cards!.adapters() : null;
  loop.clock.advance(10_000);
  await handshakeA(loop, warmChecks);
  const warm: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    loop.clock.advance(10_000);
    warm.push(await handshakeA(loop, warmChecks));
  }
  return { cold, warm };
}

const measured: Record<string, unknown> = {};

describe('the handshake with every check on', () => {
  let loop: Loop;

  beforeAll(async () => {
    loop = await startLoop({ handshakeChecks: true });
  });

  afterAll(async () => {
    await loop.close();
  });

  it('opens a tab and pays, every check passing on both sides', async () => {
    const { clientA, gate1Url, seller1 } = loop;
    const { tab, handshake } = await clientA.openTab({ url: gate1Url, sellerToken: seller1.token, limit: 10n * CCD, cycleMs: 600_000n, maxLanes: 4, maxPricePerCall: PRICE });
    expect(handshake.agreement.sellerToken).toBe(seller1.token);
    loop.clock.advance(1_000);
    for (let i = 0; i < 3; i++) expect((await tab.fetch(`${gate1Url}/v1/quote?i=${i}`)).status).toBe(200);
    const metrics = loop.gate1.metrics;
    expect(metrics.observations('tabgate_handshake_duration_seconds', { outcome: 'accepted' })).toBe(1);
    for (const check of ['badge', 'credentials', 'card']) {
      expect(metrics.observations('tabgate_handshake_check_duration_seconds', { check, result: 'ok' }), check).toBe(1);
    }
  });

  it(`measures ${SAMPLES} cold and ${SAMPLES} warm handshakes`, async () => {
    const { cold, warm } = await series(loop, true);
    measured['p1'] = { cold: stats(cold), warm: stats(warm) };
  }, 180_000);

  it('refuses an expiring owner credential, a buyer card off its pin and a seller card for another origin', async () => {
    const { clientB, gate1Url, gate2Url, seller1, seller2, buyerB } = loop;
    const cards = loop.cards!;
    const open = (url: string, sellerToken: bigint) => clientB.openTab({ url, sellerToken, limit: 10n * CCD, cycleMs: 600_000n, maxLanes: 4, maxPricePerCall: PRICE });
    const remote = (code: string) => expect.objectContaining({ code: 'seller_rejected', remote: expect.objectContaining({ code }) });

    const owner = accountAddressToBase58(buyerB.owner.raw);
    cards.credentials.set(owner, ['203012', '202611']);
    await loop.restartGate1();
    await expect(open(gate1Url, seller1.token)).rejects.toEqual(remote('owner_credential_expired'));
    cards.credentials.delete(owner);

    // Other bytes at the same agent_uri, not pinned on chain.
    cards.pin(buyerB.token, 'https://buyer-b-moved.example/a2a/v1', { pin: false });
    await loop.restartGate1();
    await expect(open(gate1Url, seller1.token)).rejects.toEqual(remote('badge_invalid'));

    // The buyer refuses before dialling: gate 2 never sees the hello.
    cards.pin(seller2.token, 'https://clone.example/a2a/v1');
    const before = loop.gate2.metrics.observations('tabgate_handshake_duration_seconds', { outcome: 'accepted' });
    await expect(open(gate2Url, seller2.token)).rejects.toMatchObject({ code: 'url_not_in_card' });
    expect(loop.wire.filter((r) => r.url.startsWith(gate2Url) && r.url.includes(HANDSHAKE_PATH))).toEqual([]);
    expect(loop.gate2.metrics.observations('tabgate_handshake_duration_seconds', { outcome: 'accepted' })).toBe(before);
  });
});

describe('the handshake without P1 checks (for comparison)', () => {
  let loop: Loop;

  beforeAll(async () => {
    loop = await startLoop();
  });

  afterAll(async () => {
    await loop.close();
    const report = { samples: SAMPLES, ...measured };
    console.log(`[handshake] ${JSON.stringify(report)}`);
    const out = process.env['HANDSHAKE_REPORT'];
    if (out !== undefined && out !== '') await writeFile(out, `${JSON.stringify({ ...report, at: new Date().toISOString(), node: process.version }, null, 2)}\n`);
  });

  it(`measures ${SAMPLES} cold and ${SAMPLES} warm handshakes`, async () => {
    const { cold, warm } = await series(loop, false);
    measured['p0'] = { cold: stats(cold), warm: stats(warm) };
  }, 180_000);
});
