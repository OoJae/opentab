/**
 * Composition: given configuration, a SQL database and a gRPC client, resolves the start heights,
 * serves the API at once and runs the background jobs: the CIS-8004 bootstrap (its cut-over gates
 * the follower), the follower, the CIS-8 backfill, the bureau module history and module check,
 * badge refresh, metrics scraping and the daily standing anchor. `stop()` ends them all within a few seconds: one stop signal cancels the block
 * streams and every chain wait or read in flight, the follower finishes the block it is writing,
 * and whatever is still running after `stopWaitMs` is left behind (the process exits next).
 */
import { serve } from '@hono/node-server';
import type { ConcordiumGRPCClient } from '@concordium/web-sdk';
import { TESTNET_CIS8, TESTNET_CIS8004 } from '@opentab/codec';
import { HostedRegistry, ReadGate, type RegistryGrpcClient, retryLogFields } from '@opentab/registry';
import { BadgeWorker } from './badges/worker.js';
import { backfillBureauModules, BureauModuleWatch } from './bureau/module.js';
import { localBadgeReader, registryBadgePort } from './badges/registryPort.js';
import { BureauReader, Cis8Reader } from './bureau/reader.js';
import { GrpcChain, type IndexerGrpcClient } from './chain/grpc.js';
import { Backoff, RetryingChain } from './chain/retry.js';
import { formatContract, type EventSource, type WatchedContracts } from './chain/types.js';
import type { Config } from './config.js';
import type { Sql } from './db/sql.js';
import { HostedIndexerClient } from './hosted/indexerApi.js';
import { createApp } from './http/app.js';
import { liveTxChain, liveTxLookup } from './http/liveTx.js';
import { replayEvents } from './http/queries.js';
import { reviewWebhook } from './http/reviewWebhook.js';
import { EventHub } from './http/sse.js';
import { Cis8004Bootstrap } from './ingest/bootstrap.js';
import { Cis8Backfill } from './ingest/cis8Backfill.js';
import { canonicalizeCis8Keys } from './ingest/canonicalKeys.js';
import { Follower, isFatal } from './ingest/follower.js';
import type { Relevance } from './ingest/fetch.js';
import { resolveStartHeights } from './ingest/startHeights.js';
import { countUndecodable, pinnedModules, UndecodablePolicy } from './ingest/undecodable.js';
import { type Logger, messageOf } from './log.js';
import { PaidCallScraper } from './metrics/prometheus.js';
import { AnchorScheduler } from './standing/anchor.js';
import { type AnchorGrpcClient, keyFileAnchorSigner } from './standing/registerData.js';
import { abortableSleep } from './util/sleep.js';

/** The gRPC surface the indexer uses (a web-sdk ConcordiumGRPCClient satisfies it). */
export type IndexerNodeClient = IndexerGrpcClient & RegistryGrpcClient & AnchorGrpcClient & Pick<ConcordiumGRPCClient, 'getConsensusStatus'>;

export interface StartOptions {
  readonly config: Config;
  /** A migrated database. */
  readonly sql: Sql;
  readonly grpc: IndexerNodeClient;
  readonly log: Logger;
  /** How long `stop()` waits for the jobs, after the stop signal, before it returns. Default 3 s. */
  readonly stopWaitMs?: number;
}

export interface RunningIndexer {
  /** Stops HTTP, the SSE hub and every background job; returns within about `stopWaitMs`. */
  stop(): Promise<void>;
}

/** Waits for each task up to `ms`; returns the names of those still running. */
async function settleWithin(tasks: Readonly<Record<string, Promise<unknown>>>, ms: number): Promise<string[]> {
  const pending = new Set(Object.keys(tasks));
  const all = Promise.allSettled(Object.entries(tasks).map(([name, p]) => p.finally(() => pending.delete(name))));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
  return [...pending];
}

/**
 * Runs a one-off job until it succeeds, retrying failures after a pause. A fatal error (see
 * `isFatal`: an undecodable event that may come from a pinned module, an SDK that cannot read a
 * block) ends it without a retry, so one transaction is never read again and again; the job's own
 * status (in /healthz) keeps the reason.
 */
export async function untilDone(name: string, job: () => Promise<void>, log: Logger, signal: AbortSignal, retryMs = 60_000): Promise<void> {
  while (!signal.aborted) {
    try {
      await job();
      return;
    } catch (e) {
      if (signal.aborted) return;
      if (isFatal(e)) {
        log('error', `${name} halted`, { error: messageOf(e) });
        return;
      }
      log('warn', `${name} failed; retrying`, { error: messageOf(e) });
      await abortableSleep(retryMs, signal);
    }
  }
}

