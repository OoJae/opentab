/**
 * The hosted check-badge's verdict as `verify agents` uses it (hostedBadge.ts reads it). On its own
 * so that agents.ts, which also runs in the web app's pages (`opentab/browser`), names it without
 * importing the reader and @opentab/registry's main entry.
 */
export interface HostedBadgeVerdict {
  /** The URL asked. */
  readonly url: string;
  readonly badgeValid: boolean;
  /** SHA-256 of the card the service fetched (lowercase hex), when it says. */
  readonly cardSha256: string | null;
  /** The service's issues, as text. */
  readonly issues: readonly string[];
}

/**
 * The hosted check-badge never answered: every request failed in transit or with a 429 or 5xx, or
 * its verdict only said that the service could not read the chain. That says nothing about the
 * badge, and the service is a third party's, so `verify agents` reports the check "not checked"
 * rather than failing an agent whose other checks, from the chain and the card, passed.
 */
export class HostedUnavailableError extends Error {
  readonly unavailable = true;
}

/** Whether `err` says the hosted service never answered ({@link HostedUnavailableError}; duck-typed). */
export function hostedUnavailable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { unavailable?: unknown }).unavailable === true;
}
