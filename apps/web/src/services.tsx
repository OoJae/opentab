/**
 * The ports every page uses, provided once at the root. Production wiring is createServices();
 * tests pass fakes.
 */
import { contractAddress } from '@opentab/codec';
import type { VerifyChain } from '@useopentab/cli/browser';
import { createContext, type ReactNode, useContext } from 'react';
import { type FacilitatorClient, httpFacilitatorClient } from './api/facilitator.js';
import { httpIndexerClient, type IndexerClient } from './api/indexer.js';
import { createNodeChain } from './api/node.js';
import { httpVerifierClient, type VerifierClient } from './api/verifier.js';
import { requestText } from './lib/http.js';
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
   */
  readonly node: VerifyChain;
  /** Fetches the published evidence bundle as text. */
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
  return {
    config,
    indexer: httpIndexerClient(config.indexerUrl, fetchFn),
    verifier: httpVerifierClient(config.verifierUrl, fetchFn),
    facilitator: httpFacilitatorClient(config.facilitatorUrl, fetchFn),
    wallet: createBrowserWallet(),
    node: createNodeChain(config.nodeUrl, contractAddress(BigInt(config.bureauIndex), 0n)),
    fetchEvidence: (url) => requestText(fetchFn, url),
    now: () => Date.now(),
    randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
