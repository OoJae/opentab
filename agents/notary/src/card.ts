/**
 * Notary's A2A v1.0 card and A2A skills.
 *
 * In production the card bytes come from onboarding (`CARDS_DIR`); {@link notaryCard} builds an
 * unbadged development card whose skill ids match the registered card's.
 *
 * Over A2A: `lint` is the free pass/fail lint (deterministic, no model); `repair` answers with how
 * to buy a repair over HTTP (x402 exact), never with a repair.
 */
import {
  A2A_ERROR,
  A2A_JSONRPC_PATH,
  A2A_PROTOCOL_VERSION,
  A2aError,
  type A2aSkill,
  type AgentCard,
  ccdTabExtension,
  encodeAgentCard,
} from '@opentab/agent-kit';
import { lintSubject } from './lint.js';
import { type Catalog, notaryCatalog } from './prices.js';
import { LintRequest, resolveSubject, type SubjectDeps } from './subject.js';

export const NOTARY_SKILLS = Object.freeze([
  { id: 'lint', name: 'Card lint', description: 'Pass/fail and detailed checks of an Agent Card and its badge.', tags: ['badge', 'a2a'] },
  { id: 'repair', name: 'Card repair', description: 'A repaired card and the setAgentURI payload for the owner to sign.', tags: ['badge', 'repair'] },
]);

export interface NotaryCardInput {
  readonly publicBaseUrl: string;
  readonly bureau: { readonly index: bigint; readonly subindex: bigint };
}

/** An unbadged development card (canonical JCS bytes). */
export function notaryCard(input: NotaryCardInput): Uint8Array {
  const base = input.publicBaseUrl.replace(/\/+$/, '');
  const catalog = notaryCatalog(base);
  const card: AgentCard = {
    name: 'Notary',
    description: 'Badge clinic: lints Agent Cards for the Concordium badge and A2A v1.0, and prepares repairs for the owner to review and sign.',
    supportedInterfaces: [{ url: `${base}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [ccdTabExtension({ bureau: input.bureau, termsUrl: catalog.termsUrl, handshakeUrl: catalog.handshakeUrl })],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: NOTARY_SKILLS.map((s) => ({ ...s, tags: [...s.tags] })),
  };
  return encodeAgentCard(card);
}

/** Admission for free routes that read the chain or fetch cards: at most `max` at once. */
export class Limiter {
  #active = 0;
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
  }

  /** Runs `fn` if a slot is free; null when all slots are taken. */
  async run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.#active >= this.#max) return null;
    this.#active++;
    try {
      return await fn();
    } finally {
      this.#active--;
    }
  }
}

/** The lint request in an A2A message: the first data part, else the text as a card. */
function lintRequestOf(data: readonly unknown[], text: string) {
  const fromData = data.length > 0 ? LintRequest.safeParse(data[0]) : null;
  if (fromData?.success === true) return fromData.data;
  const fromText = LintRequest.safeParse({ card: text.trim() });
  if (data.length === 0 && fromText.success) return fromText.data;
  throw new A2aError(A2A_ERROR.INVALID_PARAMS, 'send a data part { token } or { card }, or the card JSON as text');
}

export function notarySkills(catalog: Catalog, deps: SubjectDeps & { readonly limiter: Limiter }): A2aSkill[] {
  const repairEndpoint = catalog.endpoints.find((e) => e.path === '/v1/repair');
  return [
    {
      id: 'lint',
      accepts: ['text', 'data'],
      handle: async (req) => {
        const request = lintRequestOf(req.data, req.text);
        const report = await deps.limiter.run(async () => lintSubject(await resolveSubject(request, deps)));
        if (report === null) throw new A2aError(A2A_ERROR.INTERNAL_ERROR, 'busy; try again shortly');
        return {
          parts: [
            { text: report.pass ? 'The card passes the lint.' : `The card fails: ${report.failed.join(', ')}. The detailed lint is POST ${catalog.baseUrl}/v1/lint/bulk on a tab.` },
            { data: { pass: report.pass, mode: report.mode, failed: report.failed, warnings: report.warnings }, mediaType: 'application/json' },
          ],
        };
      },
    },
    {
      id: 'repair',
      accepts: ['text', 'data'],
      handle: () => ({
        parts: [
          { text: `Repairs are sold over HTTP: POST ${catalog.baseUrl}/v1/repair with { token, hostAt? }, paid with one x402 exact payment. Nothing is charged unless a repair is delivered.` },
          { data: { skill: 'repair', paid: true, endpoint: repairEndpoint, catalogUrl: `${catalog.baseUrl}/v1/catalog` }, mediaType: 'application/json' },
        ],
      }),
    },
  ];
}
