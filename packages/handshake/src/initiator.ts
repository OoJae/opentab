/**
 * The buyer side of ccd-agent-auth/v1-lite (spec §5).
 *
 * Before dialling, the buyer reads the seller's bureau record and registry entry and its own line,
 * and refuses terms the contract would reject. It then signs a hello whose `aud` names the seller's
 * badge and the exact URL dialled, POSTs it, and verifies the accept: the seller's pinned session
 * key signed both the accept and the agreement, the transcript hash is bound into the agreement,
 * the agreement pays the seller's snapshot agentWallet, every term is the one proposed, and the
 * grace period is at least the buyer's floor. Only then does it sign the agreement itself, so the
 * result is ready for `openTab`.
 *
 * The buyer's session key: the hello names an ed25519 key in `iss.sessionKey` and an EVM key
 * (`eip155` / `secp256k1-compressed`) in `iss.sessionKeyId` (spec §5), and the buyer's own
 * signatures are checked in the key's scheme. The seller's keys are always ed25519.
 *
 * Prices: the buyer names its own per-call ceiling and per-cycle budget for the tab (never the
 * seller's), and refuses a seller whose quoted price is above them. The agreement's
 * `price_schedule_hash` is compared with the seller's on-chain policy only; no price is checked
 * against a schedule. Each call's charge is bounded by the buyer's own ceiling, which the outcome
 * carries for the tab's vouchers.
 */
import {
  type AgentView,
  agentTokenAddress,
  type AnyHandshakeHello,
  bytesEqual,
  type ContractAddress,
  CodecError,
  contractAddressEqual,
  type ExternalKeyId,
  decodeTabAgreementV1,
  encodeTabAgreementV1,
  externalKeyIdEqual,
  fromHex,
  type HandshakeAccept,
  handshakeHash,
  helloHash,
  jcsString,
  type LineView,
  type OpenTabParams,
  type SellerView,
  sessionKeyIdHex,
  type TabAgreementV1,
  TabAgreementV1Codec,
  TESTNET_CIS8004,
  toHex,
  verifyAccept,
  verifyHello,
} from '@opentab/codec';
import { isUrlDeclared } from './card.js';
import { buyerSessionKey, checkTerms, isSameOwner, keyBoundTo, sessionPublicKey } from './checks.js';
import { HandshakeError, type HandshakeErrorCode } from './errors.js';
import type { BadgeVerifier, CardSource, HandshakeChain, HandshakeTransport, TransportResponse } from './ports.js';
import type { HandshakeBuyerSigner } from './signer.js';
import { fetchTransport } from './transport.js';
import {
  acceptEnvelopeSchema,
  DEFAULT_MAX_RESPONSE_BYTES,
  describeIssues,
  errorBodySchema,
  isCanonicalHttpUrl,
  MAX_HELLO_WINDOW_SEC,
  parseAgentBadge,
  parseCanonicalJson,
} from './wire.js';

export interface InitiatorConfig {
  readonly chain: HandshakeChain;
  readonly signer: HandshakeBuyerSigner;
  /** Genesis hash (32 bytes) and bureau instance the agreement must name. */
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  /** The buyer agent's CIS-8004 token id and its line. */
  readonly buyerToken: bigint;
  readonly lineId: bigint;
  /** Default: {@link fetchTransport}. */
  readonly transport?: HandshakeTransport;
  /**
   * P1: require the seller's card at its `agent_uri` to hash to its on-chain `metadata_hash` and to
   * declare the dialled URL.
   */
  readonly cards?: CardSource;
  /** P1: recompute the seller's badge locally and refuse a seller whose badge does not verify. */
  readonly badges?: BadgeVerifier;
  /** Check that the seller's pinned session key is still bound in CIS-8. Default true. */
  readonly checkSellerKeyBinding?: boolean;
  /** Hello lifetime, `exp - iat`, 1..60 s. Default 30 s. */
  readonly helloTtlSec?: number;
  /** Clock skew tolerated on the accept's `iat`. Default 10 s. */
  readonly maxClockSkewSec?: number;
  /** The agreement must leave at least this long to land `openTab`. Default 60 s. */
  readonly minOpenWindowMs?: number;
  /**
   * The least grace period this buyer accepts for a cycle length, ms, clamped to `0..cycleMs`; an
   * agreement with a shorter `grace_ms` is refused `agreement_mismatch`. A seller that signed
   * `grace_ms = 0` would make every settlement after cycle 0 late unless it lands on the boundary.
   * Default: a tenth of the cycle, the responder's default grace.
   */
  readonly minGraceMs?: (cycleMs: bigint) => bigint;
  /** The bureau's `Config.max_lanes`. Default 16. */
  readonly maxLanes?: number;
  /** Default 10 s. */
  readonly timeoutMs?: number;
  /** Default 16 KiB. */
  readonly maxResponseBytes?: number;
  /** CIS-8004 registry the badges belong to. Default testnet `<12802,0>`. */
  readonly registry?: ContractAddress;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
}

