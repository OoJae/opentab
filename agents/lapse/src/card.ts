/**
 * Lapse's A2A v1.0 card. Its name and description say STAGED, so registry readers and Scout's
 * report see that this agent is the team's demo defaulter. Every URL comes from `PUBLIC_BASE_URL`.
 */
import { A2A_JSONRPC_PATH, A2A_PROTOCOL_VERSION, BADGE_EXTENSION_URI, type BadgeParams, ccdTabExtension, encodeAgentCard } from '@opentab/agent-kit';
import type { ContractAddress } from '@opentab/codec';
import type { LapseAgent } from './staged.js';

export const STATUS_SKILL_ID = 'lapse-status';

export interface LapseCardInput {
  readonly agent: LapseAgent;
  readonly publicBaseUrl: string;
  readonly bureau: ContractAddress;
  readonly badge?: BadgeParams;
}

export function lapseCard(input: LapseCardInput): Uint8Array {
  const extensions: unknown[] = [ccdTabExtension({ bureau: input.bureau })];
  if (input.badge !== undefined) extensions.unshift({ uri: BADGE_EXTENSION_URI, description: 'Concordium badge', required: false, params: input.badge });
  return encodeAgentCard({
    name: `${input.agent} (STAGED)`,
    description:
      `STAGED demo agent run by the OpenTab team, not a real customer. ${input.agent} buys Meter data about its own badge on a ccd-tab/v1 tab ` +
      'and deliberately stops paying, so the demo can show a default proven on chain and the refusals that follow. Its owner is a team member; it cures later.',
    version: '0.1.0',
    provider: { organization: 'OpenTab (STAGED demo)', url: input.publicBaseUrl },
    supportedInterfaces: [{ url: `${input.publicBaseUrl}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    capabilities: { streaming: false, pushNotifications: false, extensions },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json'],
    skills: [
      {
        id: STATUS_SKILL_ID,
        name: 'STAGED drill status',
        description: 'Reports the STAGED drill state: the tab, the paid calls so far, whether the payment switch has tripped, and the cure transaction.',
        tags: ['staged', 'demo'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json'],
      },
    ],
  });
}
