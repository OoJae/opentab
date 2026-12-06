/**
 * What every command gets: the process I/O, the configuration, and factories for the chain, the
 * agent registry reads, the indexer, the hosted registry MCP and the tab settler. `liveEnv` builds
 * the real adapters lazily; tests pass fakes.
 */
import type { CardFetcher, OnboardChain, RegistryMcp } from '@opentab/onboard';
import type { CliConfig } from '../config.js';
import type { IndexerPort } from '../indexer.js';
import type { CliIo } from '../io.js';
import type { CardFetchResult } from '../liveCards.js';
import type { AgentRegistryReader } from '../verify/agents.js';
import type { VerifyChain } from '../verify/chain.js';
import type { BureauDryRunner } from '../verify/dryRun.js';
import type { Erc8004VerifyDeps } from '../verify/erc8004.js';
import type { TabSettler } from './tab.js';

export interface VerifyChainOptions {
  /**
   * When every node read must have finished (`io.now()` clock): retries stop there and a read still
   * waiting is abandoned, its gRPC call cancelled. Unset, each read has its own retry budget.
   */
  readonly deadlineAt?: number;
}

/**
 * Onboarding's card fetch, whose failure also says when the deadline ended it (`outOfTime`), so
 * `verify demo` and `verify agents` report the item "not checked" rather than failed.
 */
export interface DeadlineCardFetcher extends CardFetcher {
  fetch(url: string): Promise<CardFetchResult>;
}

export interface CommandEnv {
  readonly io: CliIo;
  readonly config: CliConfig;
  verifyChain(opts?: VerifyChainOptions): Promise<VerifyChain>;
  /** The CIS-8004 reads of `verify agents`, retried like the verify kit's (same options). */
  agentRegistry(opts?: VerifyChainOptions): Promise<AgentRegistryReader>;
  /**
   * The dry runs of `verify attacks` (InvokeInstance at a block, as an account, with CCD attached),
   * retried like the verify kit's reads (same options). Absent in an environment that cannot make them.
   */
  bureauDryRun?(opts?: VerifyChainOptions): Promise<BureauDryRunner>;
  /** null when OPENTAB_INDEXER_URL is not set. */
  indexer(): IndexerPort | null;
  onboardChain(): Promise<OnboardChain>;
  /** null when the hosted registry should not be used. */
  mcp(): Promise<RegistryMcp | null>;
  settler(): TabSettler;
  /**
   * Fetches hosted cards (SSRF-safe in the live environment, https only), asking again after a
   * transient failure; with `opts.deadlineAt`, no attempt or wait runs past it.
   */
  cardFetcher(opts?: VerifyChainOptions): DeadlineCardFetcher;
  /**
   * The reads of `verify erc8004`: Base Sepolia at `rpc`, the testnet node, and the indexer as a
   * locator (INDEXER_URL, else the public one). Absent in an environment that cannot read Base.
   */
  erc8004?(opts: { readonly rpc: string }): Promise<Erc8004VerifyDeps>;
  /** Releases network clients. */
  close(): Promise<void>;
}
