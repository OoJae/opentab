/**
 * The seller side of ccd-agent-auth/v1-lite (spec §5): verify a buyer's hello, check the line and
 * the buyer against the chain, and answer with a signed accept that carries a seller-signed
 * TabAgreementV1.
 *
 * Check order (the first failure decides the error code):
 *  1. body: UTF-8 JSON, JCS-canonical, strict schema, buyer badge in the registry;
 *  2. times: `0 < exp - iat <= 60`, `iat <= now + skew`, `now <= exp + skew`;
 *  3. audience: `aud.badge` is this seller, `aud.url` is one of its exact public URLs;
 *  4. the hello signature, by the exact presented session key id, in its scheme: strict ed25519 for
 *     `iss.sessionKey`, EIP-191 secp256k1 for an EVM key in `iss.sessionKeyId` (spec §2.0). Step 7
 *     then requires the line to pin exactly that key id, so the signature verifies under the line's
 *     pinned key, whose id alone decides the scheme;
 *  5. chain reads, in parallel; then the registry module pins;
 *  6. this seller: registered, its signer key is the pinned one, agent Active with the registered
 *     owner and wallet, key still bound in CIS-8;
 *  7. the line: exists, pins the presented key, belongs to the presented badge;
 *  8. the nonce, once per session key until the hello expires. It is taken only once `lineOf` shows
 *     the line pins the presented key and names the presented badge, and the badge is within its
 *     budget (step 10), so the nonce store holds only hellos of keys a line pins: a throwaway key
 *     cannot fill it;
 *  9. the line-level `check_spend` (line Active and unexpired, owner not flagged, buyer agent
 *     Active with the line owner, the displacement check on the session key);
 * 10. per-badge rate limit. Its token is taken as soon as `lineOf` shows the line pins the
 *     presented key and belongs to the presented badge (the badge is authenticated then), so every
 *     such hello counts, also one a later check refuses;
 * 11. P1 options: local badge recomputation, owner credential validity, aud.url in this seller's
 *     registered card. The first two read the buyer's card host and the owner's account, so they
 *     start only for a hello that took a token in step 10 and a fresh nonce in step 8: a hello from
 *     a key no line pins never makes this seller fetch anyone's card, nor does a replay, and one
 *     over its badge's budget starts no read. A badge that could not be checked (its card did not
 *     fetch) is refused `chain_unavailable` where an invalid one would be refused, and admitted
 *     where the policy admits invalid badges;
 * 12. `SameOwner` and the proposed terms against the on-chain SellerPolicy, the local policy and the
 *     line (`checkTerms`);
 * 13. the local policy's new tabs per line owner per UTC day (`maxNewTabsPerOwnerPerDay`): one is
 *     taken as the agreement is signed, and given back if signing fails.
 */
import {
  type AgentView,
  agentTokenAddress,
  type AnyHandshakeHello,
  bytesEqual,
  CodecError,
  type ContractAddress,
  ed25519KeyId,
  encodeTabAgreementV1,
  type ExternalKeyId,
  externalKeyIdEqual,
  fromHex,
  type HandshakeAccept,
  handshakeHash,
  helloHash,
  helloSessionKeyId,
  jcsString,
  type LineView,
  type Registration,
  type SellerView,
  SESSION_KEY_NAMESPACE,
  type TabAgreementV1,
  TESTNET_CIS8004,
  toHex,
  verifyHello,
} from '@opentab/codec';
import { isUrlDeclared } from './card.js';
import {
  checkHelloTimes,
  checkTerms,
  isSameOwner,
  keyBoundTo,
  type LineNoGoReason,
  lineSpendDecision,
  linkedStandingKey,
  type LocalPolicy,
  type ProposedTerms,
  secondsToNextUtcDay,
  sessionPublicKey,
} from './checks.js';
import { memoize } from './cache.js';
import { HandshakeError, type ResponderErrorCode } from './errors.js';
import { DailyOwnerBudget, type OwnerBudgetStore } from './ownerBudget.js';
import type { BadgeVerifier, CardSource, CredentialSource, HandshakeChain, ReplayStore, ReplayVerdict, VerifiedCard } from './ports.js';
import { RateLimiter, type RateLimitOptions } from './rateLimit.js';
import { MemoryReplayStore } from './replay.js';
import type { HandshakeSellerSigner } from './signer.js';
import {
  describeIssues,
  isCanonicalHttpUrl,
  parseAgentBadge,
  parseCanonicalJson,
  parseHelloEnvelope,
} from './wire.js';

