/**
 * Key roles and the methods each role may use. A key has exactly one role, fixed in its key file.
 * A key is ed25519, or, for the buyer role only, secp256k1 (an EVM buyer session key, spec §1.2),
 * which signs only the buyer's ccd-tab messages (spec §2.0).
 */
import { ATTESTOR_KEY_NAMESPACE, SESSION_KEY_NAMESPACE } from '@opentab/codec';
import { KeydError } from './errors.js';
import type { KeyType } from './keys/secret.js';

/**
 * - `buyer`: the buyer session key Ks (CIS-8 `ccdtab:session-v1` / ed25519, or `eip155:<chain id>` /
 *   secp256k1-compressed);
 * - `seller`: the seller session key Ks_seller (`ccdtab:session-v1`);
 * - `attestor`: the Bureau attestor key (`ccdtab:attestor-v1`);
 * - `ci-attestor`: the separate, flagged CI attestor key (`ccdtab:attestor-v1`), only for CI lines.
 */
export const KEY_ROLES = ['buyer', 'seller', 'attestor', 'ci-attestor'] as const;
export type KeyRole = (typeof KEY_ROLES)[number];

/** The typed signing methods (plus `resyncLane`). There is no generic sign-bytes method. */
export const SIGNING_METHODS = [
  'signHello',
  'signAccept',
  'signAgreement',
  'signVoucher',
  'signClose',
  'signReceipt',
  'signCloseAck',
  'signReport',
  'signAttestation',
  'signStatusRequest',
  'signDrpRequest',
  'signLimit',
  'signCard',
  'signAAuthRequest',
  'resyncLane',
] as const;
export type SigningMethod = (typeof SIGNING_METHODS)[number];

const ROLE_METHODS: Readonly<Record<SigningMethod, readonly KeyRole[]>> = {
  signHello: ['buyer'],
  signAccept: ['seller'],
  signAgreement: ['buyer', 'seller'],
  signVoucher: ['buyer'],
  signClose: ['buyer'],
  signReceipt: ['seller'],
  signCloseAck: ['seller'],
  signReport: ['seller'],
  signAttestation: ['attestor', 'ci-attestor'],
  signStatusRequest: ['buyer'],
  signDrpRequest: ['seller'],
  signLimit: ['seller'],
  // An agent's A2A card, by the CIS-8 key that agent's owner bound (card.ts checks which card).
  signCard: ['buyer', 'seller', 'attestor'],
  // An AAuth request (aauth.ts): the buyer session key presenting its agent token. Off by default.
  signAAuthRequest: ['buyer'],
  resyncLane: ['buyer'],
};

/**
 * The methods a secp256k1 key may call (spec §2.0): the hello, the agreement as the buyer, vouchers,
 * closes and status requests, and lane resyncs. It signs no agent card (spec §2.12) and no AAuth
 * request (AAuth signs with Ed25519).
 */
const SECP256K1_METHODS: ReadonlySet<SigningMethod> = new Set<SigningMethod>([
  'signHello',
  'signAgreement',
  'signVoucher',
  'signClose',
  'signStatusRequest',
  'resyncLane',
]);

/** The CIS-8 namespace an ed25519 key of `role` is bound under (spec §1.2). */
export function namespaceForRole(role: KeyRole): string {
  return role === 'buyer' || role === 'seller' ? SESSION_KEY_NAMESPACE : ATTESTOR_KEY_NAMESPACE;
}

export function isKeyRole(value: unknown): value is KeyRole {
  return typeof value === 'string' && (KEY_ROLES as readonly string[]).includes(value);
}

/** Throws `role_forbidden` unless a key of `role` may be of `keyType`: secp256k1 keys are buyer keys only. */
export function assertKeyTypeForRole(role: KeyRole, keyType: KeyType, keyName: string): void {
  if (keyType !== 'ed25519' && role !== 'buyer') {
    throw new KeydError('role_forbidden', `key "${keyName}" has role ${role}; only a buyer key may be ${keyType}`);
  }
}

/** Throws `key_type_unsupported` unless a key of `keyType` may call `method`. */
export function assertKeyTypeAllowed(method: SigningMethod, keyType: KeyType, keyName: string): void {
  if (keyType === 'secp256k1' && !SECP256K1_METHODS.has(method)) {
    throw new KeydError('key_type_unsupported', `key "${keyName}" is a secp256k1 key, which may not call ${method}`);
  }
}

/** Throws `role_forbidden` unless a key with `role` may call `method`. */
export function assertRoleAllowed(method: SigningMethod, role: KeyRole, keyName: string): void {
  if (!ROLE_METHODS[method].includes(role)) {
    throw new KeydError('role_forbidden', `key "${keyName}" has role ${role}, which may not call ${method}`);
  }
}
