/**
 * The lint rules. Deterministic validators decide pass or fail; a card passes when no rule of
 * severity `error` fails. Rule ids are stable API.
 */

export type Severity = 'error' | 'warn';

export const RULES = Object.freeze({
  'card.fetched': { severity: 'error', title: 'The card can be fetched from agent_uri (SSRF-safe fetch, at most 64 KiB).' },
  'card.size': { severity: 'error', title: 'The card is at most 64 KiB.' },
  'card.json': { severity: 'error', title: 'The card is a UTF-8 JSON object.' },
  'card.hash': { severity: 'error', title: 'SHA-256 of the card bytes equals the on-chain metadata_hash.' },
  'a2a.schema': { severity: 'error', title: 'A2A v1.0 AgentCard: required fields (name, description, supportedInterfaces, version, capabilities, defaultInputModes, defaultOutputModes, skills), types and size limits.' },
  'a2a.interfaces': { severity: 'error', title: 'At least one supportedInterfaces entry speaks A2A 1.x over JSONRPC, HTTP+JSON or GRPC.' },
  'a2a.legacy_fields': { severity: 'warn', title: 'No A2A v0.3 fields (url, preferredTransport, protocolVersion, additionalInterfaces, snake_case keys).' },
  'a2a.skills': { severity: 'warn', title: 'The card lists at least one skill.' },
  'url.valid': { severity: 'error', title: 'Every URL field is an absolute URL.' },
  'url.https': { severity: 'error', title: 'Every URL is https.' },
  'url.credentials': { severity: 'error', title: 'No URL carries a user name or password.' },
  'url.public_host': { severity: 'error', title: 'No URL names an IP address, a single-label host or a private name (localhost, .local, .internal, .lan, .home.arpa).' },
  'registry.agent': { severity: 'error', title: 'The agent exists in the CIS-8004 registry and is Active.' },
  'registry.agent_uri': { severity: 'error', title: 'The agent has an agent_uri: https on a public host, or a data: URI.' },
  'registry.wallet': { severity: 'warn', title: 'The registry agentWallet is set and is not the owner account.' },
  'badge.present': { severity: 'error', title: 'The card carries the Concordium badge.' },
  'badge.embedding': { severity: 'error', title: 'The badge is an entry of capabilities.extensions, not the legacy top-level block.' },
  'badge.well_formed': { severity: 'error', title: 'The badge block has tokenAddress, owner.account, agentWallet, contracts, verify and verification.' },
  'badge.token_address': { severity: 'error', title: 'tokenAddress names this agent in the testnet CIS-8004 registry.' },
  'badge.owner': { severity: 'error', title: 'owner.account is the on-chain owner (CAIP-10, testnet).' },
  'badge.contracts': { severity: 'error', title: 'contracts name the testnet CIS-8004 and CIS-8 registries.' },
  'badge.verify': { severity: 'error', title: 'The badge has its verify text and its verification block.' },
  'badge.verify_url': { severity: 'error', title: 'verification.verifyUrl is the hosted check-badge URL of this badge.' },
  'badge.agent_wallet': { severity: 'error', title: 'agentWallet is the registry agentWallet (CAIP-10, testnet).' },
  'ccdtab.params': { severity: 'error', title: 'A ccd-tab/v1 extension, when present, has binding, network, bureau, sessionKeyNamespace and assets.' },
  'card.signature': {
    severity: 'error',
    title:
      "A card that carries A2A signatures has one that verifies: a JWS (EdDSA) over its A2A members by the key its kid names in CIS-8, bound Active to the agent's owner. An unsigned card passes (A2A makes signatures optional).",
  },
} satisfies Record<string, { severity: Severity; title: string }>);

export type RuleId = keyof typeof RULES;
export const RULE_IDS = Object.keys(RULES) as RuleId[];

export type RuleStatus = 'pass' | 'fail' | 'skip';

export interface RuleResult {
  readonly id: RuleId;
  readonly status: RuleStatus;
  readonly severity: Severity;
  readonly message: string;
  /** JSON paths in the card the result concerns. */
  readonly paths?: readonly string[];
}

/** The free rule catalogue. */
export function ruleCatalogue(): { readonly id: RuleId; readonly severity: Severity; readonly title: string }[] {
  return RULE_IDS.map((id) => ({ id, severity: RULES[id].severity, title: RULES[id].title }));
}
