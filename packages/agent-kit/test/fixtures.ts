import { type A2aSkill, ccdTabExtension, encodeAgentCard } from '../src/index.js';

export const BASE = 'https://meter.opentab.example';

/** A valid A2A v1.0 card object (no badge yet), with the ccd-tab/v1 extension. */
export function cardObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Meter',
    description: 'Decoded Agent Registry data for other agents.',
    version: '0.1.0',
    supportedInterfaces: [{ url: `${BASE}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        ccdTabExtension({
          bureau: { index: 13064n, subindex: 0n },
          termsUrl: `${BASE}/.well-known/ccd-tab/terms`,
          handshakeUrl: `${BASE}/.well-known/ccd-tab/handshake`,
        }),
      ],
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      { id: 'registry.lookup', name: 'Registry lookup', description: 'Looks up an agent by token id.', tags: ['registry'] },
      { id: 'registry.explain', name: 'Explain', description: 'Explains a badge result.', tags: [] },
    ],
    ...overrides,
  };
}

export function cardBytes(overrides: Record<string, unknown> = {}): Uint8Array {
  return encodeAgentCard(cardObject(overrides));
}

/** A skill that echoes what it received. */
export function echoSkill(id = 'registry.lookup', extra: Partial<A2aSkill> = {}): A2aSkill {
  return {
    id,
    handle: (req) => ({ parts: [{ text: `echo:${req.text}` }, { data: { skill: req.skillId, data: req.data } }] }),
    ...extra,
  };
}
