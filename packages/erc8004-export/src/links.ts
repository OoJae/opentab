/**
 * The cross-chain links, judged from facts read on both chains:
 *
 * - seller: the poster's EVM key is the seller agent's CIS-8004 `external_reference` (kind Cis8,
 *   the CIS-8 registry `<12801,0>`), the key is Active in CIS-8 and owned by the seller agent's
 *   owner, and the key's address is the poster;
 * - buyer: the buyer agent's `external_reference` is an EVM key Active in CIS-8 under the buyer's
 *   owner, and that key's address owns the buyer's ERC-8004 identity (`ownerOf` on Base).
 *
 * Only `eip155:84532` / `secp256k1-compressed` keys qualify. Comparisons are byte for byte on the
 * serialized `ExternalKeyId`, never by prefix or bare key (the displacement check of spec §3.4).
 */
import {
  type AgentView,
  accountAddressToBase58,
  BASE_SEPOLIA_CAIP2,
  contractAddressEqual,
  evmAddressEqual,
  evmAddressOfKeyId,
  type ExternalKeyId,
  externalKeyIdEqual,
  isKeyBoundTo,
  KEY_TYPE_SECP256K1_COMPRESSED,
  type Registration,
  TESTNET_CIS8,
} from '@opentab/codec';

export interface LinkVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  /** The EVM key the agent's external reference names, when it is one. */
  readonly key: ExternalKeyId | null;
  /** That key's EVM address. */
  readonly address: string | null;
}

/** The agent's external reference as an `eip155:84532` EVM key id, or why it is not one. */
export function evmReferenceOf(agent: AgentView | null): { key: ExternalKeyId; address: string } | string {
  if (agent === null) return 'the agent does not exist';
  const ref = agent.externalReference;
  if (ref === null) return 'the agent has no external_reference';
  if (ref.kind !== 'Cis8' || !contractAddressEqual(ref.contract, TESTNET_CIS8)) return 'the external_reference is not a Cis8 key in the CIS-8 registry <12801,0>';
  if (ref.key.namespace !== BASE_SEPOLIA_CAIP2 || ref.key.keyType !== KEY_TYPE_SECP256K1_COMPRESSED) {
    return `the external_reference is a ${ref.key.namespace} / ${ref.key.keyType} key, not ${BASE_SEPOLIA_CAIP2} / ${KEY_TYPE_SECP256K1_COMPRESSED}`;
  }
  try {
    return { key: ref.key, address: evmAddressOfKeyId(ref.key) };
  } catch (e) {
    return `the external_reference key is not a valid secp256k1 key: ${(e as Error).message}`;
  }
}

function keyBinding(agent: AgentView, key: ExternalKeyId, registration: Registration | null, who: string): string[] {
  const reasons: string[] = [];
  const owner = agent.ownerAccount;
  if (registration === null) reasons.push(`${who}'s EVM key is not registered in CIS-8`);
  else if (!isKeyBoundTo(registration, owner, key)) {
    if (registration.status !== 'Active') reasons.push(`${who}'s EVM key is ${registration.status} in CIS-8`);
    else if (!externalKeyIdEqual(registration.externalKey, key)) reasons.push(`CIS-8 returned another key id for ${who}'s EVM key`);
    else reasons.push(`${who}'s EVM key is bound to ${accountAddressToBase58(registration.owner)}, not the agent's owner ${accountAddressToBase58(owner)}`);
  }
  return reasons;
}

/** The seller link: `poster` is the seller agent's bound external reference. */
export function evaluateSellerLink(f: { seller: AgentView | null; registration: Registration | null; poster: string }): LinkVerdict {
  const ref = evmReferenceOf(f.seller);
  if (typeof ref === 'string') return { ok: false, reasons: [`seller: ${ref}`], key: null, address: null };
  const reasons: string[] = [];
  if (f.seller!.status !== 'Active') reasons.push(`the seller agent is ${f.seller!.status}`);
  reasons.push(...keyBinding(f.seller!, ref.key, f.registration, 'the seller'));
  if (!evmAddressEqual(ref.address, f.poster)) reasons.push(`the seller's external_reference is ${ref.address}, not the poster ${f.poster}`);
  return { ok: reasons.length === 0, reasons, key: ref.key, address: ref.address };
}

/** The buyer link: the buyer's bound EVM key owns its ERC-8004 identity. */
export function evaluateBuyerLink(f: { buyer: AgentView | null; registration: Registration | null; erc8004Owner: string | null; erc8004AgentId: bigint }): LinkVerdict {
  const ref = evmReferenceOf(f.buyer);
  if (typeof ref === 'string') return { ok: false, reasons: [`buyer: ${ref}`], key: null, address: null };
  const reasons = keyBinding(f.buyer!, ref.key, f.registration, 'the buyer');
  if (f.erc8004Owner === null) reasons.push(`ERC-8004 agent ${f.erc8004AgentId} does not exist on Base Sepolia`);
  else if (!evmAddressEqual(f.erc8004Owner, ref.address)) reasons.push(`ERC-8004 agent ${f.erc8004AgentId} is owned by ${f.erc8004Owner}, not the buyer's bound key ${ref.address}`);
  return { ok: reasons.length === 0, reasons, key: ref.key, address: ref.address };
}
