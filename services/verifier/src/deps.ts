/**
 * What the flows need: settings, ports, state and signers. `main.ts` wires the real ones; tests
 * wire fakes.
 */
import type { ContractAddress } from '@opentab/codec';
import type { AuditLog } from './audit.js';
import type { Logger } from './logger.js';
import type { Metrics } from './metrics.js';
import type { CiSettings } from './mode.js';
import type { PolicyConfig } from './policy.js';
import type { FixedWindowLimiter } from './rateLimit.js';
import type { ChainPort, VerificationServicePort } from './ports.js';
import type { AttestorSigner } from './signer.js';
import type { VerifierStore } from './store.js';
import type { SubjectKeyer } from './subjectKey.js';

export interface AttestorSettings {
  /** Testnet genesis hash (32 bytes). */
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  /** Base58 address of the anchor account that sends every CCDVRA and CCDVAA. */
  readonly anchorAccount: string;
  readonly policy: PolicyConfig;
  /** How long a verification request stays usable for verify and attest. */
  readonly requestTtlMs: number;
  /** Upper bound on an attestation's `valid_until` (it is also capped at the terms' expiry). */
  readonly attestationTtlMs: number;
  /** Verify attempts per verification request (each success anchors a VAA). */
  readonly maxVerifyAttempts: number;
  readonly ci: CiSettings;
}

export interface Signers {
  readonly production: AttestorSigner;
  /** The flagged CI attestor; null when CI attestation is disabled. */
  readonly ci: AttestorSigner | null;
}

export interface VerifierDeps {
  readonly settings: AttestorSettings;
  readonly chain: ChainPort;
  readonly cvs: VerificationServicePort;
  readonly store: VerifierStore;
  readonly audit: AuditLog;
  readonly signers: Signers;
  readonly subjectKeys: SubjectKeyer;
  readonly now: () => number;
  readonly logger: Logger;
  readonly metrics: Metrics;
  /** VRA transactions with a verify call in flight, so one request never anchors two VAAs at once. */
  readonly inFlight: Set<string>;
  /** Daily cap on calls that make the service anchor (each anchor spends CCD from the anchor account). */
  readonly anchorBudget: FixedWindowLimiter;
}
