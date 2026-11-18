/**
 * Wires the live seller stack: gRPC bureau views behind the 30 s {@link SpendGate}, the
 * finalized-block watcher that invalidates it, the SQLite store, the engine, and the default
 * reporter relaying through the facilitator.
 */
import { TESTNET_CIS8, TESTNET_CIS8004, type ContractAddress } from '@opentab/codec';
import { type BureauGrpcClient, GrpcBureauReader } from './adapters/grpcBureau.js';
import { FinalizedBlockWatcher, type WatcherGrpcClient } from './adapters/finalizedWatcher.js';
import { HttpRelayClient } from './adapters/httpRelay.js';
import { type Clock, sellerConfig, type SellerConfigInput, systemClock } from './config.js';
import { SellerEngine } from './engine.js';
import type { ReportOutcome } from './reporter.js';
import { DefaultReporter } from './reporter.js';
import type { SellerSigner } from './signer.js';
import { SpendGate } from './spendGate.js';
import { SqliteSellerStore } from './store/sqlite.js';

export interface SellerRuntimeOptions {
  readonly config: SellerConfigInput;
  readonly signer: SellerSigner;
  /** A web-sdk 12 gRPC client (for example `createTestnetGrpcClient()` from @opentab/registry). */
  readonly grpc: BureauGrpcClient & WatcherGrpcClient;
  /** SQLite file for receipts and vouchers. */
  readonly storePath: string;
  /** Facilitator base URL (its POST /relay submits reportDefault). */
  readonly facilitatorUrl: string;
  /** Registries to watch. Default: the testnet CIS-8 and CIS-8004 instances. */
  readonly registries?: { readonly cis8: ContractAddress; readonly cis8004: ContractAddress };
  /** How often the reporter runs. Default 30 000 ms. */
  readonly reportIntervalMs?: number;
  readonly clock?: Clock;
  readonly onError?: (e: unknown) => void;
  readonly onReport?: (outcome: ReportOutcome) => void;
}

export interface SellerRuntime {
  readonly engine: SellerEngine;
  readonly gate: SpendGate;
  readonly reporter: DefaultReporter;
  readonly store: SqliteSellerStore;
  /** Starts the watcher and the reporter. */
  start(): void;
  /** Stops them and closes the store. */
  stop(): void;
}

export function createSellerRuntime(opts: SellerRuntimeOptions): SellerRuntime {
  const config = sellerConfig(opts.config);
  const clock = opts.clock ?? systemClock;
  const bureau = new GrpcBureauReader(opts.grpc, config.bureau);
  const gate = new SpendGate(bureau);
  const store = new SqliteSellerStore(opts.storePath);
  const engine = new SellerEngine({ config, gate, store, signer: opts.signer, clock });
  const reporter = new DefaultReporter({
    config,
    bureau,
    store,
    signer: opts.signer,
    relay: new HttpRelayClient({ baseUrl: opts.facilitatorUrl }),
    clock,
    ...(opts.onReport === undefined ? {} : { onOutcome: opts.onReport }),
  });
  const watcher = new FinalizedBlockWatcher(
    opts.grpc,
    { bureau: config.bureau, cis8: opts.registries?.cis8 ?? TESTNET_CIS8, cis8004: opts.registries?.cis8004 ?? TESTNET_CIS8004 },
    opts.onError === undefined ? {} : { onError: opts.onError },
  );
  let detach: (() => void) | undefined;
  return {
    engine,
    gate,
    reporter,
    store,
    start() {
      detach ??= gate.attach(watcher);
      reporter.start(opts.reportIntervalMs ?? 30_000, opts.onError);
    },
    stop() {
      reporter.stop();
      detach?.();
      detach = undefined;
      store.close();
    },
  };
}