/** What to open a tab with. */
export interface HandshakeRequest {
  /**
   * The exact handshake URL to dial, in WHATWG canonical form; it is signed into `aud.url`. It may
   * be a promise, awaited alongside the preflight's reads: a buyer that picks the URL from the
   * seller's card (spec §5.1) then need not hold its chain reads back until that card arrives.
   */
  readonly url: string | PromiseLike<string>;
  /** The seller agent's badge. */
  readonly sellerBadge: string;
  /** Proposed tab limit in microCCD, cycle length and lane count. */
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
  /**
   * The buyer's own ceiling on what one call of this tab may charge, microCCD (at least 1): the
   * `maxPrice` of its vouchers. Set by the buyer, never copied from the seller's offer, which is
   * checked against it (`offeredPricePerCall`). The outcome carries it for the tab.
   */
  readonly maxPricePerCall: bigint;
  /** The buyer's own cap on the sum of `maxPrice` over one cycle of this tab, microCCD (at least 1). */
  readonly cycleBudget: bigint;
  /**
   * The most the seller says one call costs (for example its 402's `maxPricePerCall`); above
   * `maxPricePerCall` or `cycleBudget` the handshake is refused `price_above_cap` before any read.
   */
  readonly offeredPricePerCall?: bigint;
  /** The `payTo` the buyer was offered (e.g. from a 402); it must be the seller's snapshot wallet. */
  readonly expectedPayTo?: Uint8Array;
  /** `H(seller terms document)` the buyer fetched and accepts; the agreement must carry it. */
  readonly expectedTermsHash?: Uint8Array;
}

/** The buyer's own price caps for a tab, from its {@link HandshakeRequest}. */
export interface BuyerPriceCaps {
  readonly maxPricePerCall: bigint;
  readonly cycleBudget: bigint;
}

/** A verified handshake: everything `openTab` needs, and the transcript for audit. */
export interface HandshakeOutcome {
  readonly url: string;
  /** The hello sent: `iss.sessionKey` for an ed25519 buyer key, `iss.sessionKeyId` for an EVM key. */
  readonly hello: AnyHandshakeHello;
  readonly helloSig: Uint8Array;
  readonly accept: HandshakeAccept;
  readonly acceptSig: Uint8Array;
  /** `H(JCS(hello) ‖ JCS(accept without agreement and sellerSig))`, as bound in the agreement. */
  readonly handshakeHash: Uint8Array;
  readonly agreement: TabAgreementV1;
  readonly agreementBytes: Uint8Array;
  /** `OpenTabParams`: the agreement with the buyer's and the seller's signatures. */
  readonly openTab: OpenTabParams;
  /** The bureau records the checks used. */
  readonly seller: SellerView;
  readonly line: LineView;
  /** The buyer's caps the request named, for the tab's vouchers. */
  readonly caps: BuyerPriceCaps;
}

interface Preflight {
  /** The URL to dial, resolved and checked. */
  readonly url: string;
  /** The buyer's session key id (the line pins it) and its public key: 32 bytes ed25519, or 33 for an EVM key. */
  readonly keyId: ExternalKeyId;
  readonly publicKey: Uint8Array;
  readonly seller: SellerView;
  readonly sellerKey: Uint8Array;
  readonly line: LineView;
}

/**
 * Strict RFC 8032 verification: it refuses small-order keys, under which ZIP-215 accepts a forged
 * signature for any message. Honest signatures pass both rule sets, so the contract (ZIP-215)
 * accepts everything this accepts.
 */
const STRICT = { strict: true } as const;

function fail(code: HandshakeErrorCode, message: string, cause?: unknown): never {
  throw new HandshakeError(code, message, cause === undefined ? {} : { cause });
}

function asHandshakeError(e: unknown, code: HandshakeErrorCode, what: string): HandshakeError {
  return e instanceof HandshakeError ? e : new HandshakeError(code, `${what} failed`, { cause: e });
}

