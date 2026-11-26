/**
 * Handshake latency through tab-gate, with every check on and with none, over each binding, against
 * fakes with configurable delays (no network, nothing signed but test keys):
 *
 *   rtk proxy pnpm --dir services/tab-gate exec tsx scripts/bench-handshake.ts
 *   CHAIN_MS=150 CARD_MS=650 ITERATIONS=40 BINDINGS=http,a2a rtk proxy pnpm --dir services/tab-gate exec tsx scripts/bench-handshake.ts
 *
 * The world is test/handshakeWorld.ts: an in-memory chain whose every read (the bureau, CIS-8004,
 * CIS-8 views, getAccountInfo) waits CHAIN_MS, and agent cards served over HTTP on 127.0.0.1 that
 * answer after CARD_MS, fetched by @opentab/registry's SSRF-safe fetch. The P1 adapters are the real
 * ones with their caches, the gate is createTabGate's Hono app with the default rate limits (raised
 * so the bench is not limited) and keyd's in-process seller signer, and the buyer is the real
 * initiator with keyd's buyer signer, dialling in process.
 *
 * Bindings (`BINDINGS`, default all three):
 * - `http`: the HTTP binding straight into the gate (the P1 bench's path before 26 Nov 2026);
 * - `http-edge`: the HTTP binding through agent-kit's edge in front of the gate, as Meter and Notary
 *   serve it;
 * - `a2a`: the A2A binding (spec §5.1) through agent-kit's JSON-RPC route and the handshake's A2A
 *   extension relaying to the gate, as Meter and Notary serve it.
 * The two agent paths differ only in the binding; each adds one in-process hop to the gate.
 *
 * Each mode runs cold (a new gate and new adapters on both sides: every cache empty, the seller's
 * own records unread) and warm (one gate and one buyer, caches filled):
 * - P0: no P1 check on either side (the hosted state before 26 Nov 2026);
 * - P1: badge, credentials and own card at the gate; seller card and badge at the buyer.
 * "end to end" is the buyer's whole `open()` (preflight, hello, the gate, accept checks); "seller" is
 * the seller's answer alone (the agent and the gate, or the gate alone for `http`). Defaults:
 * CHAIN_MS=150 and CARD_MS=650, the p50 of one node read and one cold card fetch measured from a
 * laptop (`LIVE=1 pnpm --dir packages/handshake bench`).
 */
import { edgeForward } from '@opentab/agent-kit';
import type { HandshakeTransport, TransportOptions } from '@opentab/handshake';
import { Hono } from 'hono';
import { DEFAULT_HANDSHAKE, handshakeLimits, type HandshakeChecks } from '../src/index.js';
import { type Fixture, fixture } from '../test/helpers.js';
import { A2A_URL, a2aFront, a2aFrontTransport, appTransport, buyer, type HandshakeWorld, handshakeWorld, REQUEST } from '../test/handshakeWorld.js';

const BINDINGS = ['http', 'http-edge', 'a2a'] as const;
type Binding = (typeof BINDINGS)[number];

const iterations = Number(process.env.ITERATIONS ?? 30);
const chainMs = Number(process.env.CHAIN_MS ?? 150);
const cardMs = Number(process.env.CARD_MS ?? 650);
const bindings = (process.env.BINDINGS ?? BINDINGS.join(',')).split(',').map((b) => b.trim()) as Binding[];
for (const b of bindings) if (!BINDINGS.includes(b)) throw new Error(`BINDINGS: unknown binding ${b}; use ${BINDINGS.join(', ')}`);

