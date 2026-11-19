/**
 * Scout's own A2A v1.0 Agent Card: one JSON-RPC interface at `PUBLIC_BASE_URL/a2a/v1`, the
 * `readiness-report` skill, the Concordium badge block (owner, agentWallet, registry contracts and
 * the hosted verify URL, all derived from the token, owner and wallet) and the ccd-tab/v1
 * extension. The bytes are canonical, so their SHA-256 is what `setAgentURI` pins on chain.
 */
import { A2A_JSONRPC_PATH, A2A_PROTOCOL_VERSION, BADGE_EXTENSION_URI, ccdTabExtension, encodeAgentCard } from '@opentab/agent-kit';
import type { ContractAddress } from '@opentab/codec';
import { accountCaip10, agentBadge, CIS8, CIS8004, contractCaip, HOSTED_REST_BASE, TESTNET_CAIP2 } from '@opentab/registry';

export interface ScoutCardInput {
  /** https origin of the service, without a trailing slash. */
  readonly publicBaseUrl: string;
  readonly token: bigint;
  readonly owner: string;
  readonly wallet: string;
  readonly bureau: ContractAddress;
  readonly version?: string;
}

export const READINESS_SKILL_ID = 'readiness-report';

/** The canonical card bytes. @throws TypeError when the inputs make an invalid card. */
export function scoutCard(i: ScoutCardInput): Uint8Array {
  const badge = agentBadge(i.token);
  return encodeAgentCard({
    name: 'Scout',
    description:
      'A due-diligence buyer agent on Concordium testnet. It buys registry data with ccd-tab/v1 tabs and publishes the Counterparty Readiness Report: owner-level aggregates for every Active agent and readiness check counts.',
    version: i.version ?? '0.1.0',
    supportedInterfaces: [{ url: `${i.publicBaseUrl}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: BADGE_EXTENSION_URI,
          description: 'Concordium Agent Registry badge',
          required: false,
          params: {
            tokenAddress: `${TESTNET_CAIP2}/cis-2:${badge}`,
            owner: { account: accountCaip10(i.owner) },
            agentWallet: accountCaip10(i.wallet),
            contracts: { cis8004: contractCaip(CIS8004.address), cis8: contractCaip(CIS8.address) },
            verify: 'Recompute: read agentOf on the CIS-8004 registry, fetch agent_uri, compare its SHA-256 with metadata_hash, then check this block against the on-chain record.',
            verification: { verifyUrl: `${HOSTED_REST_BASE}/v1/check-badge/${badge}?network=testnet` },
          },
        },
        ccdTabExtension({ bureau: i.bureau }),
      ],
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/markdown', 'application/json'],
    skills: [
      {
        id: READINESS_SKILL_ID,
        name: 'Counterparty Readiness Report',
        description: 'Returns the latest public report: owner-level aggregates, readiness check counts and how Scout paid. Per-agent detail is private to each owner.',
        tags: ['concordium', 'agent-registry', 'readiness', 'x402'],
        examples: ['Send the latest readiness report.'],
        outputModes: ['text/markdown', 'application/json'],
      },
    ],
  });
}
