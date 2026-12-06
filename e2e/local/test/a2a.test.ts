/**
 * LOCAL SIMULATION, the handshake's A2A binding (spec §5.1) end to end: seller 1 behind its agent
 * (agent-kit's app: A2A at `/a2a/v1` relaying the handshake to gate 1, the edge forwarding the tab
 * routes and priced routes), over real HTTP and keyd's sockets, with the buyer's real client.
 *
 * - Buyer A, told to use A2A, handshakes with a `SendMessage` to the agent, sends `openTab` and pays
 *   through the agent's edge.
 * - With every check on, `auto` picks A2A from a seller card that declares it alone, and HTTP for a
 *   seller whose card does not.
 * - Latency: cold and warm handshakes over each binding through the same agent, interleaved, p50 and
 *   p95, printed as one `[a2a-handshake]` line (and written to the file named by
 *   A2A_HANDSHAKE_REPORT when set). Reads answer at once here, so the figures are the stack's own
 *   cost; network delays are the bench's job (services/tab-gate/scripts/bench-handshake.ts).
 */
import { writeFile } from 'node:fs/promises';
import { agentTokenAddress, TESTNET_CIS8004 } from '@opentab/codec';
import { a2aTransport, fetchTransport, HANDSHAKE_PATH, HandshakeInitiator } from '@opentab/handshake';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CCD, type Loop, PRICE, startLoop } from '../src/loop.js';

const SAMPLES = 15;
type Binding = 'http' | 'a2a';