function guard<T>(p: Promise<T>, code: HandshakeErrorCode, what: string): Promise<T> {
  return p.catch((e: unknown) => {
    throw asHandshakeError(e, code, what);
  });
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

const U64_MAX = (1n << 64n) - 1n;

function isPositiveU64(v: unknown): v is bigint {
  return typeof v === 'bigint' && v >= 1n && v <= U64_MAX;
}

/** A grace floor clamped to `0..cycleMs`. */
function clampGrace(grace: bigint, cycleMs: bigint): bigint {
  return grace < 0n ? 0n : grace > cycleMs ? cycleMs : grace;
}

/**
 * A buyer signature check in the session key's scheme: `ed25519` with the raw 32-byte key (as
 * before EVM keys), otherwise under the key id (the codec's `verifySessionSignature`).
 */
function buyerSigned(pre: Preflight, ed25519: () => boolean, byKeyId: () => boolean): boolean {
  return sessionPublicKey(pre.keyId) !== null ? ed25519() : byKeyId();
}

function canonicalUrl(url: string): string {
  if (!isCanonicalHttpUrl(url)) fail('invalid_url', 'url must be an absolute http(s) URL in canonical form');
  return url;
}

export class HandshakeInitiator {
  readonly #c: InitiatorConfig;
  readonly #registry: ContractAddress;
  readonly #transport: HandshakeTransport;
  readonly #now: () => number;
  readonly #randomBytes: (n: number) => Uint8Array;
  readonly #helloTtlSec: number;
  readonly #skewSec: number;
  readonly #minGraceMs: (cycleMs: bigint) => bigint;

  constructor(config: InitiatorConfig) {
    if (config.genesis.length !== 32) throw new RangeError('genesis must be 32 bytes');
    const ttl = config.helloTtlSec ?? 30;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_HELLO_WINDOW_SEC) throw new RangeError('helloTtlSec must be 1..60');
    const skew = config.maxClockSkewSec ?? 10;
    if (!Number.isInteger(skew) || skew < 0 || skew > 300) throw new RangeError('maxClockSkewSec must be 0..300');
    this.#c = config;
    this.#registry = config.registry ?? TESTNET_CIS8004;
    this.#transport = config.transport ?? fetchTransport();
    this.#now = config.now ?? Date.now;
    this.#randomBytes = config.randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.#helloTtlSec = ttl;
    this.#skewSec = skew;
    this.#minGraceMs = config.minGraceMs ?? ((c) => c / 10n);
  }

  /** Runs the handshake with one seller. Throws {@link HandshakeError}. */
  async open(request: HandshakeRequest): Promise<HandshakeOutcome> {
    if (typeof request.url === 'string') canonicalUrl(request.url);
    const sellerToken = parseAgentBadge(request.sellerBadge, this.#registry);
    if (sellerToken === null) fail('invalid_request', 'sellerBadge is not an agent badge of the registry');
    if (!Number.isInteger(request.maxLanes) || request.cycleMs > BigInt(Number.MAX_SAFE_INTEGER)) {
      fail('invalid_request', 'maxLanes must be an integer and cycleMs a safe integer');
    }
    const caps = buyerCaps(request);

    const pre = await this.#preflight(request, sellerToken);
    const nowSec = Math.floor(this.#now() / 1000);
    const badge = agentTokenAddress(this.#registry, this.#c.buyerToken);
    const lineId = this.#c.lineId.toString();
    const body = {
      aud: { badge: request.sellerBadge, url: pre.url },
      terms: { limit: request.limit.toString(), cycleMs: Number(request.cycleMs), maxLanes: request.maxLanes },
      nonce: base64url(this.#randomBytes(16)),
      iat: nowSec,
      exp: nowSec + this.#helloTtlSec,
    };
    // An ed25519 key in iss.sessionKey (as before EVM keys); any other key by its whole key id.
    const hello: AnyHandshakeHello =
      sessionPublicKey(pre.keyId) !== null
        ? { iss: { badge, lineId, sessionKey: toHex(pre.publicKey) }, ...body }
        : { iss: { badge, lineId, sessionKeyId: sessionKeyIdHex(pre.keyId) }, ...body };
    const helloSig = await guard(this.#c.signer.signHello(hello), 'signer_failed', 'signHello');
    if (!buyerSigned(pre, () => verifyHello(hello, helloSig, pre.publicKey, STRICT), () => verifyHello(hello, helloSig, pre.keyId, STRICT))) {
      fail('signer_key_invalid', 'the signer did not sign with its session key');
    }

    const timeoutMs = this.#c.timeoutMs ?? 10_000;
    const maxBytes = this.#c.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const response = await guard(
      this.#transport.post(pre.url, jcsString({ hello, sig: toHex(helloSig) }), { timeoutMs, maxBytes }),
      'transport_error',
      'POST to the seller',
    );
    return this.#verify(request, sellerToken, pre, hello, helloSig, response, caps);
  }

  async #preflight(request: HandshakeRequest, sellerToken: bigint): Promise<Preflight> {
    const { chain, signer } = this.#c;
    const sellerP = guard(chain.sellerOf(sellerToken), 'chain_unavailable', 'sellerOf');
    const checkBinding = this.#c.checkSellerKeyBinding ?? true;
    const { cards, badges } = this.#c;
    const lineP = guard(chain.lineOf(this.#c.lineId), 'chain_unavailable', 'lineOf');
    const urlP = guard(Promise.resolve(request.url), 'invalid_url', 'handshake URL').then(canonicalUrl);
    const [url, keyId, publicKey, seller, sellerAgent, line, standing, sellerKeyReg, card, badge] = await Promise.all([
      urlP,
      guard(signer.keyId(), 'signer_failed', 'signer keyId'),
      guard(signer.publicKey(), 'signer_failed', 'signer publicKey'),
      sellerP,
      guard(chain.agentOf(sellerToken), 'chain_unavailable', 'agentOf(seller)'),
      lineP,
      lineP.then((l) => (l === null ? null : guard(chain.standingOf(l.standingKey), 'chain_unavailable', 'standingOf'))),
      checkBinding
        ? sellerP.then((s) => (s === null ? null : guard(chain.ownerOfKey(s.sessionKey), 'chain_unavailable', 'ownerOfKey(seller key)')))
        : undefined,
      // Settled, not thrown, like the badge check below: a card fetch that failed first must not end
      // this wait while the badge check's own fetch of that card is still under way, or the next
      // handshake would join that stale fetch (the checks share in-flight loads) after the host recovered.
      cards === undefined ? undefined : guard(cards.verifiedCard(sellerToken), 'card_unavailable', 'seller card fetch').catch((e: unknown) => ({ failed: e })),
      // Settled, not thrown: the badge check fetches the seller's card too, so when that card's host
      // is down both fail, and the card's `card_unavailable` must win whichever fetch failed first.
      badges === undefined ? undefined : badges.verifyBadge(sellerToken).catch((e: unknown) => ({ failed: e })),
    ]);
    if (card !== undefined && card !== null && 'failed' in card) throw card.failed;

    if (buyerSessionKey(keyId) === null || !bytesEqual(keyId.publicKey, publicKey)) {
      fail('signer_key_invalid', 'the signer key is not a buyer session key (ccdtab:session-v1 ed25519, or eip155 secp256k1-compressed)');
    }
    if (line === null || standing === null) fail('line_not_found', `line ${this.#c.lineId} does not exist`);
    if (line.status !== 'Active') fail('line_not_active', 'the line is closed');
    if (BigInt(this.#now()) >= line.validUntil) fail('line_expired', 'the line has expired');
    if (!externalKeyIdEqual(line.sessionKey, keyId)) fail('key_mismatch', 'the line pins a different session key');
    if (line.buyerToken !== this.#c.buyerToken) fail('badge_line_mismatch', 'the line belongs to another buyer agent');

    if (seller === null) fail('seller_not_registered', 'the seller is not registered in the bureau');
    const sellerKey = sessionPublicKey(seller.sessionKey);
    if (sellerKey === null) fail('seller_key_invalid', 'the seller pinned a key that is not a session ed25519 key');
    this.#checkSellerAgent(sellerAgent, seller, request.expectedPayTo);
    if (sellerKeyReg !== undefined && !keyBoundTo(sellerKeyReg, seller.owner, seller.sessionKey)) {
      fail('seller_key_not_bound', 'the seller session key is revoked or displaced in CIS-8');
    }
    if (card === null) fail('card_unavailable', 'the seller card is missing or does not match its on-chain hash');
    if (card !== undefined && !isUrlDeclared(url, card.json)) {
      fail('url_not_in_card', 'the URL is not declared in the seller\'s registered card');
    }
    // A signature is not required, but a card that carries one must be signed by its owner's key (spec §2.12).
    if (card?.signature?.status === 'invalid') {
      fail('seller_card_signature_invalid', `the seller's registered card carries a signature that does not verify: ${card.signature.reason}`);
    }
    if (badge !== undefined) {
      if ('failed' in badge) throw asHandshakeError(badge.failed, 'chain_unavailable', 'seller badge check');
      if (!badge.valid) fail('seller_badge_invalid', `the seller badge does not verify: ${badge.issues.slice(0, 3).join('; ')}`);
    }
    if (isSameOwner(line, seller, seller.owner)) fail('same_owner', 'the seller is paid by the buyer\'s own accounts');
    const problem = checkTerms({
      terms: { limit: request.limit, cycleMs: request.cycleMs, maxLanes: request.maxLanes },
      line,
      lineStanding: standing,
      seller,
      nowMs: BigInt(this.#now()),
      ...(this.#c.maxLanes === undefined ? {} : { maxLanes: this.#c.maxLanes }),
    });
    if (problem !== null) fail(problem.code, problem.message);
    return { url, keyId, publicKey, seller, sellerKey, line };
  }

  /** The seller agent must be Active, owned and paid as its bureau record says. */
  #checkSellerAgent(agent: AgentView | null, seller: SellerView, expectedPayTo: Uint8Array | undefined): void {
    if (agent === null || agent.status !== 'Active') fail('seller_agent_not_active', 'the seller agent is revoked or missing');
    if (!bytesEqual(agent.ownerAccount, seller.owner)) fail('seller_owner_changed', 'the seller agent changed owner since it registered');
    if (agent.agentWallet === null || !bytesEqual(agent.agentWallet, seller.wallet)) {
      fail('seller_wallet_changed', 'the seller agent wallet differs from its registered snapshot');
    }
    if (expectedPayTo !== undefined && !bytesEqual(expectedPayTo, seller.wallet)) {
      fail('pay_to_mismatch', 'payTo is not the seller\'s snapshot agentWallet');
    }
  }

  async #verify(
    request: HandshakeRequest,
    sellerToken: bigint,
    pre: Preflight,
    hello: AnyHandshakeHello,
    helloSig: Uint8Array,
    response: TransportResponse,
    caps: BuyerPriceCaps,
  ): Promise<HandshakeOutcome> {
    if (response.status !== 200) throw rejection(response);
    const json = parseCanonicalJson(response.body);
    if (!json.ok) fail('invalid_accept', json.message);
    const parsed = acceptEnvelopeSchema.safeParse(json.value);
    if (!parsed.success) fail('invalid_accept', describeIssues(parsed.error));
    const accept: HandshakeAccept = parsed.data.accept;
    const acceptSig = fromHex(parsed.data.sig, 64);

    if (accept.helloHash !== toHex(helloHash(hello))) fail('hello_hash_mismatch', 'the accept answers a different hello');
    if (!verifyAccept(accept, acceptSig, pre.sellerKey, STRICT)) {
      fail('bad_accept_signature', 'the accept is not signed by the seller\'s pinned key');
    }
    const nowSec = Math.floor(this.#now() / 1000);
    if (accept.iat < hello.iat - this.#skewSec || accept.iat > nowSec + this.#skewSec || accept.iat > hello.exp + this.#skewSec) {
      fail('accept_time_invalid', 'the accept iat is outside the hello window');
    }

    let agreement: TabAgreementV1;
    try {
      agreement = decodeTabAgreementV1(fromHex(accept.agreement));
    } catch (e) {
      if (e instanceof CodecError) fail('invalid_agreement', `the agreement does not decode: ${e.message}`, e);
      throw e;
    }
    const sellerSig = fromHex(accept.sellerSig, 64);
    if (!TabAgreementV1Codec.verify(agreement, sellerSig, pre.sellerKey, STRICT)) {
      fail('bad_agreement_signature', 'the agreement is not signed by the seller\'s pinned key');
    }
    const transcript = handshakeHash(hello, accept);
    this.#checkAgreement(request, sellerToken, pre.seller, agreement, transcript);

    const buyerSig = await guard(this.#c.signer.signAgreement(agreement), 'signer_failed', 'signAgreement');
    const agreementSigned = buyerSigned(
      pre,
      () => TabAgreementV1Codec.verify(agreement, buyerSig, pre.publicKey, STRICT),
      () => TabAgreementV1Codec.verifySession(agreement, buyerSig, pre.keyId, STRICT),
    );
    if (!agreementSigned) fail('signer_key_invalid', 'the signer did not sign the agreement with its session key');
    return {
      url: pre.url,
      hello,
      helloSig,
      accept,
      acceptSig,
      handshakeHash: transcript,
      agreement,
      agreementBytes: encodeTabAgreementV1(agreement),
      openTab: { agreement, buyerSig, sellerSig },
      seller: pre.seller,
      line: pre.line,
      caps,
    };
  }

  /** Every agreement field is what the buyer proposed or what the chain says. */
  #checkAgreement(
    request: HandshakeRequest,
    sellerToken: bigint,
    seller: SellerView,
    a: TabAgreementV1,
    transcript: Uint8Array,
  ): void {
    const mismatch = (field: string): never => fail('agreement_mismatch', `agreement.${field} is not what was agreed`);
    if (!bytesEqual(a.genesis, this.#c.genesis)) mismatch('genesis');
    if (!contractAddressEqual(a.bureau, this.#c.bureau)) mismatch('bureau');
    if (a.lineId !== this.#c.lineId) mismatch('lineId');
    if (a.sellerToken !== sellerToken) mismatch('sellerToken');
    if (!bytesEqual(a.sellerWallet, seller.wallet)) mismatch('sellerWallet');
    if (a.limit !== request.limit) mismatch('limit');
    if (a.cycleMs !== request.cycleMs) mismatch('cycleMs');
    if (a.graceMs > a.cycleMs) mismatch('graceMs');
    const graceFloor = clampGrace(this.#minGraceMs(a.cycleMs), a.cycleMs);
    if (a.graceMs < graceFloor) {
      fail('agreement_mismatch', `agreement.graceMs ${a.graceMs} is below this buyer's floor of ${graceFloor} ms for a ${a.cycleMs} ms cycle`);
    }
    if (a.maxLanes !== request.maxLanes) mismatch('maxLanes');
    if (!bytesEqual(a.priceScheduleHash, seller.policy.priceScheduleHash)) mismatch('priceScheduleHash');
    if (request.expectedTermsHash !== undefined && !bytesEqual(a.termsHash, request.expectedTermsHash)) mismatch('termsHash');
    if (!bytesEqual(a.handshakeHash, transcript)) mismatch('handshakeHash');
    if (a.expiry < BigInt(this.#now()) + BigInt(this.#c.minOpenWindowMs ?? 60_000)) mismatch('expiry');
  }
}

/**
 * The buyer's caps of `request`: both required, at least 1 microCCD; a seller's quoted price above
 * either is refused `price_above_cap`.
 */
function buyerCaps(request: HandshakeRequest): BuyerPriceCaps {
  const { maxPricePerCall, cycleBudget, offeredPricePerCall } = request;
  if (!isPositiveU64(maxPricePerCall)) fail('invalid_request', 'maxPricePerCall (the buyer\'s own per-call ceiling, microCCD) must be 1..2^64-1');
  if (!isPositiveU64(cycleBudget)) fail('invalid_request', 'cycleBudget (the buyer\'s own per-cycle budget, microCCD) must be 1..2^64-1');
  if (offeredPricePerCall !== undefined) {
    if (typeof offeredPricePerCall !== 'bigint' || offeredPricePerCall < 0n) fail('invalid_request', 'offeredPricePerCall must be a microCCD amount');
    if (offeredPricePerCall > maxPricePerCall) {
      fail('price_above_cap', `the seller quotes up to ${offeredPricePerCall} microCCD a call, above this buyer's ${maxPricePerCall}`);
    }
    if (offeredPricePerCall > cycleBudget) {
      fail('price_above_cap', `the seller quotes up to ${offeredPricePerCall} microCCD a call, above this buyer's cycle budget of ${cycleBudget}`);
    }
  }
  return { maxPricePerCall, cycleBudget };
}

/** A non-200 answer, with the seller's error body when it is readable. */
function rejection(response: TransportResponse): HandshakeError {
  let code: string | null = null;
  let message: string | null = null;
  try {
    const body = errorBodySchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)));
    if (body.success) {
      code = body.data.error;
      message = body.data.message;
    }
  } catch {
    // An unreadable error body still yields `seller_rejected`.
  }
  return new HandshakeError('seller_rejected', `the seller answered ${response.status}${code === null ? '' : ` ${code}`}`, {
    remote: { status: response.status, code, message },
  });
}