/** Calls `step` every `everyMs` until aborted. */
async function every(everyMs: number, step: () => Promise<void>, name: string, log: Logger, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await step();
    } catch (e) {
      if (signal.aborted) return;
      log('warn', `${name} failed`, { error: messageOf(e) });
    }
    await abortableSleep(everyMs, signal);
  }
}

export async function startIndexer({ config: cfg, sql, grpc, log, stopWaitMs = 3_000 }: StartOptions): Promise<RunningIndexer> {
  // One stop signal for everything: chain waits and reads, block streams, job loops.
  const abort = new AbortController();
  // One node budget for every job: reads evenly spaced at CHAIN_READS_PER_SECOND, and one pause after a 429.
  const backoff = new Backoff({
    signal: abort.signal,
    ratePerSecond: cfg.chainReadsPerSecond,
    onRetry: (e, attempt, ms) => log('debug', 'chain read retry', { attempt, ms, error: messageOf(e) }),
  });
  const chain = new RetryingChain(new GrpcChain(grpc, { signal: abort.signal }), backoff);

  const watched: WatchedContracts = { bureau: cfg.bureau, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 };
  // Undecodable events: fail closed on the pinned modules, record history before them (README).
  const pinned = pinnedModules(cfg.expectedBureauModule);
  const undecodable = new UndecodablePolicy({ chain, watched, pinned, log });
  const heights = await resolveStartHeights(sql, chain, {
    bureauInitTx: cfg.bureauInitTx,
    cis8: watched.cis8,
    bureauStartOverride: cfg.bureauStartHeight,
    cis8StartOverride: cfg.cis8StartHeight,
  });

  // A database written before CIS-8 keys were named in the registry's (compressed) form is re-keyed
  // once, before the backfill reads its per-key outcomes (src/ingest/canonicalKeys.ts).
  await canonicalizeCis8Keys(sql, log);

  const hub = new EventHub({
    maxClients: cfg.sse.maxClients,
    maxPerClient: cfg.sse.maxPerClient,
    bufferSize: cfg.sse.buffer,
    heartbeatMs: cfg.sse.heartbeatMs,
    replay: (afterId, limit) => replayEvents(sql, afterId, limit),
  });
  const bootstrap = new Cis8004Bootstrap(
    {
      sql,
      hosted: cfg.hostedIndexerUrl === null ? null : new HostedIndexerClient({ baseUrl: cfg.hostedIndexerUrl }),
      log,
      followStart: heights.bureauStart,
    },
    { concurrency: cfg.bootstrapConcurrency },
  );
  const backfill = new Cis8Backfill(
    { sql, chain, cis8: new Cis8Reader(chain, watched.cis8), watched, log, cis8Start: heights.cis8Start, followStart: heights.bureauStart, undecodable },
    { concurrency: cfg.backfillConcurrency },
  );
  let cutover: bigint | null = null;
  const relevance: Relevance = {
    watched,
    sponsors: new Set(cfg.sponsors),
    team: cfg.provenance.addresses,
    include: (source: EventSource, height: bigint) => source !== 'cis8004' || (cutover !== null && height > cutover),
  };
  const follower = new Follower(
    { sql, chain, reader: new BureauReader(chain, watched.bureau), relevance, log, publish: (items) => hub.publish(items), undecodable, pinned },
    cfg.follow,
  );
  const scraper = new PaidCallScraper({ facilitatorUrl: cfg.facilitatorUrl, tabGateUrls: cfg.tabGateUrls, log });
  const moduleWatch = new BureauModuleWatch({ chain, bureau: watched.bureau, expected: cfg.expectedBureauModule, log });

  // Public live transaction lookups read the node through a lane of their own, inside the shared
  // budget: at most LIVE_TX_READS_PER_SECOND of the follower's reads, whatever the demand (src/http/liveTx.ts).
  const liveTx = cfg.liveTxLookup
    ? liveTxLookup(liveTxChain(chain, { readsPerSecond: cfg.liveTx.readsPerSecond }), watched, {
        maxPending: cfg.liveTx.maxPending,
        perClientPerMinute: cfg.liveTx.perClientPerMinute,
      })
    : null;
  const app = createApp({
    sql,
    hub,
    log,
    team: cfg.provenance.addresses,
    metrics: { team: [...cfg.provenance.addresses], sponsors: cfg.sponsors, notaryWallet: cfg.notaryWallet, ci: cfg.ciAccounts },
    paidCalls: () => scraper.reading(),
    status: () => ({ follower: follower.status(), cis8004: bootstrap.status(), cis8: backfill.status() }),
    undecodableCount: () => countUndecodable(sql),
    bureauModule: () => moduleWatch.status(),
    liveTx,
    bureau: formatContract(watched.bureau),
    corsOrigins: cfg.corsOrigins,
    proxyMode: cfg.proxyMode,
    trustProxy: cfg.trustProxy,
    rateLimitPerMinute: cfg.rateLimitPerMinute,
    privateRateLimitPerMinute: cfg.privateRateLimitPerMinute,
    reviewsPerHour: cfg.reviewsPerHour,
    followerStaleMs: cfg.followerStaleMs,
    // The anchor key is loaded below; a key file that cannot be loaded stops the start.
    anchoring: cfg.anchor.keyFile !== null,
    ...(cfg.reviewWebhookUrl === null ? {} : { onReviewStored: reviewWebhook(cfg.reviewWebhookUrl, log) }),
  });
  const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port });
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  log('info', 'indexer listening', {
    port: cfg.port,
    bureau: formatContract(watched.bureau),
    bureauStart: heights.bureauStart.toString(),
    cis8Start: heights.cis8Start.toString(),
  });

  const anchorSigner = cfg.anchor.keyFile === null ? null : await keyFileAnchorSigner(grpc, cfg.anchor.keyFile, cfg.anchor.account);
  const progress = async (): Promise<number | null> => {
    const h = follower.status().height;
    return h === null ? null : (await chain.blockInfo(await chain.blockAt(h))).at;
  };
  const anchors = new AnchorScheduler({ sql, chain, signer: anchorSigner, log, progress }, { delayMs: cfg.anchor.delayMs });
  // Badge checks read the node through a gate: bounded rate and concurrency, retries with backoff, and
  // a pause after a 429, also while the follower's own reads are backing off; each read they send also
  // takes a slot of the shared node budget (README, "Badge checks").
  const badgeGate = new ReadGate({
    concurrency: cfg.badges.readConcurrency,
    ratePerSecond: cfg.badges.readsPerSecond,
    pausedFor: () => backoff.pausedForMs,
    onRetry: (r) => log('debug', 'badge read retry', retryLogFields(r)),
  });
  const badges = new BadgeWorker(
    {
      sql,
      port: registryBadgePort(localBadgeReader(grpc, badgeGate, () => backoff.turn()), cfg.badges.hosted ? new HostedRegistry() : null, Date.now, { gate: badgeGate }),
      log,
    },
    {
      local: { enabled: cfg.badges.local, ttlMs: cfg.badges.ttlMs, intervalMs: 2_000 },
      hosted: { enabled: cfg.badges.hosted, ttlMs: cfg.badges.hostedTtlMs, intervalMs: 5_000 },
    },
  );

  const jobs = [
    (async () => {
      await untilDone('cis8004 cut-over', async () => {
        cutover = await bootstrap.cutover();
      }, log, abort.signal);
      if (abort.signal.aborted) return;
      follower.start();
      await untilDone('cis8004 bootstrap', () => bootstrap.run(abort.signal), log, abort.signal);
    })(),
    untilDone('cis8 backfill', () => backfill.run(abort.signal), log, abort.signal),
    untilDone('bureau module history', () => backfillBureauModules({ sql, chain, watched, bureauStart: heights.bureauStart, log }), log, abort.signal),
    every(cfg.bureauModuleCheckMs, async () => void (await moduleWatch.check(abort.signal)), 'bureau module check', log, abort.signal),
    every(cfg.metricsScrapeMs, () => scraper.scrape(), 'metrics scrape', log, abort.signal),
    every(5 * 60_000, () => anchors.tick(), 'standing anchor', log, abort.signal),
  ];
  badges.start();

  return {
    async stop(): Promise<void> {
      const started = Date.now();
      log('info', 'indexer stopping');
      abort.abort();
      hub.close();
      const http = new Promise<void>((resolve) => server.close(() => resolve()));
      if ('closeIdleConnections' in server) server.closeIdleConnections();
      const unfinished = await settleWithin({ follower: follower.stop(), badges: badges.stop(), jobs: Promise.allSettled(jobs), http }, stopWaitMs);
      if ('closeAllConnections' in server) server.closeAllConnections();
      log(unfinished.length === 0 ? 'info' : 'warn', 'indexer stopped', { ms: Date.now() - started, unfinished: unfinished.join(',') });
    },
  };
}
