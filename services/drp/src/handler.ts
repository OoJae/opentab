/**
 * The claimant-only DRP-1 route as a WHATWG fetch handler (mount it in any framework):
 *
 * `POST` with `content-type: application/json`, the case as the body (at most 16 KiB) and a
 * `CCD-TAB-DRP` header signed by the claimant seller's pinned session key (request.ts).
 *
 * - 200 `{ pack, key, anchored }`, `cache-control: no-store`. `key` is the hex pack key: without it
 *   nobody can check the pack against its root, so the claimant keeps it with the pack.
 * - 401 `unauthorized` (missing, malformed, expired, wrong key, unknown seller), 409 `replayed`,
 *   403 `claimant_mismatch` / `not_claimant_tab`, 400 `invalid_case`, 422 `report_not_found`,
 *   `unknown_tab`, `unknown_line`, `unknown_seller`, and `no_malpractice_pattern` (with the
 *   checklist statuses), 413, 415, 405, 429, 503 `chain_unavailable`.
 *
 * Authentication runs before any work beyond one cached `sellerOf` read. Logs carry error codes,
 * counts and the keyed root only.
 */
import { randomBytes } from 'node:crypto';
import { type ContractAddress, KEY_TYPE_ED25519, SESSION_KEY_NAMESPACE, testnetGenesis, toHex } from '@opentab/codec';
import { anchorPack } from './anchor.js';
import { buildPack } from './build.js';
import { parseCase } from './case.js';
import { MAX_CASE_BYTES, PACK_KEY_LENGTH } from './constants.js';
import { DrpError } from './errors.js';
import { type DrpLogger, silentDrpLogger } from './log.js';
import type { DrpPack } from './pack.js';
import type { AnchorSigner, DrpChain } from './ports.js';
import { authorizeDrpRequest, DRP_AUTH_HEADER, MemoryNonceStore, type NonceStore } from './request.js';

export interface DrpHandlerOptions {
  readonly chain: DrpChain;
  readonly bureau: ContractAddress;
  /** Default: testnet. */
  readonly genesis?: Uint8Array;
  readonly network?: string;
  /** Anchors each pack's root with RegisterData when set. */
  readonly anchor?: AnchorSigner;
  /**
   * Single-use nonces. Default: in memory (tests and one-off use), which a restart forgets; a
   * server passes a `SqliteNonceStore` (nonces.ts) on durable storage so a request accepted before a
   * restart is still refused after it.
   */
  readonly nonces?: NonceStore;
  readonly now?: () => number;
  /** A fresh 32-byte pack key per request. Default: crypto random. */
  readonly newKey?: () => Uint8Array;
  readonly patternMinAccounts?: number;
  readonly log?: DrpLogger;
  /** How long a seller's pinned key is cached. Default 60 s. */
  readonly sellerKeyTtlMs?: number;
  /** Packs built at once; more get 429. Default 4. */
  readonly maxInFlight?: number;
}

