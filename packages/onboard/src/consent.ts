/**
 * The web consent URL for `openLine`: the one human step. The owner opens it in a browser, sees the
 * line terms, presents the eligibility proof and signs `openLine` in Browser Wallet.
 *
 * The web app (apps/web) serves the consent page at `/line/<buyer token>` and takes the proposed
 * terms as a `LineProposalV1` in the URL fragment (`#p=<base64url JSON>`, so they never reach a
 * server). The page reads the owner from the indexer (it must be the connected wallet account) and
 * the bureau from its own configuration, adds a nonce and a 30-minute expiry, and shows the terms
 * and their hash before any wallet prompt.
 *
 * The session key is an ed25519 key (32 bytes, `ccdtab:session-v1`) or a buyer's EVM key (33-byte
 * compressed secp256k1, spec §1.2), whose `eip155:<chain id>` namespace the proposal then carries as
 * `sessionKeyNamespace`. An ed25519 proposal names no namespace, so its link is unchanged.
 */
import { type ContractAddress, fromHex, isEip155Namespace, isSecp256k1PublicKey } from '@opentab/codec';
import { isAccountAddress } from '@opentab/registry';
import { normalizeBaseUrl } from './card.js';
import { OnboardError } from './errors.js';

/** Path of the consent page on the web app (`/line/<buyer token>`). */
export const CONSENT_PATH = '/line';

/** Line terms proposed when the caller names none (microCCD and milliseconds). */
export const DEFAULT_LINE_TERMS = Object.freeze({
  lineLimit: 100_000_000n,
  perSellerMax: 25_000_000n,
  maxCycleMs: 86_400_000n,
  validForMs: 30n * 86_400_000n,
});

export interface LineTermsProposal {
  /** Line limit, microCCD. */
  readonly lineLimit: bigint;
  /** Most one seller's tabs may hold, microCCD. */
  readonly perSellerMax: bigint;
  /** Longest settlement cycle a tab may use, ms. */
  readonly maxCycleMs: bigint;
  /** How long the line stays valid after the link is made, ms. */
  readonly validForMs: bigint;
}

export interface ConsentInput {
  readonly tokenId: bigint;
  /** Base58 owner account (checked here; the page reads it from the indexer). */
  readonly owner: string;
  /** Hex of the session public key bound in CIS-8: 32 bytes (ed25519) or 33 (an EVM key). */
  readonly sessionKeyHex: string;
  /** The `eip155:<chain id>` namespace of an EVM session key; absent for an ed25519 key. */
  readonly sessionKeyNamespace?: string;
  /** The tab_bureau the line is for (the page uses its configured bureau). */
  readonly bureau: ContractAddress;
  /** Proposed terms; default {@link DEFAULT_LINE_TERMS}. */
  readonly terms?: Partial<LineTermsProposal>;
}

const U64_MAX = (1n << 64n) - 1n;

/** The session key and namespace a proposal may carry, checked in plain words, the way the web app checks them. */
function sessionKeyProblem(hex: string, namespace: string | undefined): string | null {
  if (/^[0-9a-f]{64}$/.test(hex)) {
    return namespace === undefined ? null : 'an ed25519 session key (32 bytes) is bound under ccdtab:session-v1, so it takes no namespace';
  }
  if (!/^[0-9a-f]{66}$/.test(hex)) return 'the session key must be 32 bytes (ed25519) or 33 bytes (EVM) of lowercase hex';
  if (namespace === undefined) return 'a 33-byte EVM session key needs its eip155:<chain id> namespace';
  if (!isEip155Namespace(namespace)) return `the EVM session key namespace must be eip155:<chain id> (1 to 32 digits, no leading zero), not ${JSON.stringify(namespace)}`;
  if (!hex.startsWith('02') && !hex.startsWith('03')) return 'a 33-byte EVM session key must start with 02 or 03 (a compressed secp256k1 key)';
  if (!isSecp256k1PublicKey(fromHex(hex, 33))) return 'the EVM session key is not a point on the secp256k1 curve';
  return null;
}

/**
 * `<webBaseUrl>/line/<token>#p=<base64url LineProposalV1>`, with `validUntil = now + validForMs`.
 * `LineProposalV1` is `{ v: 1, sessionKey, lineLimit, perSellerMax, maxCycleMs, validUntil }`
 * (decimal strings), plus `sessionKeyNamespace` for an EVM key: the shape apps/web decodes strictly.
 */
export function consentUrl(webBaseUrl: string, c: ConsentInput, nowMs: number = Date.now()): string {
  if (!isAccountAddress(c.owner)) throw new OnboardError('invalid_input', 'owner is not an account address');
  const keyProblem = sessionKeyProblem(c.sessionKeyHex, c.sessionKeyNamespace);
  if (keyProblem !== null) throw new OnboardError('invalid_input', keyProblem);
  const t = { ...DEFAULT_LINE_TERMS, ...c.terms };
  for (const [name, v] of Object.entries(t)) {
    if (v <= 0n || v > U64_MAX) throw new OnboardError('invalid_input', `${name} must be a positive u64`);
  }
  if (t.perSellerMax > t.lineLimit) throw new OnboardError('invalid_input', 'perSellerMax cannot exceed lineLimit');
  const proposal = {
    v: 1,
    sessionKey: c.sessionKeyHex,
    ...(c.sessionKeyNamespace === undefined ? {} : { sessionKeyNamespace: c.sessionKeyNamespace }),
    lineLimit: t.lineLimit.toString(),
    perSellerMax: t.perSellerMax.toString(),
    maxCycleMs: t.maxCycleMs.toString(),
    validUntil: (BigInt(nowMs) + t.validForMs).toString(),
  };
  const fragment = Buffer.from(JSON.stringify(proposal), 'utf8').toString('base64url');
  return `${normalizeBaseUrl(webBaseUrl)}${CONSENT_PATH}/${c.tokenId}#p=${fragment}`;
}
