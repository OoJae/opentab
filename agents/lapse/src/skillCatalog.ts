/**
 * Lapse's A2A skills as its Agent Card declares them (both STAGED agents). Dependency-free, so that
 * Lapse's own card (card.ts) and the cards scripts/testnet/register-agents.ts registers on chain are
 * built from the same list: agent-kit refuses to serve a skill its card does not declare.
 */

export const STATUS_SKILL_ID = 'lapse-status';

export interface CatalogSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly inputModes: readonly string[];
  readonly outputModes: readonly string[];
}

export const LAPSE_SKILLS: readonly CatalogSkill[] = Object.freeze([
  {
    id: STATUS_SKILL_ID,
    name: 'STAGED drill status',
    description: 'Reports the STAGED drill state: the tab, the paid calls so far, whether the payment switch has tripped, and the cure transaction.',
    tags: ['staged', 'demo'],
    inputModes: ['application/json', 'text/plain'],
    outputModes: ['application/json'],
  },
]);

/** Fresh, mutable copies of `skills`, in the shape card builders take. */
export function cardSkills(skills: readonly CatalogSkill[]): { id: string; name: string; description: string; tags: string[]; inputModes: string[]; outputModes: string[] }[] {
  return skills.map((s) => ({ id: s.id, name: s.name, description: s.description, tags: [...s.tags], inputModes: [...s.inputModes], outputModes: [...s.outputModes] }));
}