/** The successful answer of the route. */
export interface DrpPackResponse {
  readonly pack: DrpPack;
  readonly key: string;
  readonly anchored: boolean;
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function refusal(status: number, error: string, message: string, extra: Record<string, unknown> = {}): Response {
  return json(status, { error, message, ...extra });
}

/** Reads at most `max` bytes of the body; null when it is larger. */
async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = req.headers.get('content-length');
  if (declared !== null && Number(declared) > max) return null;
  if (req.body === null) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Builds the handler. */
export function createDrpHandler(opts: DrpHandlerOptions): (req: Request) => Promise<Response> {
  const log = opts.log ?? silentDrpLogger;
  const now = opts.now ?? Date.now;
  const genesis = opts.genesis ?? testnetGenesis();
  const nonces = opts.nonces ?? new MemoryNonceStore({ now });
  const newKey = opts.newKey ?? (() => new Uint8Array(randomBytes(PACK_KEY_LENGTH)));
  const ttl = opts.sellerKeyTtlMs ?? 60_000;
  const maxInFlight = opts.maxInFlight ?? 4;
  const keys = new Map<bigint, { readonly key: Uint8Array | null; readonly at: number }>();
  let inFlight = 0;

  const sellerKey = async (token: bigint): Promise<Uint8Array | null> => {
    const hit = keys.get(token);
    if (hit !== undefined && now() - hit.at < ttl) return hit.key;
    let key: Uint8Array | null = null;
    try {
      const seller = await opts.chain.sellerOf(token);
      const k = seller?.sessionKey;
      if (k !== undefined && k.namespace === SESSION_KEY_NAMESPACE && k.keyType === KEY_TYPE_ED25519 && k.publicKey.length === 32) key = k.publicKey;
    } catch (e) {
      throw new DrpError('chain_unavailable', 'could not read the claimant seller from the chain', { cause: e });
    }
    if (keys.size >= 1024) keys.delete(keys.keys().next().value as bigint);
    keys.set(token, { key, at: now() });
    return key;
  };

  return async (req) => {
    if (req.method !== 'POST') return refusal(405, 'method_not_allowed', 'use POST', {});
    const type = req.headers.get('content-type') ?? '';
    if (!/^application\/json\s*(;|$)/i.test(type)) return refusal(415, 'unsupported_media_type', 'the case must be application/json');
    const body = await readCapped(req, MAX_CASE_BYTES);
    if (body === null) return refusal(413, 'payload_too_large', `a case is at most ${MAX_CASE_BYTES} bytes`);
    if (inFlight >= maxInFlight) return refusal(429, 'too_many_requests', 'too many packs are being built; retry shortly');
    inFlight += 1;
    try {
      const token = await authorizeDrpRequest({
        header: req.headers.get(DRP_AUTH_HEADER),
        body,
        genesis,
        bureau: opts.bureau,
        now: now(),
        nonces,
        sellerKey,
      });
      const c = parseCase(body);
      if (c.claimantSellerToken !== token) throw new DrpError('claimant_mismatch', 'the case names another claimant than the signing seller');
      const key = newKey();
      const built = await buildPack(c, {
        chain: opts.chain,
        key,
        bureau: opts.bureau,
        now,
        ...(opts.network === undefined ? {} : { network: opts.network }),
        ...(opts.patternMinAccounts === undefined ? {} : { patternMinAccounts: opts.patternMinAccounts }),
      });
      const fields = { root: built.root, defaults: built.pack.pattern.defaultedTabs, ownerAccounts: built.pack.pattern.ownerAccounts };
      if (!built.pack.readyForAuthority) {
        log('info', 'drp pack withheld: no malpractice pattern', fields);
        return refusal(422, 'no_malpractice_pattern', 'a DRP-1 pack is only issued for a malpractice pattern across accounts', {
          legalBasis: built.pack.legalBasis.map((i) => ({ id: i.id, status: i.status, required: i.required })),
        });
      }
      let pack = built.pack;
      if (opts.anchor !== undefined) {
        try {
          pack = await anchorPack(pack, opts.anchor);
        } catch (e) {
          log('warn', 'drp anchor failed', { root: built.root, code: e instanceof DrpError ? e.code : 'error' });
        }
      }
      const anchored = pack.integrity.anchor.txHash !== null;
      log('info', 'drp pack issued', { ...fields, anchored });
      const answer: DrpPackResponse = { pack, key: toHex(key), anchored };
      return json(200, answer);
    } catch (e) {
      if (e instanceof DrpError) {
        log('warn', 'drp request refused', { code: e.code });
        return refusal(e.status, e.code, e.message);
      }
      log('error', 'drp request failed', { error: e instanceof Error ? e.name : 'error' });
      return refusal(500, 'internal_error', 'internal error');
    } finally {
      inFlight -= 1;
    }
  };
}
