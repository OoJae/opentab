/**
 * The Concordium node the /verify page reads directly, over gRPC-web, for what the indexer does not
 * report: a transaction's reject code and rejected call, tab_bureau views at a block, the module an
 * instance ran in a block, and RegisterData payloads; and, for the /agents and /verify pages, CIS-8004 `agentOf` of OpenTab's
 * agents at the last finalized block. The reads are the verify kit's own (`opentab/browser`
 * NodeVerifyChain, the reads `opentab verify` makes over gRPC); only the transport differs. The SDK,
 * with its WebAssembly, loads on the first read, so other pages stay small.
 *
 * Before a registry read (`agentOf`), the node checks both registries' module refs and init names
 * against their pins (lib/moduleRefs.ts), as the CLI's registry reader does: a registry that was
 * upgraded fails every registry read with RegistryChangedError. A check that passed holds for
 * {@link REGISTRY_MODULE_CHECK_TTL_MS} (the CLI reader's default); a check that could not be read,
 * or found a changed registry, is made again on the next registry read. `instanceModule` reads any
 * instance's module (the verify page compares the bureau's with the verifiable build).
 * `nextAccountNonce` reads an account's next nonce (the verify page's live run shows Scout's wallet
 * before and after its paid calls).
 *
 * The public testnet node rate-limits (HTTP 429, which gRPC-web reports as RESOURCE_EXHAUSTED) and
 * has slow spells (UNAVAILABLE, DEADLINE_EXCEEDED). A read is asked again after such an error, at
 * most {@link NODE_READ_RETRY}.attempts times, with waits doubling from about 0.5 s to at most 4 s
 * (random within each range). An answer is never asked again: NOT_FOUND is an absent transaction.
 */
import type { ConcordiumGRPCClient } from '@concordium/web-sdk';
import type { AgentView, ContractAddress } from '@opentab/codec';
import type { NodeVerifyChain, ReadFn, VerifyChain, VerifyGrpc } from '@useopentab/cli/browser';
import { assertRegistryModules, type InstanceModule } from '../lib/moduleRefs.js';

export const NODE_READ_RETRY = { attempts: 6, baseDelayMs: 500, maxDelayMs: 4_000 } as const;
/** How long a passed registry module check holds (@opentab/registry's `moduleCheckTtlMs` default). */
export const REGISTRY_MODULE_CHECK_TTL_MS = 60_000;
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

/** The gRPC calls the page makes: the verify kit's, and an account's next nonce. */
export type NodeGrpc = VerifyGrpc & Pick<ConcordiumGRPCClient, 'getNextAccountNonce'>;

export interface NodeChainOptions {
  /** The gRPC client; by default a gRPC-web client for the node URL, created on the first read. */
  readonly client?: () => Promise<NodeGrpc>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  /** The clock the registry module check's lifetime is measured with (default Date.now). */
  readonly now?: () => number;
}

async function grpcWebClient(nodeUrl: string): Promise<NodeGrpc> {
  const { ConcordiumGRPCWebClient } = await import('@concordium/web-sdk');
  const { address, port } = nodeAddress(nodeUrl);
  return new ConcordiumGRPCWebClient(address, port, { timeout: NODE_CALL_TIMEOUT_MS });
}

/**
 * The node as the /agents and /verify pages read OpenTab's agents: CIS-8004 `agentOf` at one block,
 * the node's last finalized block, so every agent is read at the same block.
 */
export interface RegistryNode {
  /** The node's genesis block, hex (the page refuses a node that is not on testnet). */
  genesis(): Promise<string>;
  /** The node's last finalized block, hex. */
  lastFinalizedBlock(): Promise<string>;
  /**
   * CIS-8004 `agentOf` on the testnet registry at the end of `blockHash`, strictly parsed
   * (`NodeVerifyChain`), after both registries' module refs were checked against their pins.
   */
  registryAgent(tokenId: bigint, blockHash: string): Promise<AgentView | null>;
  /** The module and init name of a contract instance at the end of `blockHash` (default: the last finalized block). */
  instanceModule(contract: ContractAddress, blockHash?: string): Promise<InstanceModule>;
  /** The next nonce of an account (base58): the sequence number its next transaction must carry. */
  nextAccountNonce(address: string): Promise<bigint>;
}

interface LoadedNode {
  readonly chain: NodeVerifyChain;
  readonly lastFinalizedBlock: () => Promise<string>;
  readonly instanceModule: (contract: ContractAddress, blockHash?: string) => Promise<InstanceModule>;
  readonly nextAccountNonce: (address: string) => Promise<bigint>;
}

