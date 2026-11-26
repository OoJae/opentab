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
