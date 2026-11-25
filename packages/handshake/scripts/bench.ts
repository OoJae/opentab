/**
 * Handshake latency bench: warm and cold p50 / p95.
 *
 *   pnpm --dir packages/handshake bench                       fake reads, no simulated latency
 *   READ_LATENCY_MS=25 pnpm --dir packages/handshake bench    fake reads, each delayed 25 ms
 *   ITERATIONS=500 ...                                        default 200
 *
 * Fake mode runs the real initiator and responder in one process over the in-process transport,
 * with the in-memory chain from the tests. "Cold" builds a new responder per handshake, so the
 * seller's own records are read again; "warm" reuses one responder. These are not network numbers.
 *
 *   LIVE=1 BUREAU='<index,subindex>' LINE_ID=7 SELLER_TOKEN=202 pnpm --dir packages/handshake bench
 *   (PAUSE_MS, default 1000: the wait between live samples; the public node answers bursts with 429)
 *
 * Live mode times the responder's read set against testnet (gRPC, read-only): the reads a seller
 * makes for one hello, issued with the same parallelism. Then the P1 reads, with the adapters of
 * `registryAdapters` (cold: new adapters, empty caches; warm: cached): the buyer's badge
 * (`agentOf` and its card fetched over HTTPS), the line owner's credentials (`getAccountInfo`) and
 * the seller's own card, each alone and together as the responder issues them once the line is
 * read. A full live handshake needs a registered seller, an open line and their session keys, so it
 * is not part of this script; services/tab-gate/scripts/bench-handshake.ts runs whole handshakes.
 */
import { parseContractAddress, sessionKeyHash, toHex } from '@opentab/codec';
import { createTestnetGrpcClient } from '@opentab/registry';
import type { LineView } from '@opentab/codec';
import { createHandshakeHandler, type HandshakeChain, inProcessTransport, linkedStandingKey, type RegistryAdapters, registryAdapters, registryChain } from '../src/index.js';
import { baseHello, helloBody, makeInitiator, makeResponder, makeWorld, REQUEST } from '../test/fakes.js';

const iterations = Number(process.env.ITERATIONS ?? 200);
/** Live mode: a pause between samples, so the public node's rate limit (HTTP 429) is not what is measured. */
const pauseMs = Number(process.env.PAUSE_MS ?? 1000);
const pause = (): Promise<void> => new Promise((r) => setTimeout(r, pauseMs));

function percentile(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function report(label: string, samples: number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const fmt = (n: number) => n.toFixed(2).padStart(9);
  console.log(`${label.padEnd(44)} n=${String(samples.length).padStart(4)}  p50=${fmt(percentile(sorted, 0.5))} ms  p95=${fmt(percentile(sorted, 0.95))} ms`);
}

async function time(fn: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

async function fakeBench(): Promise<void> {
  const latency = Number(process.env.READ_LATENCY_MS ?? 0);
  console.log(`fake reads, simulated latency ${latency} ms per read, ${iterations} iterations (not network numbers)\n`);
  const world = makeWorld();
  world.chain.latencyMs = latency;

  const warmResponder = makeResponder(world);
  for (let i = 0; i < 20; i++) await warmResponder.handleBody(helloBody(baseHello(world)));

  const responderCold: number[] = [];
  const responderWarm: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const cold = makeResponder(world);
    const coldBody = helloBody(baseHello(world));
    responderCold.push(await time(() => cold.handleBody(coldBody)));
    const warmBody = helloBody(baseHello(world));
    responderWarm.push(await time(() => warmResponder.handleBody(warmBody)));
  }
  report('responder (seller) cold', responderCold);
  report('responder (seller) warm', responderWarm);

  const warmBuyer = makeInitiator(world, inProcessTransport(createHandshakeHandler(warmResponder)));
  const e2eCold: number[] = [];
  const e2eWarm: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const coldBuyer = makeInitiator(world, inProcessTransport(createHandshakeHandler(makeResponder(world))));
    e2eCold.push(await time(() => coldBuyer.open(REQUEST)));
    e2eWarm.push(await time(() => warmBuyer.open(REQUEST)));
  }
  report('end to end (buyer preflight + seller) cold', e2eCold);
  report('end to end (buyer preflight + seller) warm', e2eWarm);
}