export interface ResponderConfig {
  readonly chain: HandshakeChain;
  readonly signer: HandshakeSellerSigner;
  /** Genesis hash (32 bytes) and bureau instance the agreements name. */
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  /** This seller agent's CIS-8004 token id. */
  readonly sellerToken: bigint;
  /** The exact handshake URLs this seller answers at, in WHATWG canonical form. */
  readonly publicUrls: readonly string[];
  /** `H(seller terms document)`, the agreement's `terms_hash`. */
  readonly termsHash: Uint8Array;
  /** Grace period for a cycle length, clamped to `0..cycleMs`. Default: a tenth of the cycle. */
  readonly graceMs?: (cycleMs: bigint) => bigint;
  /** How long the buyer has to land `openTab`. Default 10 minutes. */
  readonly agreementTtlMs?: number;
  /** Clock skew tolerated on `iat` and `exp`. Default 10 s, at most 300 s. */
  readonly maxClockSkewSec?: number;
  /** The bureau's `Config.max_lanes`. Default 16. */
  readonly maxLanes?: number;
  /**
   * Limits stricter than the on-chain SellerPolicy: `checkTerms`' bounds (a minimum tab limit among
   * them) and new tabs per line owner per UTC day, counted in {@link ownerBudgetStore}.
   */
  readonly localPolicy?: LocalPolicy;
  /**
   * Where the new tabs per line owner per UTC day are counted. Default: this process's memory, so a
   * restart resets the day's counts; give a persistent store to keep them.
   */
  readonly ownerBudgetStore?: OwnerBudgetStore;
  /**
   * Nonce store. Default: an in-memory store of 100 000 entries. A nonce is stored only for a hello
   * whose key a line pins, so its entries are bounded by the lines' handshakes, not by keys anyone
   * can make.
   */
  readonly replay?: ReplayStore;
  /**
   * P1: handshakes per buyer badge, counted once the line pins the presented key and names the
   * presented badge (also those a later check refuses); one over budget starts no P1 read.
   */
  readonly perBadgeLimit?: RateLimitOptions;
  /** How long this seller's own registry records are cached. Default 30 s. */
  readonly selfCacheTtlMs?: number;
  /**
   * P1: recompute the buyer's badge locally; an invalid badge is refused unless the policy admits
   * it, and so is one the verifier could not check (it threw), as `chain_unavailable`.
   */
  readonly badges?: BadgeVerifier;
  /** P1: require every credential of the line owner to stay valid through the line's `valid_until`. */
  readonly credentials?: CredentialSource;
  /** P1: require `aud.url` to be declared in this seller's own registered card. */
  readonly cards?: CardSource;
  /** Link added to `owner_defaulted` answers. */
  readonly explainUrl?: (lineId: bigint) => string;
  /** CIS-8004 registry the badges belong to. Default testnet `<12802,0>`. */
  readonly registry?: ContractAddress;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
}

/** A hello this seller accepted, and the response body to send. */
export interface AcceptedHandshake {
  readonly hello: AnyHandshakeHello;
  readonly accept: HandshakeAccept;
  readonly acceptSig: Uint8Array;
  readonly agreement: TabAgreementV1;
  readonly handshakeHash: Uint8Array;
  /** The JCS-serialized `{ accept, sig }` envelope. */
  readonly body: string;
}

export type ResponderOutcome =
  | { readonly ok: true; readonly accepted: AcceptedHandshake }
  | { readonly ok: false; readonly error: HandshakeError };

interface ParsedHello {
  readonly hello: AnyHandshakeHello;
  readonly sig: Uint8Array;
  readonly buyerToken: bigint;
  readonly lineId: bigint;
  readonly presentedKey: ExternalKeyId;
  /** How the hello names the key: `iss.sessionKey` (ed25519) or `iss.sessionKeyId`. */
  readonly keyField: 'sessionKey' | 'sessionKeyId';
  /** The text of that field, which keys the nonce store. */
  readonly keyText: string;
  readonly terms: ProposedTerms;
}

interface SelfRecords {
  readonly keyId: ExternalKeyId;
  readonly publicKey: Uint8Array;
  readonly seller: SellerView | null;
  readonly agent: AgentView | null;
  readonly keyRegistration: Registration | null;
}

