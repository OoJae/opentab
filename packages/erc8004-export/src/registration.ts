/**
 * The buyer's ERC-8004 registration file (ERC-8004 §Agent URI, `registration-v1`), served as a
 * `data:application/json;base64,` URI of its JCS bytes, and linking back to the agent's CIS-8004
 * token: `registrations` lists both the ERC-8004 identity and `{agentId: 1492, agentRegistry:
 * "ccd:<genesis>:12802.0"}`, and `concordium` names the badge, the CIS-8 key and the bureau.
 *
 * No `image`: Scout serves none (a missing image is worse than none). The only service is the A2A
 * card Scout serves.
 */
import { agentCaip19, agentTokenAddress, encodeExternalKeyId, type ExternalKeyId, keccak256, TESTNET_CIS8004, toHex } from '@opentab/codec';
import { AGENT_REGISTRY_ID, BUREAU_ID, CCD_AGENT_REGISTRY_ID, CCD_NETWORK, CIS8_REF, CONSENT_KEY } from './constants.js';
import { jcsBytes, jsonDataUri, parseJcs, parseJsonDataUri } from './jcs.js';

export const REGISTRATION_TYPE = 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1';

export interface RegistrationInput {
  /** The ERC-8004 agent id (from the `Registered` event). */
  readonly agentId: bigint;
  /** The CIS-8004 token the identity links back to. */
  readonly ccdToken: bigint;
  readonly name: string;
  readonly description: string;
  /** The agent's A2A card URL. */
  readonly a2aCard: string;
  /** The EVM key that owns the ERC-8004 identity, bound in CIS-8 to the agent's owner. */
  readonly ownerKey: ExternalKeyId;
}

export interface BuiltRegistration {
  readonly file: Record<string, unknown>;
  readonly bytes: Uint8Array;
  readonly uri: string;
  readonly keccak256: string;
}

export function buildRegistrationFile(i: RegistrationInput): BuiltRegistration {
  if (i.agentId > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('agent id too large for a JSON number');
  const badgeId = agentTokenAddress(TESTNET_CIS8004, i.ccdToken);
  const file = {
    type: REGISTRATION_TYPE,
    name: i.name,
    description: i.description,
    services: [{ name: 'A2A', endpoint: i.a2aCard, version: '1.0' }],
    x402Support: true,
    active: true,
    registrations: [
      { agentId: Number(i.agentId), agentRegistry: AGENT_REGISTRY_ID },
      { agentId: Number(i.ccdToken), agentRegistry: CCD_AGENT_REGISTRY_ID },
    ],
    supportedTrust: ['reputation', 'concordium-id-backed', 'cis8-ownership-proof'],
    concordium: {
      badge: agentCaip19(CCD_NETWORK, TESTNET_CIS8004, i.ccdToken),
      verifyUrl: `https://agent-registry-mcp.concordium.com/v1/check-badge/${badgeId}?network=testnet`,
      cis8: { contract: `${CCD_NETWORK}:${CIS8_REF}`, keyId: toHex(encodeExternalKeyId(i.ownerKey)) },
      ccdTab: { bureau: BUREAU_ID, reputationExport: CONSENT_KEY },
    },
  };
  const bytes = jcsBytes(file);
  return { file, bytes, uri: jsonDataUri(bytes), keccak256: toHex(keccak256(bytes)) };
}

/** Scout's registration file. */
export const scoutRegistration = (agentId: bigint, ownerKey: ExternalKeyId): BuiltRegistration =>
  buildRegistrationFile({
    agentId,
    ccdToken: 1492n,
    name: 'Scout',
    description:
      "Due-diligence research agent on Concordium testnet. It pays sellers per call on OpenTab ccd-tab/v1 tabs. Registered in the Concordium Agent Registry as CIS-8004 token 1492; this ERC-8004 identity is owned by an EVM key bound in CIS-8 to that agent's owner.",
    a2aCard: 'https://scout.useopentab.com/.well-known/agent-card.json',
    ownerKey,
  });

/**
 * The `registrations` of a registration file behind a `data:` agent URI, or why it cannot be read
 * (only data: URIs are read here; an https URI would need a fetch).
 */
export function registrationsOf(uri: string): { agentId: number; agentRegistry: string }[] | string {
  let v: unknown;
  try {
    v = parseJcs(parseJsonDataUri(uri));
  } catch (e) {
    return `the agent URI is not a JCS data:application/json;base64 registration file (${(e as Error).message})`;
  }
  const o = v as { type?: unknown; registrations?: unknown };
  if (o.type !== REGISTRATION_TYPE) return 'the registration file has another type';
  if (!Array.isArray(o.registrations)) return 'the registration file has no registrations';
  return o.registrations.filter(
    (r): r is { agentId: number; agentRegistry: string } => r !== null && typeof r === 'object' && typeof (r as { agentId?: unknown }).agentId === 'number' && typeof (r as { agentRegistry?: unknown }).agentRegistry === 'string',
  );
}
