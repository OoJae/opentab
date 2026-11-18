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
 *
 * Live mode times the responder's read set against testnet (gRPC, read-only): the reads a seller
 * makes for one hello, issued with the same parallelism. A full live handshake needs a registered
 * seller, an open line and their session keys, so it is not part of this script.
 */
import { parseContractAddress, sessionKeyHash, toHex } from '@opentab/codec';
import { createTestnetGrpcClient } from '@opentab/registry';
import { createHandshakeHandler, type HandshakeChain, inProcessTransport, linkedStandingKey, registryChain } from '../src/index.js';
import { baseHello, helloBody, makeInitiator, makeResponder, makeWorld, REQUEST } from '../test/fakes.js';

const iterations = Number(process.env.ITERATIONS ?? 200);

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
    warm.push(await time(() => responderReads(warmChain, lineId, sellerToken)));
  }
  report('responder read set, cold (module check read)', cold);
  report('responder read set, warm (module check cached)', warm);
  const line = await warmChain.lineOf(lineId);
  if (line !== null) console.log(`\nline session key hash ${toHex(sessionKeyHash(line.sessionKey))}`);
}

await (process.env.LIVE === '1' ? liveBench() : fakeBench());
