/**
 * The names of the agents OpenTab's deployment files list: its own (docs/deployments/testnet.json,
 * whose names mark the STAGED ones) and the nightly CI run's (docs/deployments/testnet-ci.json).
 * Any other agent's name is in its card on another origin, which these pages do not read, so it is
 * shown by its token alone.
 */
import deployment from '../../../../docs/deployments/testnet.json' with { type: 'json' };
import ciDeployment from '../../../../docs/deployments/testnet-ci.json' with { type: 'json' };

export interface KnownAgent {
  readonly name: string;
  /** One of the nightly CI run's agents (docs/deployments/testnet-ci.json). */
  readonly ci: boolean;
}

const KNOWN: ReadonlyMap<string, KnownAgent> = new Map<string, KnownAgent>([
  ...deployment.agents.map((a): [string, KnownAgent] => [a.tokenId, { name: a.name, ci: false }]),
  ...[...ciDeployment.sellers, ...ciDeployment.buyers].map((a): [string, KnownAgent] => [a.tokenId, { name: a.name, ci: true }]),
]);

/** The agent the deployment files name with this token, or null. */
export function knownAgent(token: string): KnownAgent | null {
  return KNOWN.get(token) ?? null;
}

/** `Meter (agent 1494)`, or `agent 1494` for an agent the deployment files do not name. */
export function agentText(token: string): string {
  const known = knownAgent(token);
  return known === null ? `agent ${token}` : `${known.name} (agent ${token})`;
}
