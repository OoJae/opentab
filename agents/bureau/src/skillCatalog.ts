/**
 * The Bureau's A2A skills as its Agent Card declares them. Dependency-free, so that the Bureau's own
 * card (card.ts) and the card scripts/testnet/register-agents.ts registers on chain are built from
 * the same list: agent-kit refuses to serve a skill its card does not declare.
 */

export const SKILL_IDS = Object.freeze({ explain: 'explain-standing', review: 'review-request', drp: 'drp-build' } as const);

export interface CatalogSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly examples?: readonly string[];
  readonly inputModes: readonly string[];
  readonly outputModes: readonly string[];
}

export const BUREAU_SKILLS: readonly CatalogSkill[] = Object.freeze([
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
]);

/** Fresh, mutable copies of `skills`, in the shape card builders take. */
export function cardSkills(skills: readonly CatalogSkill[]): {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes: string[];
  outputModes: string[];
}[] {
  return skills.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    tags: [...s.tags],
    ...(s.examples === undefined ? {} : { examples: [...s.examples] }),
    inputModes: [...s.inputModes],
    outputModes: [...s.outputModes],
  }));
}
