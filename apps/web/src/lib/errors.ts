/**
 * Plain-language descriptions of every error a page can meet. Service messages are untrusted text:
 * they are shown only as quoted detail, clipped, and React escapes them.
 */
import { bureauErrorName } from '@opentab/codec';
import { WalletError } from '../wallet/port.js';
import { PayloadError } from './base64url.js';
import { BundleError } from './bundle.js';
import { ConsentError } from './consent.js';
import { ApiError } from './http.js';
import { SponsoredTransactionMismatch } from './sponsored.js';

/** An error whose message is written for the person reading the page. */
export class UserFacingError extends Error {
  override readonly name = 'UserFacingError';
}

export interface ErrorDescription {
  readonly title: string;
  /** Extra detail, such as the service's code. */
  readonly detail: string | null;
}

/** Codes this app assigns itself; their messages carry nothing from the service. */
const LOCAL_CODES: ReadonlySet<string> = new Set(['network_error', 'timeout', 'bad_response', 'too_large']);

const API_TITLES: Readonly<Record<string, string>> = {
  network_error: 'The service could not be reached. Check your connection and try again.',
  timeout: 'The service did not answer in time. Try again.',
  bad_response: 'The service answered in an unexpected format, so the page stopped.',
  too_large: 'The service answer was too large, so the page stopped.',
  rate_limited: 'Too many requests from this browser. Wait a while and try again.',
  nonce_mismatch: 'Your account sent another transaction in the meantime. Try again to rebuild it.',
  insufficient_float: 'The sponsor cannot pay fees right now. Try again later.',
  owner_budget_exceeded: 'Today’s sponsored budget for your account is used up. Try again tomorrow.',
  global_cap_exceeded: 'Today’s sponsored budget is used up. Try again tomorrow.',
  chain_unavailable: 'The service cannot reach the Concordium node right now. Try again shortly.',
  presentation_rejected: 'The attestor’s verifier refused the proof from your wallet.',
  request_expired: 'The verification request expired. Start the proof again.',
  terms_expired: 'These terms expired before the attestor saw them. Start again.',
  agent_not_owned: 'The connected account does not own this agent on the registry.',
  initial_account: 'Initial accounts cannot open lines. Use an account created from your identity.',
  credential_not_active: 'Your identity credential is not active.',
  credential_not_on_owner:
    'The proof came from another account. In Browser Wallet’s proof prompt, choose the account connected on this page (the agent’s owner), then try again.',
  anchor_not_finalized: 'The proof’s anchors are still finalizing on chain. Try again in a minute.',
  issuer_not_allowed: 'Your identity provider is not accepted for this tier.',
  dry_run_failed: 'The bureau would reject this transaction, so nothing was sent.',
  sender_not_owner: 'Only the owner can send this transaction: connect the owner’s account.',
  line_not_found: 'The bureau has no such line.',
  not_found: 'Not found.',
};

/** Describes an error for display. */
export function describeError(e: unknown): ErrorDescription {
  if (e instanceof ApiError) {
    const bureau = e.details['bureauError'] ?? (e.details['rejectCode'] === undefined ? null : bureauErrorName(Number(e.details['rejectCode'])));
    const title = API_TITLES[e.code] ?? (e.status === 404 ? 'Not found.' : 'The service refused the request.');
    const fromService = !LOCAL_CODES.has(e.code) && !e.code.startsWith('http_') && e.message !== title;
    const detail = [e.code, bureau, fromService ? `“${e.message}”` : null].filter((x) => x !== null && x !== '').join(' · ');
    return { title, detail: detail === '' ? null : detail };
  }
  if (e instanceof WalletError) {
    const detail =
      e.code === 'not_installed'
        ? 'Install Concordium Browser Wallet, set it to testnet, then reload this page.'
        : e.code === 'failed' && e.walletMessage !== null
          ? `The wallet said: “${e.walletMessage}”`
          : null;
    return { title: e.message, detail };
  }
  if (e instanceof SponsoredTransactionMismatch) {
    return { title: 'The sponsor service prepared a transaction that differs from your request, so nothing was sent.', detail: e.reason };
  }
  if (e instanceof ConsentError) return { title: e.message, detail: e.code };
  if (e instanceof PayloadError || e instanceof BundleError || e instanceof UserFacingError) return { title: e.message, detail: null };
  return { title: 'Something went wrong.', detail: null };
}
