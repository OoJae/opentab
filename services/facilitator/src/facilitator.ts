/**
 * Composition: wires the ports into the services and the Hono app.
 */
import type { Hono } from 'hono';
import type { ChainPort } from './chain/port.js';
import type { Policy } from './config.js';
import { ExactService } from './exact/service.js';
import { createApp, createMetricsApp, type ClientLimitOptions, type MetricsAccess, type Services } from './http/app.js';
import type { Ledger } from './ledger/ledger.js';
import { jsonLogger, Metrics, type Logger } from './metrics.js';
import { Pipeline, type RecoveryReport } from './pipeline.js';
import { KeyedQueue } from './queue.js';
import { RedeemService } from './services/redeem.js';
import { RelayService } from './services/relay.js';
import { SponsorBuildService } from './services/sponsorBuild.js';
import { SponsorSubmitService } from './services/sponsorSubmit.js';
import type { AccountTxSigner } from './signer.js';

export interface FacilitatorPorts {
  readonly chain: ChainPort;
  readonly ledger: Ledger;
  readonly sponsor: AccountTxSigner;
  readonly relay: AccountTxSigner;
  readonly policy: Policy;
  readonly log?: Logger;
  readonly now?: () => number;
  readonly bodyLimitBytes?: number;
  /** Browser origins allowed on the routes the web app calls (CORS); default none. */
  readonly corsOrigins?: readonly string[];
  /** Per-client request limits; default none (main.ts always passes the configured ones). */
  readonly clientLimits?: ClientLimitOptions;
  /**
   * Who may read GET /metrics on {@link Facilitator.app}; default `public`. With `none`, serve
   * {@link Facilitator.metricsApp} on a listener of its own.
   */
  readonly metrics?: MetricsAccess;
  /** The commit GET /healthz reports (7 to 64 hex characters; anything else is not reported). */
  readonly commit?: string | null;
}

export interface Facilitator {
  readonly app: Hono;
  /** GET /metrics alone, for a listener of its own (`METRICS_PORT`). */
  readonly metricsApp: Hono;
  readonly services: Services;
  readonly metrics: Metrics;
  /**
   * Resolves what a previous process left unfinished in the ledger (submitted or reserved
   * transactions); run it once at start. See {@link Pipeline.recover}.
   */
  recover(): Promise<RecoveryReport>;
}

/** Builds the facilitator over its ports. The sponsor and relay must be different accounts. */
export function createFacilitator(ports: FacilitatorPorts): Facilitator {
  if (ports.sponsor.address === ports.relay.address) throw new Error('the sponsor and relay accounts must differ');
  const metrics = new Metrics();
  metrics.describe('facilitator_transactions_total', 'Sponsored, built or relayed transactions by kind and outcome');
  metrics.describe('facilitator_low_float', '1 while the account balance is below LOW_FLOAT_CCD');
  metrics.describe('facilitator_paid_calls_per_tx_milli', 'Paid calls per on-chain transaction, times 1000');
  metrics.describe('facilitator_rate_limited_total', 'Requests refused with 429 rate_limited, by route (other for any other path)');
  metrics.describe(
    'facilitator_ledger_built_transactions',
    'Builds signed for a wallet to submit (/sponsor/build); never followed on chain, so not in the on-chain counts or fees',
  );
  metrics.describe('facilitator_ledger_built_today_micro_eur', "The estimates of today's builds, counted against today's budgets");
  const pipeline = new Pipeline({
    chain: ports.chain,
    ledger: ports.ledger,
    sponsor: ports.sponsor,
    relay: ports.relay,
    policy: ports.policy,
    queue: new KeyedQueue(ports.policy.maxQueueDepth),
    metrics,
    log: ports.log ?? jsonLogger,
    now: ports.now ?? Date.now,
  });
  const services: Services = {
    pipeline,
    exact: new ExactService(pipeline),
    redeem: new RedeemService(pipeline),
    submit: new SponsorSubmitService(pipeline),
    build: new SponsorBuildService(pipeline),
    relay: new RelayService(pipeline),
  };
  const app = createApp(services, {
    bodyLimitBytes: ports.bodyLimitBytes ?? 32_768,
    corsOrigins: ports.corsOrigins ?? [],
    ...(ports.clientLimits === undefined ? {} : { clientLimits: ports.clientLimits }),
    ...(ports.metrics === undefined ? {} : { metrics: ports.metrics }),
    commit: ports.commit ?? null,
  });
  return { app, metricsApp: createMetricsApp(pipeline), services, metrics, recover: () => pipeline.recover() };
}
