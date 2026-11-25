/**
 * Handshake latency through tab-gate, with every check on and with none, against fakes with
 * configurable delays (no network, nothing signed but test keys):
 *
 *   rtk proxy pnpm --dir services/tab-gate exec tsx scripts/bench-handshake.ts
 *   CHAIN_MS=150 CARD_MS=650 ITERATIONS=40 rtk proxy pnpm --dir services/tab-gate exec tsx scripts/bench-handshake.ts
 *
 * The world is test/handshakeWorld.ts: an in-memory chain whose every read (the bureau, CIS-8004,
 * CIS-8 views, getAccountInfo) waits CHAIN_MS, and agent cards served over HTTP on 127.0.0.1 that
 * answer after CARD_MS, fetched by @opentab/registry's SSRF-safe fetch. The P1 adapters are the real
 * ones with their caches, the gate is createTabGate's Hono app with the default rate limits (raised
 * so the bench is not limited) and keyd's in-process seller signer, and the buyer is the real
 * initiator with keyd's buyer signer, dialling the app in process.
 *
 * Each mode runs cold (a new gate and new adapters on both sides: every cache empty, the seller's
 * own records unread) and warm (one gate and one buyer, caches filled):
 * - P0: no P1 check on either side (the hosted state before 26 Nov 2026);
 * - P1: badge, credentials and own card at the gate; seller card and badge at the buyer.
 * "end to end" is the buyer's whole `open()` (preflight, hello, the gate, accept checks); "gate" is
 * the gate's answer alone. Defaults: CHAIN_MS=150 and CARD_MS=650, the p50 of one node read and one
 * cold card fetch measured from a laptop (`LIVE=1 pnpm --dir packages/handshake bench`).
 */
import type { TransportOptions } from '@opentab/handshake';
import { DEFAULT_HANDSHAKE, handshakeLimits, type HandshakeChecks } from '../src/index.js';
import { type Fixture, fixture } from '../test/helpers.js';
import { appTransport, buyer, type HandshakeWorld, handshakeWorld, REQUEST } from '../test/handshakeWorld.js';

const iterations = Number(process.env.ITERATIONS ?? 30);
const chainMs = Number(process.env.CHAIN_MS ?? 150);
const cardMs = Number(process.env.CARD_MS ?? 650);

function percentile(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function report(label: string, samples: number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const fmt = (n: number) => n.toFixed(1).padStart(8);
  console.log(`${label.padEnd(30)} n=${String(samples.length).padStart(3)}  p50=${fmt(percentile(sorted, 0.5))} ms  p95=${fmt(percentile(sorted, 0.95))} ms`);
}

/** The default limits, with buckets large enough that the bench measures the checks, not the limiter. */
const limits = { ...handshakeLimits(DEFAULT_HANDSHAKE), perBadgeLimit: { capacity: 1e9, refillPerSecond: 1e9 }, perSourceLimit: { capacity: 1e9, refillPerSecond: 1e9 } };

interface Sample {
  readonly total: number;
  readonly gate: number;
}

/** One handshake against `g`; the buyer runs `buyerChecks`. */
async function handshake(w: HandshakeWorld, g: Fixture, buyerChecks: Pick<HandshakeChecks, 'cards' | 'badges'>): Promise<Sample> {
  const inner = appTransport(g.gate.app);
  let gate = 0;
  const transport = {
    async post(url: string, body: string, opts: TransportOptions) {
      const start = performance.now();
      try {
        return await inner.post(url, body, opts);
      } finally {
        gate = performance.now() - start;
      }
    },
  };
  const start = performance.now();
  await buyer(g.signers.buyer, w.chain, transport, () => g.clock.ms, buyerChecks).open(REQUEST);
  return { total: performance.now() - start, gate };
}

async function mode(w: HandshakeWorld, p1: boolean): Promise<void> {
  const checks = (): HandshakeChecks => (p1 ? w.adapters() : {});
  const buyerChecks = (): Pick<HandshakeChecks, 'cards' | 'badges'> => {
    if (!p1) return {};
    const a = w.adapters();
    return { cards: a.cards, badges: a.badges };
  };
  const cold: Sample[] = [];
  for (let i = 0; i < iterations; i++) {
    const g = await fixture({ handshake: limits }, { handshakeChain: w.chain, handshakeChecks: checks() });
    try {
      cold.push(await handshake(w, g, buyerChecks()));
    } finally {
      await g.close();
    }
  }
  const warm: Sample[] = [];
  const g = await fixture({ handshake: limits }, { handshakeChain: w.chain, handshakeChecks: checks() });
  try {
    const warmBuyer = buyerChecks();
    await handshake(w, g, warmBuyer);
    for (let i = 0; i < iterations; i++) warm.push(await handshake(w, g, warmBuyer));
  } finally {
    await g.close();
  }
  const name = p1 ? 'P1' : 'P0';
  report(`${name} cold, end to end`, cold.map((s) => s.total));
  report(`${name} cold, gate`, cold.map((s) => s.gate));
  report(`${name} warm, end to end`, warm.map((s) => s.total));
  report(`${name} warm, gate`, warm.map((s) => s.gate));
}

const w = await handshakeWorld();
w.chain.latencyMs = chainMs;
w.server.delayMs = cardMs;
console.log(`tab-gate handshake bench: chain read ${chainMs} ms, card fetch ${cardMs} ms, ${iterations} iterations (fakes, not network numbers)\n`);
try {
  await mode(w, false);
  console.log('');
  await mode(w, true);
} finally {
  await w.close();
}
