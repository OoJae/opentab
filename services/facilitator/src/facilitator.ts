/**
 * Composition: wires the ports into the services and the Hono app.
 */
import type { Hono } from 'hono';
import type { ChainPort } from './chain/port.js';
import type { Policy } from './config.js';
import { ExactService } from './exact/service.js';
import { createApp, type Services } from './http/app.js';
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
  readonly reportToken?: string | null;
  /** Browser origins allowed on the routes the web app calls (CORS); default none. */
  readonly corsOrigins?: readonly string[];
}

export interface Facilitator {
  readonly app: Hono;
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
  const app = createApp(services, { bodyLimitBytes: ports.bodyLimitBytes ?? 32_768, reportToken: ports.reportToken ?? null, corsOrigins: ports.corsOrigins ?? [] });
  return { app, services, metrics, recover: () => pipeline.recover() };
}
