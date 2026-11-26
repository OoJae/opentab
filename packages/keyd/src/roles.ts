/**
 * Key roles and the methods each role may use. A key has exactly one role, fixed in its key file.
 */
import { ATTESTOR_KEY_NAMESPACE, SESSION_KEY_NAMESPACE } from '@opentab/codec';
import { KeydError } from './errors.js';

/**
 * - `buyer`: the buyer session key Ks (CIS-8 `ccdtab:session-v1`);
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
  resyncLane: ['buyer'],
};

/** The CIS-8 namespace a key of `role` is bound under (spec §1.2). */
export function namespaceForRole(role: KeyRole): string {
  return role === 'buyer' || role === 'seller' ? SESSION_KEY_NAMESPACE : ATTESTOR_KEY_NAMESPACE;
}

export function isKeyRole(value: unknown): value is KeyRole {
  return typeof value === 'string' && (KEY_ROLES as readonly string[]).includes(value);
}

/** Throws `role_forbidden` unless a key with `role` may call `method`. */
export function assertRoleAllowed(method: SigningMethod, role: KeyRole, keyName: string): void {
  if (!ROLE_METHODS[method].includes(role)) {
    throw new KeydError('role_forbidden', `key "${keyName}" has role ${role}, which may not call ${method}`);
  }
}