function percentile(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function stats(samples: number[]): { readonly p50: number; readonly p95: number; readonly n: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (n: number) => Math.round(n * 10) / 10;
  return { p50: round(percentile(sorted, 0.5)), p95: round(percentile(sorted, 0.95)), n: samples.length };
}

/** One handshake of buyer A with seller 1 through its agent over `binding` (no openTab); its duration. */
async function handshakeA(loop: Loop, binding: Binding): Promise<number> {
  const front = loop.front1Url as string;
  const initiator = new HandshakeInitiator({
    chain: loop.node.handshakeChain(),
    signer: loop.buyerSigners.a,
    genesis: loop.bureau.config.genesis,
    bureau: loop.bureau.config.address,
    buyerToken: loop.buyerA.token,
    lineId: loop.lineA,
    transport: binding === 'a2a' ? a2aTransport({ allowPrivateHosts: true }) : fetchTransport({ allowPrivateHosts: true }),
    now: loop.clock.now,
  });
  const started = performance.now();
  const out = await initiator.open({
    url: binding === 'a2a' ? `${front}/a2a/v1` : `${front}${HANDSHAKE_PATH}`,
    sellerBadge: agentTokenAddress(TESTNET_CIS8004, loop.seller1.token),
    limit: 10n * CCD,
    cycleMs: 600_000n,
    maxLanes: 4,
    maxPricePerCall: PRICE,
    cycleBudget: 10n * CCD,
  });
  const ms = performance.now() - started;
  expect(out.hello.aud.url.endsWith(binding === 'a2a' ? '/a2a/v1' : HANDSHAKE_PATH)).toBe(true);
  return ms;
}

describe('the handshake over A2A, then openTab and paid calls', () => {
  let loop: Loop;

  beforeAll(async () => {
    loop = await startLoop({ a2aFront: true, handshakeBinding: 'a2a' });
  });

  afterAll(async () => {
    await loop.close();
  });

  it('opens a tab with a SendMessage to the seller agent and pays through its edge', async () => {
    const { clientA, seller1 } = loop;
    const front = loop.front1Url as string;
    const { tab, handshake, handshakeBinding, openTx } = await clientA.openTab({
      url: front,
      sellerToken: seller1.token,
      limit: 10n * CCD,
      cycleMs: 600_000n,
      maxLanes: 4,
      maxPricePerCall: PRICE,
    });
    expect(handshakeBinding).toBe('a2a');
    expect(handshake.url).toBe(`${front}/a2a/v1`);
    expect(handshake.hello.aud.url).toBe(`${front}/a2a/v1`);
    expect(handshake.agreement.sellerToken).toBe(seller1.token);
    expect(openTx.txHash).toMatch(/^[0-9a-f]{64}$/);
    // The bureau holds the tab the agreement describes.
    const view = await loop.node.clientChain().tabOf(tab.tabId);
    expect(view?.sellerToken).toBe(seller1.token);

    loop.clock.advance(1_000);
    const served = loop.upstream.served();
    for (let i = 0; i < 3; i++) expect((await tab.fetch(`${front}/v1/quote?i=${i}`)).status).toBe(200);
    expect(loop.upstream.served()).toBe(served + 3);
    expect(tab.status().receiptedTotal).toBe(3n * PRICE);
    expect(loop.gate1.metrics.observations('tabgate_handshake_duration_seconds', { outcome: 'accepted' })).toBe(1);
  });

  it('answers a hello first sent over HTTP, then over A2A, replayed_nonce', async () => {
    // One envelope, first over HTTP through the agent's edge, then over A2A: the gate's one nonce
    // store answers the second replayed_nonce.
    const sent: string[] = [];
    const recording = (inner: ReturnType<typeof fetchTransport>) => ({
      post: (url: string, body: string, opts: { timeoutMs: number; maxBytes: number }) => (sent.push(body), inner.post(url, body, opts)),
    });
    const front = loop.front1Url as string;
    const initiator = new HandshakeInitiator({
      chain: loop.node.handshakeChain(),
      signer: loop.buyerSigners.a,
      genesis: loop.bureau.config.genesis,
      bureau: loop.bureau.config.address,
      buyerToken: loop.buyerA.token,
      lineId: loop.lineA,
      transport: recording(fetchTransport({ allowPrivateHosts: true })),
      now: loop.clock.now,
    });
    await initiator.open({ url: `${front}${HANDSHAKE_PATH}`, sellerBadge: agentTokenAddress(TESTNET_CIS8004, loop.seller1.token), limit: 10n * CCD, cycleMs: 600_000n, maxLanes: 4, maxPricePerCall: PRICE, cycleBudget: 10n * CCD });
    const replay = await a2aTransport({ allowPrivateHosts: true }).post(`${front}/a2a/v1`, sent[0] ?? '', { timeoutMs: 5_000, maxBytes: 16_384 });
    expect(replay.status).toBe(409);
    expect(JSON.parse(new TextDecoder().decode(replay.body))).toMatchObject({ error: 'replayed_nonce' });
  });

  it(`measures ${SAMPLES} cold and ${SAMPLES} warm handshakes over each binding`, async () => {
    const cold: Record<Binding, number[]> = { http: [], a2a: [] };
    const warm: Record<Binding, number[]> = { http: [], a2a: [] };
    // Interleaved, so the machine's load weighs on both bindings alike.
    for (let i = 0; i < SAMPLES; i++) {
      for (const binding of ['http', 'a2a'] as const) {
        await loop.restartGate1();
        loop.clock.advance(10_000);
        cold[binding].push(await handshakeA(loop, binding));
      }
    }
    await loop.restartGate1();
    for (const binding of ['http', 'a2a'] as const) await handshakeA(loop, binding);
    for (let i = 0; i < SAMPLES; i++) {
      for (const binding of ['http', 'a2a'] as const) {
        loop.clock.advance(1_000);
        warm[binding].push(await handshakeA(loop, binding));
      }
    }
    const report = {
      samples: SAMPLES,
      http: { cold: stats(cold.http), warm: stats(warm.http) },
      a2a: { cold: stats(cold.a2a), warm: stats(warm.a2a) },
    };
    console.log(`[a2a-handshake] ${JSON.stringify(report)}`);
    const out = process.env['A2A_HANDSHAKE_REPORT'];
    if (out !== undefined && out !== '') await writeFile(out, `${JSON.stringify({ ...report, at: new Date().toISOString(), node: process.version }, null, 2)}\n`);
  }, 180_000);
});

describe('auto picks the binding from the seller card, every check on', () => {
  let loop: Loop;

  beforeAll(async () => {
    loop = await startLoop({ a2aFront: true, handshakeChecks: true, seller1Bindings: ['a2a'] });
  });

  afterAll(async () => {
    await loop.close();
  });

  it('dials A2A for a seller that declares it alone, HTTP for one that does not', async () => {
    const { clientB, seller1, seller2, gate2Url } = loop;
    const front = loop.front1Url as string;
    const open = (url: string, sellerToken: bigint) => clientB.openTab({ url, sellerToken, limit: 10n * CCD, cycleMs: 600_000n, maxLanes: 4, maxPricePerCall: PRICE });

    const one = await open(front, seller1.token);
    expect(one.handshakeBinding).toBe('a2a');
    expect(one.handshake.hello.aud.url).toBe(`${front}/a2a/v1`);
    // Gate 1 ran every P1 check on the hello the agent relayed.
    for (const check of ['badge', 'credentials', 'card']) {
      expect(loop.gate1.metrics.observations('tabgate_handshake_check_duration_seconds', { check, result: 'ok' }), check).toBeGreaterThanOrEqual(1);
    }

    const two = await open(gate2Url, seller2.token);
    expect(two.handshakeBinding).toBe('http');
    expect(two.handshake.url).toBe(`${gate2Url}${HANDSHAKE_PATH}`);

    loop.clock.advance(1_000);
    expect((await one.tab.fetch(`${front}/v1/quote?i=1`)).status).toBe(200);
    expect((await two.tab.fetch(`${gate2Url}/v1/quote?i=1`)).status).toBe(200);
  });
});
