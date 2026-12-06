/**
 * Whether a verified agent token belongs to the buyer of a tab: its key is the line's pinned
 * session key (the key every voucher on the tab is checked against), and its badge is the line's
 * buyer agent, owned by the line's owner.
 */
import {
  accountAddressFromBase58,
  bytesEqual,
  type ContractAddress,
  contractAddressEqual,
  type ExternalKeyId,
  KEY_TYPE_ED25519,
  parseCaip19,
  SESSION_KEY_NAMESPACE,
} from '@opentab/codec';
import type { AgentTokenClaims } from './verify.js';

/**
 * - `match`: the token's key is the line's session key, and its badge is the line's buyer agent
 *   with the line's owner;
 * - `key_only`: the key is the line's, but the token names no badge, or another badge or owner;
 * - `mismatch`: the token is for another key.
 */
export type TabBinding = 'match' | 'key_only' | 'mismatch';

/** What the line says about its buyer (`lineOf`). */
export interface LineBuyer {
  readonly buyerToken: bigint;
  /** The owner snapshot (32 bytes). */
  readonly owner: Uint8Array;
  readonly sessionKey: ExternalKeyId;
}

/** The registry a badge must be in: the network and the CIS-8004 instance the seller trusts. */
export interface BadgeRegistry {
  /** CAIP-2, e.g. `ccd:4221332d34e1694168c2a0c0b3fd0f27`. */
  readonly network: string;
  readonly cis8004: ContractAddress;
}

/** The badge token id the token's `concordium` claim names in `registry`, or null. */
export function claimedBadge(token: AgentTokenClaims, registry: BadgeRegistry): bigint | null {
  const c = token.concordium;
  if (c === null || c.network !== registry.network) return null;
  try {
    const { caip2, token: t } = parseCaip19(c.badge);
    if (caip2 !== registry.network || !contractAddressEqual(t.contract, registry.cis8004)) return null;
    return t.tokenId;
  } catch {
    return null;
  }
}

export function tabBinding(token: AgentTokenClaims, line: LineBuyer, registry: BadgeRegistry): TabBinding {
  const k = line.sessionKey;
  const keyMatch = k.namespace === SESSION_KEY_NAMESPACE && k.keyType === KEY_TYPE_ED25519 && bytesEqual(k.publicKey, token.publicKey);
  if (!keyMatch) return 'mismatch';
  const badge = claimedBadge(token, registry);
  let ownerMatch = false;
  try {
    ownerMatch = token.concordium !== null && bytesEqual(accountAddressFromBase58(token.concordium.owner), line.owner);
  } catch {
    ownerMatch = false;
  }
  return badge === line.buyerToken && ownerMatch ? 'match' : 'key_only';
}
