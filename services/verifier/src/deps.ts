/**
 * What the flows need: settings, ports, state and signers. `main.ts` wires the real ones; tests
 * wire fakes.
 */
import type { ContractAddress } from '@opentab/codec';
import type { AuditLog } from './audit.js';
import type { Logger } from './logger.js';
import type { Metrics } from './metrics.js';
import type { CiSettings } from './mode.js';
import type { PolicyConfig, TierNumber } from './policy.js';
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
  /**
   * The tiers this attestor offers. A tier the policy defines but this list leaves out is refused
   * (`tier_not_offered`) at create, verify and attest. Hosted: T0 only.
   */
  readonly offeredTiers: readonly TierNumber[];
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
  /**
   * Owners with a verification request anchored today (a limit of 1 a day per owner), and how many
   * anchors of {@link anchorBudget} are kept for owners not in it: requests for any other owner stop
   * at the budget less that, so junk requests cannot use up every owner's first request of the day.
   */
  readonly newOwnerAnchors: { readonly reserved: number; readonly owners: FixedWindowLimiter };
  /**
   * Verification requests per owner account and per line terms from one client (hourly), taken
   * once the request passed its own checks and before it anchors. They are keyed on the client as
   * well because the terms are unsigned: a quota anyone could spend for an owner would let anyone
   * lock that owner out.
   */
  readonly createQuotas: { readonly perOwner: FixedWindowLimiter; readonly perTerms: FixedWindowLimiter };
  /** Waits `ms` (a timer in production; tests resolve at once): `checkOwnership` waits before its second read. */
  readonly sleep: (ms: number) => Promise<void>;
}
