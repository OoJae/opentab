/**
 * The Concordium node the /verify page reads directly, over gRPC-web, for what the indexer does not
 * report: a transaction's reject code and rejected call, tab_bureau views at a block, and
 * RegisterData payloads. The reads are the verify kit's own (`opentab/browser` NodeVerifyChain, the
 * reads `opentab verify` makes over gRPC); only the transport differs. The SDK, with its
 * WebAssembly, loads on the first read, so other pages stay small.
 *
 * The public testnet node rate-limits (HTTP 429, which gRPC-web reports as RESOURCE_EXHAUSTED) and
 * has slow spells (UNAVAILABLE, DEADLINE_EXCEEDED). A read is asked again after such an error, at
 * most {@link NODE_READ_RETRY}.attempts times, with waits doubling from about 0.5 s to at most 4 s
 * (random within each range). An answer is never asked again: NOT_FOUND is an absent transaction.
 */
import type { ContractAddress } from '@opentab/codec';
import type { ReadFn, VerifyChain, VerifyGrpc } from '@useopentab/cli/browser';

export const NODE_READ_RETRY = { attempts: 6, baseDelayMs: 500, maxDelayMs: 4_000 } as const;
/** Deadline of each gRPC-web call. */
export const NODE_CALL_TIMEOUT_MS = 20_000;

const TRANSIENT_CODES: ReadonlySet<string> = new Set(['RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED']);
/** How browsers word a request that got no answer at all (gRPC-web reports it as INTERNAL). */
const NO_ANSWER = /failed to fetch|networkerror|network error|load failed|fetch failed/i;

/** True for a node error worth asking again: a rate limit, a slow spell or no answer at all. */
export function isTransientNodeError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code !== 'string') return false;
  return TRANSIENT_CODES.has(code) || (code === 'INTERNAL' && NO_ANSWER.test(e.message));
}

/** A read that kept failing with transient errors. */
export class NodeReadError extends Error {
  override readonly name = 'NodeReadError';
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Asks a read again after a transient error, as described above. */
export function retryingRead(sleep: (ms: number) => Promise<void>, random: () => number): ReadFn {
  return async <T>(label: string, read: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (e) {
        if (!isTransientNodeError(e)) throw e;
        if (attempt >= NODE_READ_RETRY.attempts) throw new NodeReadError(`${label}: gave up after ${attempt} attempts; last error: ${messageOf(e)}`);
        const ceiling = Math.min(NODE_READ_RETRY.maxDelayMs, NODE_READ_RETRY.baseDelayMs * 2 ** (attempt - 1));
        await sleep(ceiling / 2 + (random() * ceiling) / 2);
      }
    }
  };
}

/** The address and port a gRPC-web client takes, from the node URL's origin. */
export function nodeAddress(nodeUrl: string): { readonly address: string; readonly port: number } {
  const url = new URL(nodeUrl);
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  return { address: `${url.protocol}//${url.hostname}`, port };
}

export interface NodeChainOptions {
  /** The gRPC client; by default a gRPC-web client for the node URL, created on the first read. */
  readonly client?: () => Promise<VerifyGrpc>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

async function grpcWebClient(nodeUrl: string): Promise<VerifyGrpc> {
  const { ConcordiumGRPCWebClient } = await import('@concordium/web-sdk');
  const { address, port } = nodeAddress(nodeUrl);
  return new ConcordiumGRPCWebClient(address, port, { timeout: NODE_CALL_TIMEOUT_MS });
}

/** The verify kit's chain port over the node at `nodeUrl`, for the bureau `bureau`. */
export function createNodeChain(nodeUrl: string, bureau: ContractAddress, opts: NodeChainOptions = {}): VerifyChain {
  const read = retryingRead(opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))), opts.random ?? Math.random);
  const makeClient = opts.client ?? (() => grpcWebClient(nodeUrl));
  let chain: Promise<VerifyChain> | null = null;
  const get = (): Promise<VerifyChain> => {
    if (chain === null) {
      const loading = Promise.all([import('@useopentab/cli/browser'), makeClient()]).then(([{ NodeVerifyChain }, client]) => new NodeVerifyChain(client, bureau, read));
      // A failed load (no network for the SDK chunk) is tried again on the next read.
      loading.catch(() => {
        if (chain === loading) chain = null;
      });
      chain = loading;
    }
    return chain;
  };
  return {
    genesis: async () => (await get()).genesis(),
    transaction: async (hash) => (await get()).transaction(hash),
    instanceBalance: async (contract, blockHash) => (await get()).instanceBalance(contract, blockHash),
    bureauView: async (entrypoint, parameter, blockHash) => (await get()).bureauView(entrypoint, parameter, blockHash),
    // NodeVerifyChain always reads the registry; the port marks it optional for other chains.
    registryAgent: async (tokenId, blockHash) => {
      const c = await get();
      if (c.registryAgent === undefined) throw new Error('this node client reads no CIS-8004 registry');
      return c.registryAgent(tokenId, blockHash);
    },
  };
}