const NO_GO: Readonly<Record<LineNoGoReason, readonly [ResponderErrorCode, string]>> = {
  LineNotActive: ['line_not_active', 'the line is closed'],
  LineExpired: ['line_expired', 'the line has expired'],
  OwnerDefaulted: ['owner_defaulted', 'the line owner has an unpaid tab reported on chain'],
  RegistryChanged: ['registry_changed', 'a registry no longer runs its pinned module'],
  AgentRevoked: ['agent_revoked', 'the buyer agent is revoked or missing'],
  OwnerChanged: ['owner_changed', 'the buyer agent changed owner since the line opened'],
  KeyRevokedOrDisplaced: ['key_revoked_or_displaced', 'the session key is revoked or bound to another account in CIS-8'],
  SellerNotActive: ['seller_not_active', 'this seller agent is not active'],
};

const TIME_MESSAGES = {
  invalid_window: 'exp must be after iat and at most 60 s later',
  iat_in_future: 'iat is in the future',
  expired: 'the hello has expired',
} as const;

/** Maps a rejected read to a fail-closed handshake error. */
function asHandshakeError(e: unknown, code: ResponderErrorCode, what: string): HandshakeError {
  return e instanceof HandshakeError ? e : new HandshakeError(code, `${what} failed`, { cause: e });
}

function guard<T>(p: Promise<T>, code: ResponderErrorCode, what: string): Promise<T> {
  return p.catch((e: unknown) => {
    throw asHandshakeError(e, code, what);
  });
}

/** Parses and strictly validates a request body into a hello. Throws {@link HandshakeError}. */
function parseHelloBody(body: Uint8Array, registry: ContractAddress): ParsedHello {
  const json = parseCanonicalJson(body);
  if (!json.ok) throw new HandshakeError(json.reason, json.message);
  const parsed = parseHelloEnvelope(json.value);
  if (!parsed.success) throw new HandshakeError('invalid_hello', describeIssues(parsed.error));
  const hello: AnyHandshakeHello = parsed.data.hello;
  const buyerToken = parseAgentBadge(hello.iss.badge, registry);
  if (buyerToken === null) throw new HandshakeError('invalid_hello', 'iss.badge: not an agent badge of the registry');
  const named = presentedKeyOf(hello);
  return {
    hello,
    sig: fromHex(parsed.data.sig, 64),
    buyerToken,
    lineId: BigInt(hello.iss.lineId),
    ...named,
    terms: { limit: BigInt(hello.terms.limit), cycleMs: BigInt(hello.terms.cycleMs), maxLanes: hello.terms.maxLanes },
  };
}

/**
 * The session key id a hello presents: an ed25519 key of `ccdtab:session-v1` from
 * `iss.sessionKey`, or the key id `iss.sessionKeyId` serializes, which must be a buyer session key
 * that is not an ed25519 key (`invalid_hello` otherwise).
 */
function presentedKeyOf(hello: AnyHandshakeHello): Pick<ParsedHello, 'presentedKey' | 'keyField' | 'keyText'> {
  if ('sessionKey' in hello.iss) {
    const keyText = hello.iss.sessionKey;
    return { presentedKey: ed25519KeyId(fromHex(keyText, 32), SESSION_KEY_NAMESPACE), keyField: 'sessionKey', keyText };
  }
  try {
    return { presentedKey: helloSessionKeyId(hello), keyField: 'sessionKeyId', keyText: hello.iss.sessionKeyId };
  } catch (e) {
    if (e instanceof CodecError) throw new HandshakeError('invalid_hello', `iss.sessionKeyId: ${e.message}`);
    throw e;
  }
}

function randomU64(randomBytes: (n: number) => Uint8Array): bigint {
  const b = randomBytes(8);
  return new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true);
}

function check64(sig: Uint8Array, what: string): Uint8Array {
  if (!(sig instanceof Uint8Array) || sig.length !== 64) throw new HandshakeError('internal_error', `${what} is not 64 bytes`);
  return sig;
}

