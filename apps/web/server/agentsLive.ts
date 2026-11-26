/**
 * The live reads behind `GET /agents.json` (agents.ts): the CLI's `verify agents` reads
 * (`@useopentab/cli/agents`) against the node of `NODE_URL` over TLS gRPC (the public testnet node
 * answers gRPC and gRPC-web on the same port), the SSRF-safe card fetch and the hosted check-badge,
 * for OpenTab's agents as docs/deployments/testnet.json lists them. server.ts imports this module,
 * so tests of the server never reach the network.
 */
import { createTestnetGrpcClient, fetchCard, hostedCheckBadge, listedAgents, NodeAgentRegistry } from '@useopentab/cli/agents';
import { AGENT_READS_FORMAT, type AgentReads } from '../src/lib/agentReads.js';
import { type AgentReadPorts, cachedAgentReads, readAgents, refreshLogFields } from './agents.js';
import type { Logger } from './log.js';

/** Per-call gRPC deadline; each read is also bounded by the refresh's deadline. */
const NODE_CALL_TIMEOUT_MS = 15_000;

/** The node's host and port for a TLS gRPC client, from its https origin (`NODE_URL`). */
export function grpcTarget(nodeUrl: string): { readonly host: string; readonly port: number } {
  const url = new URL(nodeUrl);
  if (url.protocol !== 'https:') throw new Error('the server reads the node over TLS gRPC: NODE_URL must be https');
  return { host: url.hostname, port: url.port === '' ? 443 : Number(url.port) };
}

/**
 * `GET /agents.json`'s source: live reads behind the cache. The gRPC client is made on first use.
 * A node URL that is not https (a local gRPC-web proxy) gets an answer that says so, not a failed start.
 */
export function liveAgentReads(nodeUrl: string, logger: Logger, now: () => number = Date.now): () => Promise<AgentReads> {
  let target: ReturnType<typeof grpcTarget>;
  try {
    target = grpcTarget(nodeUrl);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return async () => ({ format: AGENT_READS_FORMAT, network: 'testnet', readAt: new Date(now()).toISOString(), error, agents: [] });
  }
  let client: ReturnType<typeof createTestnetGrpcClient> | null = null;
  const node = (): ReturnType<typeof createTestnetGrpcClient> => (client ??= createTestnetGrpcClient({ ...target, timeoutMs: NODE_CALL_TIMEOUT_MS }));
  const ports: AgentReadPorts = {
    registry: (deadlineAt) => new NodeAgentRegistry(node(), { retry: { now, deadlineAt } }),
    fetchCard: (url, deadlineAt) => fetchCard(url, { now, deadlineAt }),
    checkBadge: (tokenId, deadlineAt) => hostedCheckBadge(fetch, tokenId, { now, deadlineAt }),
  };
  const agents = listedAgents();
  return cachedAgentReads(() => readAgents(ports, agents, { now }), {
    now,
    onRefresh: (reads, ms) => logger.info('agent_reads', refreshLogFields(reads, ms)),
  });
}
