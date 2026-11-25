/**
 * LOCAL, READ-ONLY measurement of catch-up: runs only the follower (the real gRPC adapter with the
 * shared backoff, and Postgres) against testnet from a given height for a given time, and every
 * 30 s records the blocks followed, blocks per second, retries after HTTP 429, the heap after a forced
 * GC, rss, and the live 'abort' listeners on every AbortSignal that got one (the leak described in
 * README, "Memory while catching up"). Nothing is sent to the chain. The cursor of the database's
 * schema `indexer` is reset, so use a scratch database.
 *
 * Usage (from services/indexer):
 *   node --expose-gc --import tsx scripts/measure-catchup.ts <minutes> <startHeight> <concurrency> <out.jsonl>
 * with DATABASE_URL set (e.g. a local postgres:17 container), and optionally CHAIN_READS_PER_SECOND
 * (the shared read budget, as in the service; unset or 0: no limit). Each sample also records the
 * node reads answered (`reads`).
 */
import { getEventListeners } from 'node:events';
import { appendFileSync } from 'node:fs';

// Count live abort listeners: remember (weakly) every AbortSignal that gets a listener.
const signals: WeakRef<AbortSignal>[] = [];
const seen = new WeakSet<object>();
const add = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = function (this: EventTarget, ...args: Parameters<EventTarget['addEventListener']>) {
  if (this instanceof AbortSignal && !seen.has(this)) {
    seen.add(this);
    signals.push(new WeakRef(this));
  }
  return add.apply(this, args);
};
const abortListeners = (): number => signals.reduce((n, r) => n + (r.deref() === undefined ? 0 : getEventListeners(r.deref() as AbortSignal, 'abort').length), 0);

const [minutes = '10', start = '50981654', concurrency = '4', out = 'measure-catchup.jsonl'] = process.argv.slice(2);
const dbUrl = process.env.DATABASE_URL;
if (dbUrl === undefined || dbUrl === '') throw new Error('set DATABASE_URL to a scratch database');

const { ConcordiumGRPCNodeClient, credentials } = await import('@concordium/web-sdk/nodejs');
const { TESTNET_CIS8, TESTNET_CIS8004 } = await import('@opentab/codec');
const { assertTestnet } = await import('@opentab/registry');
const { Pool } = (await import('pg')).default;
const { BureauReader } = await import('../src/bureau/reader.js');
const { GrpcChain } = await import('../src/chain/grpc.js');
const { Backoff, isRateLimited, RetryingChain } = await import('../src/chain/retry.js');
const { KV, setKv } = await import('../src/db/kv.js');
const { migrate, pgSql, SEARCH_PATH_OPTION } = await import('../src/db/sql.js');
const { Follower } = await import('../src/ingest/follower.js');
const { jsonLogger } = await import('../src/log.js');

const pool = new Pool({ connectionString: dbUrl, options: SEARCH_PATH_OPTION, max: 10 });
const sql = pgSql(pool);
await migrate(sql);
await setKv(sql, KV.followHeight, start);
const grpc = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30_000 });
await assertTestnet(grpc);
const abort = new AbortController();
let retries = 0;
let rateLimited = 0;
const ratePerSecond = Number(process.env.CHAIN_READS_PER_SECOND ?? '0');
const backoff = new Backoff({
  signal: abort.signal,
  ratePerSecond,
  onRetry: (e) => {
    retries += 1;
    if (isRateLimited(e)) rateLimited += 1;
  },
});
// Count the reads the node answered (every attempt that did not throw).
let reads = 0;
const counted = new Proxy(grpc, {
  get(target, prop, receiver) {
    const v = Reflect.get(target, prop, receiver) as unknown;
    if (typeof v !== 'function') return v;
    return (...args: unknown[]) => {
      const r = (v as (...a: unknown[]) => unknown).apply(target, args);
      if (r instanceof Promise) return r.then((x) => ((reads += 1), x));
      if (r !== null && typeof r === 'object' && Symbol.asyncIterator in r) {
        return (async function* () {
          yield* r as AsyncIterable<unknown>;
          reads += 1;
        })();
      }
      return r;
    };
  },
});
const chain = new RetryingChain(new GrpcChain(counted, { signal: abort.signal }), backoff);
const watched = { bureau: { index: 13064n, subindex: 0n }, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 };
// As in production during catch-up: CIS-8004 events below the hosted cut-over are not followed.
const relevance = { watched, sponsors: new Set<string>(), team: new Set<string>(), include: (s: string) => s !== 'cis8004' };
const follower = new Follower(
  { sql, chain, reader: new BureauReader(chain, watched.bureau), relevance, log: jsonLogger('warn'), publish: () => {} },
  { concurrency: Number(concurrency), window: 64, pollMs: 2_000 },
);

const t0 = Date.now();
const h0 = BigInt(start);
const sample = (phase: string): void => {
  (globalThis as { gc?: () => void }).gc?.();
  const m = process.memoryUsage();
  const st = follower.status();
  const elapsedS = (Date.now() - t0) / 1000;
  const blocks = st.height === null ? 0 : Number(st.height - h0);
  const line = {
    t: new Date().toISOString(),
    phase,
    elapsedS: Math.round(elapsedS),
    height: st.height?.toString() ?? null,
    tip: st.tip?.toString() ?? null,
    blocks,
    blocksPerS: +(blocks / Math.max(1, elapsedS)).toFixed(3),
    heapUsedMB: +(m.heapUsed / 1e6).toFixed(1),
    rssMB: +(m.rss / 1e6).toFixed(1),
    abortListeners: abortListeners(),
    reads,
    retries,
    rateLimited,
    ratePerSecond,
    halted: st.halted,
  };
  appendFileSync(out, `${JSON.stringify(line)}\n`);
  console.log(JSON.stringify(line));
};
sample('start');
follower.start();
const timer = setInterval(() => sample('tick'), 30_000);
await new Promise((r) => setTimeout(r, Number(minutes) * 60_000));
clearInterval(timer);
sample('end');
abort.abort();
await follower.stop();
await pool.end();
process.exit(0);