/** The reads a responder makes for one hello, with its parallelism. */
async function responderReads(chain: HandshakeChain, lineId: bigint, sellerToken: bigint): Promise<void> {
  const lineP = chain.lineOf(lineId);
  const sellerP = chain.sellerOf(sellerToken);
  await Promise.all([
    lineP.then(async (line) => {
      if (line === null) throw new Error(`line ${lineId} does not exist`);
      const linked = linkedStandingKey(line);
      await Promise.all([
        chain.standingOf(line.standingKey),
        linked === null ? null : chain.standingOf(linked),
        chain.ownerOfKey(line.sessionKey),
        chain.agentOf(line.buyerToken),
      ]);
    }),
    sellerP.then((s) => (s === null ? null : chain.ownerOfKey(s.sessionKey))),
    chain.agentOf(sellerToken),
    chain.registryModulesOk(),
  ]);
}

async function liveBench(): Promise<void> {
  const bureau = parseContractAddress(process.env.BUREAU ?? '');
  const lineId = BigInt(process.env.LINE_ID ?? '');
  const sellerToken = BigInt(process.env.SELLER_TOKEN ?? '');
  const client = createTestnetGrpcClient();
  console.log(`LIVE testnet reads, bureau <${bureau.index},${bureau.subindex}>, line ${lineId}, seller ${sellerToken}, ${iterations} iterations\n`);
  const warmChain = registryChain({ client, bureau });
  await responderReads(warmChain, lineId, sellerToken);
  const cold: number[] = [];
  const warm: number[] = [];
  for (let i = 0; i < iterations; i++) {
    cold.push(await time(() => responderReads(registryChain({ client, bureau }), lineId, sellerToken)));
    await pause();
    warm.push(await time(() => responderReads(warmChain, lineId, sellerToken)));
    await pause();
  }
  report('responder read set, cold (module check read)', cold);
  report('responder read set, warm (module check cached)', warm);
  const line = await warmChain.lineOf(lineId);
  if (line === null) return;
  console.log(`\nline session key hash ${toHex(sessionKeyHash(line.sessionKey))}\n`);

  // P1: what each check costs alone, cold and warm, then the three together as the responder issues them.
  const p1 = (a: RegistryAdapters, l: LineView) => ({
    badge: () => a.badges.verifyBadge(l.buyerToken),
    credentials: () => a.credentials.credentialExpiries(l.owner),
    card: () => a.cards.verifiedCard(sellerToken),
  });
  const warmAdapters = registryAdapters({ client, bureau });
  const warmP1 = p1(warmAdapters, line);
  await Promise.all([warmP1.badge(), warmP1.credentials(), warmP1.card()]);
  for (const name of ['badge', 'credentials', 'card'] as const) {
    const coldSamples: number[] = [];
    const warmSamples: number[] = [];
    for (let i = 0; i < iterations; i++) {
      coldSamples.push(await time(() => p1(registryAdapters({ client, bureau }), line)[name]()));
      await pause();
      warmSamples.push(await time(() => warmP1[name]()));
    }
    report(`P1 ${name}, cold (empty cache)`, coldSamples);
    report(`P1 ${name}, warm (cached)`, warmSamples);
  }
  const together: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const c = p1(registryAdapters({ client, bureau }), line);
    together.push(await time(() => Promise.all([c.badge(), c.credentials(), c.card()])));
    await pause();
  }
  report('P1 badge + credentials + card, cold, in parallel', together);
}

await (process.env.LIVE === '1' ? liveBench() : fakeBench());
