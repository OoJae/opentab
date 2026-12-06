/**
 * Meter's paid routes as MCP tools: tab-gate's `MCP_TOOLS` (`meterMcpToolsJson()`), served at
 * `POST /mcp` on Meter's public origin (the edge forwards it to tab-gate). Each tool calls one route
 * of {@link METER_PRICES} at that route's price; the free catalog stays a free HTTP route, and
 * `tools/list` is free. Argument schemas follow `params.ts`, which the paid API enforces again (a
 * refused argument is a 400, charged nothing).
 *
 * Every tool is priced, so none is annotated `readOnlyHint` or `idempotentHint` true: a host may
 * skip its approval for a read-only tool or retry an idempotent one freely, and each call or
 * retry spends from the buyer's tab. The tools change nothing at Meter (`destructiveHint` false).
 */
import { type PaidTool, PaidToolSchema } from '@opentab/mcp/wire';

const token = { type: 'string', pattern: '^(0|[1-9][0-9]{0,19})$', description: 'A CIS-8004 agent token id (u64 decimal).' };
const account = { type: 'string', maxLength: 64, description: 'A base58check Concordium account address.' };
const status = { type: 'string', enum: ['Active', 'Revoked'] };
const limit = { type: 'integer', minimum: 1, maximum: 500, description: 'Page size (default the index default).' };
const cursor = { type: 'string', maxLength: 512, description: 'The `next` cursor of a previous page.' };
const namespace = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9:._-]*$', description: 'A CIS-8 namespace, e.g. ccdtab:session-v1.' };

/** The hints of a paid read: it spends, so it is neither read-only nor idempotent for the host. */
const PAID_READ = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

/** Every paid route of Meter as a tool. Names are stable: buyers' hosts and records refer to them. */
export const METER_MCP_TOOLS: readonly PaidTool[] = Object.freeze(
  [
    {
      name: 'meter_list_agents',
      title: 'List registry agents',
      description: 'CIS-8004 agents on Concordium testnet, newest first, with cached badge results; filter by status or owner.',
      inputSchema: { type: 'object', properties: { status, owner: account, limit, cursor } },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/agents', query: ['status', 'owner', 'limit', 'cursor'] },
    },
    {
      name: 'meter_agent',
      title: 'Agent lookup',
      description:
        'One agent with its decoded CIS-8004 and CIS-2 history and its CIS-8 keys. When the index cannot answer, the current registry record alone (source "registry"), not charged.',
      inputSchema: { type: 'object', properties: { token }, required: ['token'] },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/agents/{token}' },
    },
    {
      name: 'meter_wallet_history',
      title: 'Agent wallet history',
      description: 'Every agentWallet the agent has had, with the transaction that set it.',
      inputSchema: { type: 'object', properties: { token }, required: ['token'] },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/agents/{token}/wallet-history' },
    },
    {
      name: 'meter_badge',
      title: 'Agent badge',
      description: "The agent's cached badge result: local recomputation from the chain and its card, and the last hosted check-badge.",
      inputSchema: { type: 'object', properties: { token }, required: ['token'] },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/agents/{token}/badge' },
    },
    {
      name: 'meter_list_keys',
      title: 'List CIS-8 keys',
      description: 'CIS-8 external keys by owner and namespace.',
      inputSchema: { type: 'object', properties: { owner: account, namespace, status, limit, cursor } },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/cis8/keys', query: ['owner', 'namespace', 'status', 'limit', 'cursor'] },
    },
    {
      name: 'meter_key',
      title: 'Key lookup',
      description: 'One exact CIS-8 ExternalKeyId: its owner and status.',
      inputSchema: {
        type: 'object',
        properties: {
          namespace,
          keyId: { type: 'string', pattern: '^(?:[0-9a-f]{2}){1,128}$', description: 'Lowercase hex of the key bytes.' },
          keyType: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$', description: 'Default ed25519.' },
        },
        required: ['namespace', 'keyId'],
      },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/cis8/keys/{namespace}/{keyId}', query: ['keyType'] },
    },
    {
      name: 'meter_check',
      title: 'Payment check',
      description:
        'Before paying an agent: ok only if it is Active, payTo is its current agentWallet (read on chain) and not its owner, its badge is valid and its owner is not flagged in the bureau; reasons otherwise.',
      inputSchema: { type: 'object', properties: { token, payTo: account }, required: ['token', 'payTo'] },
      annotations: PAID_READ,
      route: { method: 'GET', path: '/v1/check', query: ['token', 'payTo'] },
    },
    {
      name: 'meter_ask',
      title: 'Ask about registry data',
      description:
        'A question in plain language, turned into one of the reads above by a model and answered from the index. Refused or unanswerable questions, and registry-only agent records, are not charged.',
      inputSchema: {
        type: 'object',
        properties: { question: { type: 'string', minLength: 3, maxLength: 1000, description: 'At least one word.' } },
        required: ['question'],
      },
      annotations: PAID_READ,
      route: { method: 'POST', path: '/v1/ask', body: ['question'] },
    },
  ].map((t) => PaidToolSchema.parse(t)),
);

/** The MCP tool whose calls make a model call (the edge's per-buyer ask limit applies to it). */
export const ASK_TOOL = 'meter_ask';

/** {@link METER_MCP_TOOLS} as the JSON value of tab-gate's `MCP_TOOLS` variable. */
export function meterMcpToolsJson(): string {
  return JSON.stringify(METER_MCP_TOOLS);
}
