/**
 * The Bureau's A2A v1.0 Agent Card. Every URL comes from `PUBLIC_BASE_URL`. The Concordium badge
 * block is the one the registry's MCP `build_agent_badge` returned at registration (env
 * `BADGE_PARAMS`); until the agent is registered the card has no badge.
 */
import { A2A_JSONRPC_PATH, A2A_PROTOCOL_VERSION, BADGE_EXTENSION_URI, type BadgeParams, ccdTabExtension, encodeAgentCard } from '@opentab/agent-kit';
import type { ContractAddress } from '@opentab/codec';
import { SKILL_IDS } from './skills.js';

export interface BureauCardInput {
  /** https origin, without a trailing slash. */
  readonly publicBaseUrl: string;
  readonly bureau: ContractAddress;
  readonly badge?: BadgeParams;
  readonly version?: string;
}

/** The canonical card bytes (served content-addressed). */
export function bureauCard(input: BureauCardInput): Uint8Array {
  const extensions: unknown[] = [ccdTabExtension({ bureau: input.bureau })];
  if (input.badge !== undefined) extensions.unshift({ uri: BADGE_EXTENSION_URI, description: 'Concordium badge', required: false, params: input.badge });
  return encodeAgentCard({
    name: 'Bureau',
    description:
      'OpenTab bureau agent on Concordium testnet. Explains payment standing from on-chain bureau facts with deterministic templates, ' +
      'takes human-review requests (people decide every review), and builds DRP-1 complaint packs for claimant sellers. ' +
      'It holds no keys and moves no money.',
    version: input.version ?? '0.1.0',
    provider: { organization: 'OpenTab', url: input.publicBaseUrl },
    supportedInterfaces: [{ url: `${input.publicBaseUrl}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    capabilities: { streaming: false, pushNotifications: false, extensions },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: [
      {
        id: SKILL_IDS.explain,
        name: 'Explain payment standing',
        description:
          'Explains the payment standing of an owner account or verified subject key from bureau facts, with a deterministic template. ' +
          'Optionally adds a plain-language draft written by an AI model, labelled as a draft.',
        tags: ['standing', 'explanation'],
        examples: ['{"key":"<owner account>","draft":true}'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json', 'text/plain'],
      },
      {
        id: SKILL_IDS.review,
        name: 'Request a human review',
        description: 'Files a request for a human review of a standing record. A person decides; nothing changes until they do.',
        tags: ['standing', 'review'],
        examples: ['{"key":"<owner account>","reason":"The reported tab was settled before the report."}'],
        inputModes: ['application/json'],
        outputModes: ['application/json'],
      },
      {
        id: SKILL_IDS.drp,
        name: 'Build a DRP-1 complaint pack',
        description:
          'For a claimant seller only (request signed by its pinned session key): builds a DRP-1 complaint pack for a competent Authority ' +
          'from public chain data when unpaid defaults form a malpractice pattern across accounts. It is not a debt-collection tool.',
        tags: ['drp', 'complaint'],
        inputModes: ['application/json'],
        outputModes: ['application/json'],
      },
    ],
  });
}
