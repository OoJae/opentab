/**
 * The ports every page uses, provided once at the root. Production wiring is createServices();
 * tests pass fakes.
 */
import type { VerifyChain } from '@useopentab/cli/browser';
import { createContext, type ReactNode, useContext } from 'react';
import { httpAgentReads } from './api/agentReads.js';
import { type FacilitatorClient, httpFacilitatorClient } from './api/facilitator.js';
import { httpIndexerClient, type IndexerClient } from './api/indexer.js';
import { httpLiveRunClient, type LiveRunClient } from './api/liveRun.js';
import { createNode, type RegistryNode } from './api/node.js';
import { httpSellerCatalogs } from './api/sellerCatalogs.js';
import { httpVerifierClient, type VerifierClient } from './api/verifier.js';
import type { AgentReads } from './lib/agentReads.js';
import { MAX_BUNDLE_CHARS } from './lib/bundle.js';
import type { SellerCatalogs } from './lib/sellerCatalogs.js';
import { requestText } from './lib/http.js';
import { DEPLOYED_BUREAU } from './lib/moduleRefs.js';
import type { RuntimeConfig } from './runtimeConfig.js';
import { createBrowserWallet } from './wallet/browserWallet.js';
import type { WalletPort } from './wallet/port.js';

export interface Services {
  readonly config: RuntimeConfig;
  readonly indexer: IndexerClient;
  readonly verifier: VerifierClient;
  readonly facilitator: FacilitatorClient;
  readonly wallet: WalletPort;
  /**
   * The Concordium node (`config.nodeUrl`, gRPC-web) as the verify kit's chain port: the verify page
   * reads what the indexer does not report (reject codes, views at a block, RegisterData payloads).
   * Its bureau views read the bureau docs/deployments/testnet.json records, the one the page checks.
   */
  readonly node: VerifyChain;
  /**
   * The same node, for OpenTab's agents (CIS-8004 `agentOf` at its last finalized block, after the
   * registries' module refs were checked) and for a contract instance's module (the bureau's).
   */
  readonly registry: RegistryNode;
  /**
   * What this site's server read about OpenTab's agents with the CLI's reads (`GET /agents.json`:
   * the cards on other origins, CIS-8 registrations, the hosted check-badge).
   */
  readonly agentReads: () => Promise<AgentReads>;
  /**
   * What this site's server read of the registered sellers' terms documents (`GET /catalogs.json`:
   * each seller's card and terms are on its own origin, which the page cannot fetch).
   */
  readonly sellerCatalogs: () => Promise<SellerCatalogs>;
  /** Scout's live runs (`config.scoutUrl`), or null when this deployment offers none. */
  readonly liveRun: LiveRunClient | null;
  /**
   * Fetches the published evidence bundle as text, up to the CLI's bundle limit (MAX_BUNDLE_CHARS,
   * 16 MiB): the limit the server lists and serves records under and `verify demo` accepts.
   */
  readonly fetchEvidence: (url: string) => Promise<string>;
  readonly now: () => number;
  /** Cryptographically random bytes (nonces, connection ids). */
  readonly randomBytes: (length: number) => Uint8Array;
  /** Waits between polls. */
  readonly sleep: (ms: number) => Promise<void>;
}

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider({ services, children }: { services: Services; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (services === null) throw new Error('ServicesProvider is missing');
  return services;
}

/** Production services for a runtime configuration. */
export function createServices(config: RuntimeConfig): Services {
  const fetchFn = (input: string, init?: RequestInit): Promise<Response> => fetch(input, init);
  const node = createNode(config.nodeUrl, DEPLOYED_BUREAU);
  return {
    config,
    indexer: httpIndexerClient(config.indexerUrl, fetchFn),
    verifier: httpVerifierClient(config.verifierUrl, fetchFn),
    facilitator: httpFacilitatorClient(config.facilitatorUrl, fetchFn),
    wallet: createBrowserWallet(),
    node: node.chain,
    registry: node.registry,
    agentReads: httpAgentReads(fetchFn),
    sellerCatalogs: httpSellerCatalogs(fetchFn),
    liveRun: config.scoutUrl === null ? null : httpLiveRunClient(config.scoutUrl, fetchFn),
    fetchEvidence: (url) => requestText(fetchFn, url, MAX_BUNDLE_CHARS),
    now: () => Date.now(),
    randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
