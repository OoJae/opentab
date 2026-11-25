/**
 * Meter's A2A v1.0 card and A2A skills.
 *
 * In production the card bytes come from onboarding (`CARDS_DIR`), because their hash is pinned
 * on chain together with the badge. {@link meterCard} builds an unbadged card from configuration
 * for local runs and tests; its skill ids match the registered card's.
 *
 * Over A2A the skills are free and deterministic: they answer with where and how to buy (the paid
 * HTTP routes on tabs), never with the paid data itself, and no A2A call reaches the model.
 */
import { type A2aSkill, A2A_JSONRPC_PATH, A2A_PROTOCOL_VERSION, type AgentCard, ccdTabExtension, encodeAgentCard } from '@opentab/agent-kit';
import { type Catalog, meterCatalog } from './prices.js';

export const METER_SKILLS = Object.freeze([
  { id: 'agent-history', name: 'Agent history', description: 'Decoded CIS-8004 and CIS-2 events of an agent.', tags: ['registry', 'data'] },
  { id: 'ask', name: 'Ask', description: 'A question about registry data, answered from a validated query over the index.', tags: ['registry', 'query'] },
]);

export interface MeterCardInput {
  /** The agent's public origin (from `PUBLIC_BASE_URL`). */
  readonly publicBaseUrl: string;
  /** The tab_bureau instance. */
  readonly bureau: { readonly index: bigint; readonly subindex: bigint };
}

/** An unbadged development card (canonical JCS bytes). */
export function meterCard(input: MeterCardInput): Uint8Array {
  const base = input.publicBaseUrl.replace(/\/+$/, '');
  const catalog = meterCatalog(base);
  const card: AgentCard = {
    name: 'Meter',
    description: 'Decoded Concordium Agent Registry data per call on OpenTab tabs: CIS-8004 histories, agentWallet history, CIS-8 key lookups and badge results.',
    supportedInterfaces: [{ url: `${base}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [ccdTabExtension({ bureau: input.bureau, termsUrl: catalog.termsUrl, handshakeUrl: catalog.handshakeUrl })],
    },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: METER_SKILLS.map((s) => ({ ...s, tags: [...s.tags] })),
  };
  return encodeAgentCard(card);
}

const SKILL_ROUTES: Readonly<Record<string, readonly string[]>> = {
  'agent-history': ['/v1/agents/:token', '/v1/agents/:token/wallet-history', '/v1/agents/:token/badge'],
  ask: ['/v1/ask'],
};

/** The A2A skills: each answers with how to buy it over HTTP. */
export function meterSkills(catalog: Catalog): A2aSkill[] {
  return METER_SKILLS.map((s) => ({
    id: s.id,
    accepts: ['text', 'data'],
    handle: () => {
      const routes = SKILL_ROUTES[s.id] ?? [];
      const endpoints = catalog.endpoints.filter((e) => routes.includes(e.path));
      return {
        parts: [
          {
            text: `${s.name} is sold over HTTP on OpenTab tabs at ${catalog.baseUrl}. Open a tab with the handshake at ${catalog.handshakeUrl}, then pay each call with a voucher; without a tab, a call takes one x402 exact payment of ${catalog.exact.priceMicroCcd} microCCD. The free catalog is at ${catalog.baseUrl}/v1/catalog.`,
          },
          { data: { skill: s.id, paid: true, baseUrl: catalog.baseUrl, termsUrl: catalog.termsUrl, handshakeUrl: catalog.handshakeUrl, exact: catalog.exact, endpoints }, mediaType: 'application/json' },
        ],
      };
    },
  }));
}
