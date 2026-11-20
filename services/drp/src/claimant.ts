/**
 * The claimant seller's side of the DRP-1 route: builds the case body, has the seller's session key
 * sign a {@link DrpRequestV1} over it, posts it to the Bureau's `POST /v1/drp/packs`, and checks the
 * answer before anyone relies on it.
 *
 * The signer is a port with keyd's shape: `KeydClient.seller(name)` (packages/keyd) signs
 * `DrpRequestV1` with `signDrpRequest`, for seller keys only, so the key never leaves keyd. The body
 * is the RFC 8785 bytes of the case, and `body_hash` binds the signature to exactly those bytes; each
 * request carries a fresh random nonce, because the route accepts a nonce once.
 *
 * A pack is accepted only when it verifies against the key it came with (every value against the
 * root, `verify.ts`), answers this case (`caseHash`) for this claimant, and its `anchored` flag
 * matches its anchor transaction.
 */
import { randomBytes } from 'node:crypto';
import { type ContractAddress, fromHex, jcs, sha256, testnetGenesis } from '@opentab/codec';
import { type DrpCase, parseCase } from './case.js';
import { PACK_KEY_LENGTH } from './constants.js';
import { DrpError } from './errors.js';
import type { DrpPack } from './pack.js';
import { DRP_AUTH_HEADER, DRP_NONCE_LENGTH, type DrpRequestV1, encodeDrpAuthHeader, encodeDrpRequestV1 } from './request.js';
import { verifyPack } from './verify.js';

/** Signs a claimant's DrpRequestV1 with its seller session key (keyd's `KeydSellerSigner` fits). */
export interface DrpClaimantSigner {
  signDrpRequest(request: DrpRequestV1): Promise<Uint8Array>;
}

/**
 * Why a pack request did not yield a usable pack. `code` is the route's own error code when it
 * refused (`unauthorized`, `replayed`, `no_malpractice_pattern`, ...; `status` is its HTTP status),
 * or one of `invalid_case` (nothing was signed or sent), `route_unreachable`, `invalid_response`,
 * `invalid_pack` (the answer does not verify, or answers another case or claimant).
 */
export class DrpClaimantError extends Error {
  override readonly name = 'DrpClaimantError';
  readonly code: string;
  readonly status: number | null;

  constructor(code: string, status: number | null, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.code = code;
    this.status = status;
  }
}

export interface RequestDrpPackOptions {
  /** The route, e.g. `https://bureau.<domain>/v1/drp/packs`. */
  readonly url: string;
  readonly case: DrpCase;
  readonly signer: DrpClaimantSigner;
  readonly bureau: ContractAddress;
  /** Default: testnet. */
  readonly genesis?: Uint8Array;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** How long to wait for the pack (it is built from chain reads and may be anchored). Default 180 s. */
  readonly timeoutMs?: number;
}

export interface ClaimantPack {
  readonly pack: DrpPack;
  /** The pack key, lowercase hex: keep it with the pack; without it nobody can check the root. */
  readonly key: string;
  readonly root: string;
  /** Whether the route anchored the root (then `pack.integrity.anchor.txHash` is set). */
  readonly anchored: boolean;
  /** RFC 8785 bytes of the pack, as received and checked. */
  readonly bytes: Uint8Array;
  /** The DrpRequestV1 the request carried. */
  readonly request: DrpRequestV1;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Requests and checks a DRP-1 pack for `o.case`. Throws {@link DrpClaimantError}. */
export async function requestDrpPack(o: RequestDrpPackOptions): Promise<ClaimantPack> {
  let normalized;
  try {
    normalized = parseCase(o.case);
  } catch (e) {
    if (e instanceof DrpError) throw new DrpClaimantError(e.code, null, e.message, { cause: e });
    throw e;
  }
  const body = jcs(o.case);
  const request: DrpRequestV1 = {
    genesis: o.genesis ?? testnetGenesis(),
    bureau: o.bureau,
    sellerToken: normalized.claimantSellerToken,
    bodyHash: sha256(body),
    nonce: new Uint8Array(randomBytes(DRP_NONCE_LENGTH)),
    issuedAt: BigInt((o.now ?? Date.now)()),
  };
  const signature = await o.signer.signDrpRequest(request);
  const header = encodeDrpAuthHeader(encodeDrpRequestV1(request), signature);

  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(o.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', [DRP_AUTH_HEADER]: header },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(o.timeoutMs ?? 180_000),
    });
  } catch (e) {
    throw new DrpClaimantError('route_unreachable', null, 'the DRP-1 route did not answer', { cause: e });
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch (e) {
    throw new DrpClaimantError('invalid_response', res.status, `the DRP-1 route answered ${res.status} without JSON`, { cause: e });
  }
  if (res.status !== 200) {
    const code = isRecord(json) && typeof json['error'] === 'string' && /^[a-z_]{1,64}$/.test(json['error']) ? json['error'] : 'invalid_response';
    const message = isRecord(json) && typeof json['message'] === 'string' ? json['message'].slice(0, 300) : `HTTP ${res.status}`;
    throw new DrpClaimantError(code, res.status, `the DRP-1 route refused: ${message}`);
  }
  if (!isRecord(json) || typeof json['key'] !== 'string' || !/^[0-9a-f]{64}$/.test(json['key']) || typeof json['anchored'] !== 'boolean') {
    throw new DrpClaimantError('invalid_response', 200, 'the DRP-1 route answered without a pack, a key and an anchored flag');
  }
  const key = json['key'];
  const verified = await verifyPack(json['pack'], fromHex(key, PACK_KEY_LENGTH));
  if (!verified.ok || verified.pack === null || verified.root === null) {
    throw new DrpClaimantError('invalid_pack', 200, `the pack does not verify against its key: ${verified.issues.join('; ')}`);
  }
  const pack = verified.pack;
  if (pack.caseHash !== normalized.caseHash) throw new DrpClaimantError('invalid_pack', 200, 'the pack answers another case');
  if (pack.claimant.sellerToken !== normalized.claimantSellerToken.toString()) throw new DrpClaimantError('invalid_pack', 200, 'the pack names another claimant');
  if (json['anchored'] !== (pack.integrity.anchor.txHash !== null)) {
    throw new DrpClaimantError('invalid_response', 200, 'the anchored flag does not match the pack’s anchor transaction');
  }
  return { pack, key, root: verified.root, anchored: json['anchored'], bytes: jcs(pack), request };
}