function percentile(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function report(label: string, samples: number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const fmt = (n: number) => n.toFixed(1).padStart(8);
  console.log(`${label.padEnd(40)} n=${String(samples.length).padStart(3)}  p50=${fmt(percentile(sorted, 0.5))} ms  p95=${fmt(percentile(sorted, 0.95))} ms`);
}

/** The default limits, with buckets large enough that the bench measures the checks, not the limiter. */
const limits = { ...handshakeLimits(DEFAULT_HANDSHAKE), perBadgeLimit: { capacity: 1e9, refillPerSecond: 1e9 }, perSourceLimit: { capacity: 1e9, refillPerSecond: 1e9 } };

/** The seller agent's public edge in front of the gate, forwarding the tab routes (agent-kit's `edgeForward`). */
function edge(g: Fixture): Hono {
  const app = new Hono();
  const toGate = (input: string | URL | Request, init?: RequestInit): Promise<Response> => Promise.resolve(g.gate.app.fetch(new Request(input, init)));
  app.all('*', edgeForward({ gateUrl: 'http://gate.internal:8403', priced: () => false, fetch: toGate as typeof fetch }));
  return app;
}

/** The transport of `binding` into gate `g`, and the URL the buyer dials (and signs into `aud.url`). */
function route(binding: Binding, g: Fixture): { transport: HandshakeTransport; url: string } {
  switch (binding) {
    case 'http':
      return { transport: appTransport(g.gate.app), url: REQUEST.url };
    case 'http-edge':
      return { transport: appTransport(edge(g)), url: REQUEST.url };
    case 'a2a':
      return { transport: a2aFrontTransport(a2aFront(g.gate.app)), url: A2A_URL };
  }
}

interface Sample {
  readonly total: number;
  readonly seller: number;
}

/** One handshake against `g` over `binding`; the buyer runs `buyerChecks`. */
async function handshake(w: HandshakeWorld, g: Fixture, binding: Binding, buyerChecks: Pick<HandshakeChecks, 'cards' | 'badges'>): Promise<Sample> {
  const { transport: inner, url } = route(binding, g);
  let seller = 0;
  const transport = {
    async post(target: string, body: string, opts: TransportOptions) {
      const start = performance.now();
      try {
        return await inner.post(target, body, opts);
      } finally {
        seller = performance.now() - start;
      }
    },
  };
  const start = performance.now();
  await buyer(g.signers.buyer, w.chain, transport, () => g.clock.ms, buyerChecks).open({ ...REQUEST, url });
  return { total: performance.now() - start, seller };
}

/** A gate over the world answering both bindings, with `checks`. */
function gate(w: HandshakeWorld, checks: HandshakeChecks): Promise<Fixture> {
  return fixture({ handshake: limits, handshakeA2aUrl: A2A_URL }, { handshakeChain: w.chain, handshakeChecks: checks });
}

async function mode(w: HandshakeWorld, binding: Binding, p1: boolean): Promise<void> {
  const checks = (): HandshakeChecks => (p1 ? w.adapters() : {});
  const buyerChecks = (): Pick<HandshakeChecks, 'cards' | 'badges'> => {
    if (!p1) return {};
    const a = w.adapters();
    return { cards: a.cards, badges: a.badges };
  };
  const cold: Sample[] = [];
  for (let i = 0; i < iterations; i++) {
    const g = await gate(w, checks());
    try {
      cold.push(await handshake(w, g, binding, buyerChecks()));
    } finally {
      await g.close();
    }
  }
  const warm: Sample[] = [];
  const g = await gate(w, checks());
  try {
    const warmBuyer = buyerChecks();
    await handshake(w, g, binding, warmBuyer);
    for (let i = 0; i < iterations; i++) warm.push(await handshake(w, g, binding, warmBuyer));
  } finally {
    await g.close();
  }
  const name = `${binding} ${p1 ? 'P1' : 'P0'}`;
  report(`${name} cold, end to end`, cold.map((s) => s.total));
  report(`${name} cold, seller`, cold.map((s) => s.seller));
  report(`${name} warm, end to end`, warm.map((s) => s.total));
  report(`${name} warm, seller`, warm.map((s) => s.seller));
}

const w = await handshakeWorld();
w.chain.latencyMs = chainMs;
w.server.delayMs = cardMs;
console.log(`tab-gate handshake bench: chain read ${chainMs} ms, card fetch ${cardMs} ms, ${iterations} iterations, bindings ${bindings.join(', ')} (fakes, not network numbers)\n`);
try {
  for (const p1 of [false, true]) {
    for (const binding of bindings) {
      await mode(w, binding, p1);
      console.log('');
    }
  }
} finally {
  await w.close();
}