/** The node's reads, loaded (SDK and client) on the first read. */
function nodeLoader(nodeUrl: string, bureau: ContractAddress, opts: NodeChainOptions): () => Promise<LoadedNode> {
  const read = retryingRead(opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))), opts.random ?? Math.random);
  const makeClient = opts.client ?? (() => grpcWebClient(nodeUrl));
  let loaded: Promise<LoadedNode> | null = null;
  return () => {
    if (loaded === null) {
      const loading = Promise.all([import('@useopentab/cli/browser'), makeClient()]).then(([{ NodeVerifyChain }, client]) => ({
        chain: new NodeVerifyChain(client, bureau, read),
        lastFinalizedBlock: async () => {
          const status = await read('getConsensusStatus', () => client.getConsensusStatus());
          const { BlockHash } = await import('@concordium/web-sdk');
          return BlockHash.toHexString(status.lastFinalizedBlock);
        },
        instanceModule: async (contract: ContractAddress, blockHash?: string) => {
          const sdk = await import('@concordium/web-sdk');
          const info = await read(`getInstanceInfo <${contract.index},${contract.subindex}>`, () =>
            client.getInstanceInfo(sdk.ContractAddress.create(contract.index, contract.subindex), blockHash === undefined ? undefined : sdk.BlockHash.fromHexString(blockHash)),
          );
          return { moduleRef: sdk.ModuleReference.toHexString(info.sourceModule).toLowerCase(), name: sdk.InitName.toString(info.name) };
        },
        nextAccountNonce: async (address: string) => {
          const sdk = await import('@concordium/web-sdk');
          const next = await read(`getNextAccountNonce ${address}`, () => client.getNextAccountNonce(sdk.AccountAddress.fromBase58(address)));
          return next.nonce.value;
        },
      }));
      // A failed load (no network for the SDK chunk) is tried again on the next read.
      loading.catch(() => {
        if (loaded === loading) loaded = null;
      });
      loaded = loading;
    }
    return loaded;
  };
}

/**
 * The registries' module check at the last finalized block, before a registry read: one check at a
 * time, and a passed one holds for {@link REGISTRY_MODULE_CHECK_TTL_MS}, as the CLI's reader caches
 * it. A check that could not be read, or that found a changed registry, is made again on the next read.
 */
function registryModuleCheck(get: () => Promise<LoadedNode>, now: () => number): () => Promise<void> {
  let checked: Promise<void> | null = null;
  /** When the current check passed; null while it runs. */
  let passedAt: number | null = null;
  return () => {
    if (checked === null || (passedAt !== null && now() - passedAt >= REGISTRY_MODULE_CHECK_TTL_MS)) {
      const checking: Promise<void> = get()
        .then((n) => assertRegistryModules(n.instanceModule))
        .then(() => {
          if (checked === checking) passedAt = now();
        });
      checking.catch(() => {
        if (checked === checking) checked = null;
      });
      checked = checking;
      passedAt = null;
    }
    return checked;
  };
}

/** The verify kit's chain port over a loaded node. */
function chainPort(get: () => Promise<LoadedNode>, modules: () => Promise<void>): VerifyChain {
  return {
    genesis: async () => (await get()).chain.genesis(),
    transaction: async (hash) => (await get()).chain.transaction(hash),
    instanceBalance: async (contract, blockHash) => (await get()).chain.instanceBalance(contract, blockHash),
    bureauView: async (entrypoint, parameter, blockHash) => (await get()).chain.bureauView(entrypoint, parameter, blockHash),
    // The module a contract ran in a block: `verify demo`'s check that the bureau ran a pinned module.
    instanceModule: async (contract, blockHash) => (await (await get()).instanceModule(contract, blockHash)).moduleRef,
    registryAgent: async (tokenId, blockHash) => {
      await modules();
      return (await get()).chain.registryAgent(tokenId, blockHash);
    },
  };
}

/** The verify kit's chain port over the node at `nodeUrl`, for the bureau `bureau`. */
export function createNodeChain(nodeUrl: string, bureau: ContractAddress, opts: NodeChainOptions = {}): VerifyChain {
  const get = nodeLoader(nodeUrl, bureau, opts);
  return chainPort(get, registryModuleCheck(get, opts.now ?? Date.now));
}

/** Both ports over one node client: the verify kit's chain and the agents' registry reads. */
export function createNode(nodeUrl: string, bureau: ContractAddress, opts: NodeChainOptions = {}): { readonly chain: VerifyChain; readonly registry: RegistryNode } {
  const get = nodeLoader(nodeUrl, bureau, opts);
  const modules = registryModuleCheck(get, opts.now ?? Date.now);
  return {
    chain: chainPort(get, modules),
    registry: {
      genesis: async () => (await get()).chain.genesis(),
      lastFinalizedBlock: async () => (await get()).lastFinalizedBlock(),
      registryAgent: async (tokenId, blockHash) => {
        await modules();
        return (await get()).chain.registryAgent(tokenId, blockHash);
      },
      instanceModule: async (contract, blockHash) => (await get()).instanceModule(contract, blockHash),
      nextAccountNonce: async (address) => (await get()).nextAccountNonce(address),
    },
  };
}
