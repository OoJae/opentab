/**
 * Choosing the attestor key: the production key or the flagged CI key.
 *
 * The two never overlap. A request that presents `Authorization: Bearer <token>` with the CI
 * token is a CI request: its owner must be on the CI owner list and it is signed with the CI key.
 * Every other request is a production request, and the production key refuses CI owners. So CI
 * lines always carry the flagged key (excluded from metrics) and the production key never signs
 * one. A wrong or unexpected token is refused rather than falling back to production.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { VerifierError } from './errors.js';

export type SigningMode = 'production' | 'ci';

export interface CiSettings {
  /** SHA-256 of the CI bearer token; null disables CI requests. */
  readonly tokenSha256: Uint8Array | null;
  /** Base58 owner accounts of the CI identity. */
  readonly owners: ReadonlySet<string>;
}

export function resolveMode(authorization: string | undefined, owner: string, ci: CiSettings, ciSignerAvailable: boolean): SigningMode {
  if (authorization === undefined) {
    if (ci.owners.has(owner)) throw new VerifierError('ci_owner', 403, 'this owner is a CI account; CI lines need the CI credential');
    return 'production';
  }
  const m = /^Bearer ([\x21-\x7e]{16,256})$/.exec(authorization);
  if (ci.tokenSha256 === null || !ciSignerAvailable) throw new VerifierError('ci_disabled', 403, 'CI attestation is not enabled');
  const presented = m?.[1] === undefined ? null : createHash('sha256').update(m[1]).digest();
  if (presented === null || !timingSafeEqual(presented, ci.tokenSha256)) {
    throw new VerifierError('unauthorized', 401, 'invalid CI credential');
  }
  if (!ci.owners.has(owner)) throw new VerifierError('not_ci_owner', 403, 'the CI key only signs lines of CI owner accounts');
  return 'ci';
}