export class HandshakeResponder {
  readonly #c: ResponderConfig;
  readonly #registry: ContractAddress;
  readonly #sellerBadge: string;
  readonly #publicUrls: ReadonlySet<string>;
  readonly #skewSec: number;
  readonly #agreementTtlMs: bigint;
  readonly #now: () => number;
  readonly #randomBytes: (n: number) => Uint8Array;
  readonly #replay: ReplayStore;
  readonly #perBadge: RateLimiter | undefined;
  readonly #ownerBudget: DailyOwnerBudget | undefined;
  readonly #self: () => Promise<SelfRecords>;
  readonly #ownCard: (() => Promise<VerifiedCard | null>) | undefined;

  constructor(config: ResponderConfig) {
    if (config.genesis.length !== 32) throw new RangeError('genesis must be 32 bytes');
    if (config.termsHash.length !== 32) throw new RangeError('termsHash must be 32 bytes');
    if (config.publicUrls.length === 0 || !config.publicUrls.every(isCanonicalHttpUrl)) {
      throw new RangeError('publicUrls must be non-empty canonical http(s) URLs');
    }
    const skew = config.maxClockSkewSec ?? 10;
    if (!Number.isInteger(skew) || skew < 0 || skew > 300) throw new RangeError('maxClockSkewSec must be 0..300');
    const ttl = config.agreementTtlMs ?? 600_000;
    if (!Number.isSafeInteger(ttl) || ttl < 1) throw new RangeError('agreementTtlMs must be a positive integer');
    const minTabLimit = config.localPolicy?.minTabLimit;
    if (minTabLimit !== undefined && (typeof minTabLimit !== 'bigint' || minTabLimit < 1n)) {
      throw new RangeError('localPolicy.minTabLimit must be at least 1 microCCD');
    }
    const perOwner = config.localPolicy?.maxNewTabsPerOwnerPerDay;

    this.#c = config;
    this.#registry = config.registry ?? TESTNET_CIS8004;
    this.#sellerBadge = agentTokenAddress(this.#registry, config.sellerToken);
    this.#publicUrls = new Set(config.publicUrls);
    this.#skewSec = skew;
    this.#agreementTtlMs = BigInt(ttl);
    this.#now = config.now ?? Date.now;
    this.#randomBytes = config.randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.#replay = config.replay ?? new MemoryReplayStore({ now: this.#now });
    this.#perBadge = config.perBadgeLimit === undefined ? undefined : new RateLimiter(config.perBadgeLimit, this.#now);
    // Its constructor refuses a count that is not a positive integer.
    this.#ownerBudget = perOwner === undefined ? undefined : new DailyOwnerBudget(perOwner, config.ownerBudgetStore);
    const selfTtl = config.selfCacheTtlMs ?? 30_000;
    this.#self = memoize(() => this.#readSelf(), selfTtl, this.#now);
    const cards = config.cards;
    this.#ownCard =
      cards === undefined
        ? undefined
        : memoize(() => guard(cards.verifiedCard(config.sellerToken), 'card_unavailable', 'own card fetch'), selfTtl, this.#now);
  }

  /** This seller's badge, the `aud.badge` a hello must carry. */
  get sellerBadge(): string {
    return this.#sellerBadge;
  }

  /** Handles one request body. Never throws: every failure is a {@link HandshakeError} outcome. */
  async handleBody(body: Uint8Array): Promise<ResponderOutcome> {
    try {
      return { ok: true, accepted: await this.#respond(parseHelloBody(body, this.#registry)) };
    } catch (e) {
      const error = e instanceof HandshakeError ? e : new HandshakeError('internal_error', 'internal error', { cause: e });
      return { ok: false, error };
    }
  }

  async #readSelf(): Promise<SelfRecords> {
    const { chain, signer, sellerToken } = this.#c;
    const keyId = guard(signer.keyId(), 'internal_error', 'signer keyId');
    const [id, publicKey, seller, agent, keyRegistration] = await Promise.all([
      keyId,
      guard(signer.publicKey(), 'internal_error', 'signer publicKey'),
      guard(chain.sellerOf(sellerToken), 'chain_unavailable', 'sellerOf'),
      guard(chain.agentOf(sellerToken), 'chain_unavailable', 'agentOf(seller)'),
      keyId.then((k) => guard(chain.ownerOfKey(k), 'chain_unavailable', 'ownerOfKey(seller key)')),
    ]);
    return { keyId: id, publicKey, seller, agent, keyRegistration };
  }

  async #respond(p: ParsedHello): Promise<AcceptedHandshake> {
    const { hello } = p;
    const { chain } = this.#c;
    const nowMs = this.#now();

    const timeProblem = checkHelloTimes(hello.iat, hello.exp, Math.floor(nowMs / 1000), this.#skewSec);
    if (timeProblem !== null) throw new HandshakeError(timeProblem, TIME_MESSAGES[timeProblem]);
    if (hello.aud.badge !== this.#sellerBadge) throw new HandshakeError('wrong_audience_badge', 'aud.badge is not this seller');
    if (!this.#publicUrls.has(hello.aud.url)) {
      throw new HandshakeError('wrong_audience_url', 'aud.url is not a URL this seller answers at');
    }
    // Strict RFC 8032 verification for an ed25519 key: it refuses small-order keys, under which
    // ZIP-215 accepts a forged signature for any message. Honest signatures pass both rule sets.
    // An EVM key verifies under its key id (EIP-191, low S); the line must pin that same id below,
    // so this is the check under the line's pinned key, made before any chain read.
    const signed =
      p.keyField === 'sessionKey'
        ? verifyHello(hello, p.sig, p.presentedKey.publicKey, { strict: true })
        : verifyHello(hello, p.sig, p.presentedKey, { strict: true });
    if (!signed) {
      throw new HandshakeError('bad_signature', `the hello signature does not verify under iss.${p.keyField}`);
    }

    const lineP = guard(chain.lineOf(p.lineId), 'chain_unavailable', 'lineOf');
    const standingsP = lineP.then(async (line) => {
      if (line === null) return null;
      const linked = linkedStandingKey(line);
      const [own, link] = await Promise.all([
        guard(chain.standingOf(line.standingKey), 'chain_unavailable', 'standingOf'),
        linked === null ? null : guard(chain.standingOf(linked), 'chain_unavailable', 'standingOf(linked)'),
      ]);
      return { own, linked: link };
    });
    // Steps 8, 10 and 11: the line pins the presented key and names the presented badge, so the
    // badge is authenticated; it takes a token of its budget. Only a hello within budget takes a
    // place in the nonce store (a throwaway key never does), and the P1 reads start only for a
    // fresh nonce, so neither a hello over budget nor a replay makes this seller fetch a card.
    const isBound = (l: LineView | null): l is LineView =>
      l !== null && l.buyerToken === p.buyerToken && externalKeyIdEqual(l.sessionKey, p.presentedKey);
    const perBadge = this.#perBadge;
    const rateP = lineP.then((l) => (perBadge !== undefined && isBound(l) ? perBadge.take(hello.iss.badge) : undefined));
    const replayP: Promise<ReplayVerdict | undefined> = Promise.all([lineP, rateP]).then(async ([l, rate]) => {
      if (!isBound(l) || rate?.ok === false) return undefined;
      let verdict: ReplayVerdict | undefined;
      try {
        verdict = await guard(
          Promise.resolve().then(() =>
            this.#replay.checkAndSet(`${p.keyText}:${hello.nonce}`, (hello.exp + this.#skewSec + 1) * 1000),
          ),
          'replay_store_unavailable',
          'replay store',
        );
        return verdict;
      } finally {
        // Only a fresh hello spends its badge's budget: a replay of a captured hello (or a full or
        // failing nonce store) gives the token back, so replays cannot drain an honest badge.
        if (verdict !== 'fresh' && rate?.ok === true) perBadge?.give(hello.iss.badge);
      }
    });
    const whenFresh = <T>(read: (l: LineView) => Promise<T>): Promise<T | undefined> =>
      Promise.all([lineP, replayP]).then(([l, replay]) => (isBound(l) && replay === 'fresh' ? read(l) : undefined));
    const { badges, credentials } = this.#c;
    const [line, standings, rate, replay, buyerKey, buyerAgent, registryOk, self, badge, credentialExpiries, ownCard] = await Promise.all([
      lineP,
      standingsP,
      rateP,
      replayP,
      guard(chain.ownerOfKey(p.presentedKey), 'chain_unavailable', 'ownerOfKey'),
      guard(chain.agentOf(p.buyerToken), 'chain_unavailable', 'agentOf(buyer)'),
      guard(chain.registryModulesOk(), 'chain_unavailable', 'registry module check'),
      this.#self(),
      // A failed badge check is decided below against this seller's policy, not here.
      badges === undefined ? undefined : whenFresh(() => badges.verifyBadge(p.buyerToken).catch((e: unknown) => ({ failed: e }))),
      credentials === undefined
        ? undefined
        : whenFresh((l) => guard(credentials.credentialExpiries(l.owner), 'chain_unavailable', 'account info')),
      this.#ownCard === undefined ? undefined : this.#ownCard(),
    ]);

    if (!registryOk) throw new HandshakeError(...NO_GO.RegistryChanged);
    const { seller, sellerAgent } = this.#checkSelf(self);

    if (line === null || standings === null) throw new HandshakeError('line_not_found', `line ${p.lineId} does not exist`);
    if (!externalKeyIdEqual(line.sessionKey, p.presentedKey)) {
      throw new HandshakeError('key_mismatch', `iss.${p.keyField} is not the session key the line pins`);
    }
    // The line's pinned key decides the scheme (spec §2.0); it is the key the signature verified under.
    if (p.keyField === 'sessionKeyId' && !verifyHello(hello, p.sig, line.sessionKey, { strict: true })) {
      throw new HandshakeError('bad_signature', 'the hello signature does not verify under the line\'s session key');
    }
    if (line.buyerToken !== p.buyerToken) throw new HandshakeError('badge_line_mismatch', 'iss.badge is not the line\'s buyer agent');
    if (replay === 'replay') throw new HandshakeError('replayed_nonce', 'this nonce was already used by this session key');
    if (replay === 'full') throw new HandshakeError('replay_cache_full', 'too many handshakes in flight');
    const decision = lineSpendDecision({
      line,
      nowMs: BigInt(nowMs),
      lineStanding: standings.own,
      linkedStanding: standings.linked,
      registryOk,
      buyerAgent,
      buyerKey,
      sellerAgent,
    });
    if (!decision.go) {
      const [code, message] = NO_GO[decision.reason];
      const explain = code === 'owner_defaulted' ? this.#c.explainUrl?.(p.lineId) : undefined;
      throw new HandshakeError(code, message, explain === undefined ? {} : { explain });
    }

    if (rate !== undefined && !rate.ok) {
      throw new HandshakeError('rate_limited', 'too many handshakes for this badge', { retryAfterSec: rate.retryAfterSec });
    }
    // A seller that admits invalid badges admits one it could not check; any other refuses it as
    // unavailable (503, retryable): the check failed, which says nothing about the badge.
    if (badge !== undefined && !seller.policy.admitBadgeInvalid) {
      if ('failed' in badge) throw asHandshakeError(badge.failed, 'chain_unavailable', 'badge check');
      if (!badge.valid) {
        throw new HandshakeError('badge_invalid', `the buyer badge does not verify: ${badge.issues.slice(0, 3).join('; ')}`);
      }
    }
    if (credentialExpiries !== undefined && (credentialExpiries.length === 0 || credentialExpiries.some((e) => e <= line.validUntil))) {
      throw new HandshakeError('owner_credential_expired', 'a credential of the line owner expires before the line does');
    }
    if (ownCard === null) {
      throw new HandshakeError('card_unavailable', 'this seller\'s card is missing or does not match its on-chain hash');
    }
    if (ownCard !== undefined && !isUrlDeclared(hello.aud.url, ownCard.json)) {
      throw new HandshakeError('url_not_in_card', 'aud.url is not declared in this seller\'s registered card');
    }
    // This seller's own pinned card carries a signature that does not stand: a fault on this side (503).
    if (ownCard?.signature?.status === 'invalid') {
      throw new HandshakeError('card_signature_invalid', `this seller's registered card carries a signature that does not verify: ${ownCard.signature.reason}`);
    }

    if (isSameOwner(line, seller, sellerAgent.ownerAccount)) {
      throw new HandshakeError('same_owner', 'a tab may not pay the buyer\'s own accounts');
    }
    const problem = checkTerms({
      terms: p.terms,
      line,
      lineStanding: standings.own,
      seller,
      nowMs: BigInt(nowMs),
      ...(this.#c.maxLanes === undefined ? {} : { maxLanes: this.#c.maxLanes }),
      ...(this.#c.localPolicy === undefined ? {} : { local: this.#c.localPolicy }),
    });
    if (problem !== null) {
      // A daily allowance renews at 00:00 UTC, the bureau's day boundary.
      const retry = problem.code === 'daily_budget_exhausted' ? { retryAfterSec: secondsToNextUtcDay(BigInt(nowMs)) } : {};
      throw new HandshakeError(problem.code, problem.message, retry);
    }

    const release = this.#takeOwnerTab(line, BigInt(nowMs));
    try {
      return await this.#accept(p, seller);
    } catch (e) {
      release?.();
      throw e;
    }
  }

  /**
   * Step 13: takes one of the line owner's new tabs of the day with this seller (and one of the
   * line's identity, for a T1/T2 line), and returns what gives it back; `undefined` when the local
   * policy sets no such cap. Throws `daily_budget_exhausted`.
   */
  #takeOwnerTab(line: LineView, nowMs: bigint): (() => void) | undefined {
    const budget = this.#ownerBudget;
    if (budget === undefined) return undefined;
    const release = budget.take(line.owner, nowMs, line.standingKey);
    if (release === null) {
      throw new HandshakeError(
        'daily_budget_exhausted',
        `the line owner reached its daily maximum of ${budget.maxPerDay} new tabs with this seller`,
        { retryAfterSec: secondsToNextUtcDay(nowMs) },
      );
    }
    return release;
  }

  /** Step 6: this seller's own records. */
  #checkSelf(self: SelfRecords): { seller: SellerView; sellerAgent: AgentView } {
    const { seller, agent } = self;
    if (seller === null) throw new HandshakeError('seller_not_registered', 'this seller is not registered in the bureau');
    if (
      sessionPublicKey(self.keyId) === null ||
      !bytesEqual(self.publicKey, self.keyId.publicKey) ||
      !externalKeyIdEqual(seller.sessionKey, self.keyId)
    ) {
      throw new HandshakeError('seller_key_mismatch', 'the signer key is not the session key this seller registered');
    }
    if (agent === null || agent.status !== 'Active') throw new HandshakeError(...NO_GO.SellerNotActive);
    if (!bytesEqual(agent.ownerAccount, seller.owner)) {
      throw new HandshakeError('seller_owner_changed', 'this seller agent changed owner; register it again');
    }
    if (agent.agentWallet === null || !bytesEqual(agent.agentWallet, seller.wallet)) {
      throw new HandshakeError('seller_wallet_changed', 'this seller agent\'s wallet differs from its registered snapshot');
    }
    if (!keyBoundTo(self.keyRegistration, seller.owner, seller.sessionKey)) {
      throw new HandshakeError('seller_key_not_bound', 'this seller\'s session key is no longer bound in CIS-8');
    }
    return { seller, sellerAgent: agent };
  }

  /** Build the agreement, sign it, then sign the accept. */
  async #accept(p: ParsedHello, seller: SellerView): Promise<AcceptedHandshake> {
    const { signer } = this.#c;
    const nowMs = this.#now();
    const partial = { helloHash: toHex(helloHash(p.hello)), iat: Math.floor(nowMs / 1000) };
    const transcript = handshakeHash(p.hello, partial);
    const grace = (this.#c.graceMs ?? ((c: bigint) => c / 10n))(p.terms.cycleMs);
    const agreement: TabAgreementV1 = {
      genesis: this.#c.genesis,
      bureau: this.#c.bureau,
      lineId: p.lineId,
      sellerToken: this.#c.sellerToken,
      sellerWallet: seller.wallet,
      limit: p.terms.limit,
      cycleMs: p.terms.cycleMs,
      graceMs: grace < 0n ? 0n : grace > p.terms.cycleMs ? p.terms.cycleMs : grace,
      maxLanes: p.terms.maxLanes,
      priceScheduleHash: seller.policy.priceScheduleHash,
      termsHash: this.#c.termsHash,
      handshakeHash: transcript,
      nonce: randomU64(this.#randomBytes),
      expiry: BigInt(nowMs) + this.#agreementTtlMs,
    };
    const sellerSig = check64(await guard(signer.signAgreement(agreement), 'internal_error', 'signAgreement'), 'sellerSig');
    const accept: HandshakeAccept = { ...partial, agreement: toHex(encodeTabAgreementV1(agreement)), sellerSig: toHex(sellerSig) };
    const acceptSig = check64(await guard(signer.signAccept(accept), 'internal_error', 'signAccept'), 'accept signature');
    return {
      hello: p.hello,
      accept,
      acceptSig,
      agreement,
      handshakeHash: transcript,
      body: jcsString({ accept, sig: toHex(acceptSig) }),
    };
  }
}
