/**
 * A fake AAuth agent provider, reached through an injected fetch: metadata, JWKS, and an enrolment
 * endpoint that checks the request's `hwk` signature (the format of the Concordium provider) and
 * issues a token to the keys it is told are eligible. Every key here is TEST-ONLY.
 */
import {
  aauthPartsFor,
  aauthSignatureBase,
  type AAuthSigningRequest,
  accountAddressToBase58,
  agentCaip19,
  base64urlDecode,
  base64urlEncode,
  bytesEqual,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8004,
  toHex,
  utf8,
} from '@opentab/codec';
import { type AAuthSigner, parseDictionary } from '../src/index.js';

export const ISSUER = 'https://aauth.test';
export const T0 = 1_800_000_000_000;

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab TEST-ONLY seed: ${label}`));
}

export const PROVIDER_SEED = testSeed('aauth provider key');
export const AGENT_SEED = testSeed('aauth agent key');
export const AGENT_PUB = ed25519PublicKey(AGENT_SEED);
/** Not a real account. */
export const OWNER = sha256(utf8('opentab test bytes: aauth badge owner'));

export class Clock {
  ms = T0;
  readonly now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

const b64urlJson = (v: unknown): string => base64urlEncode(utf8(JSON.stringify(v)));

/** A compact JWS over `payload` with `header`, signed by `seed`. */
export function jws(header: Record<string, unknown>, payload: Record<string, unknown>, seed = PROVIDER_SEED): string {
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  return `${input}.${base64urlEncode(ed25519Sign(utf8(input), seed))}`;
}

export interface TokenOptions {
  readonly key?: Uint8Array;
  readonly badge?: bigint;
  readonly owner?: Uint8Array;
  readonly iatS?: number;
  readonly header?: Record<string, unknown>;
  readonly claims?: Record<string, unknown>;
  readonly seed?: Uint8Array;
}

/** An agent token as the Concordium provider issues it. */
export function issueToken(nowMs: number, o: TokenOptions = {}): string {
  const iat = o.iatS ?? Math.floor(nowMs / 1000);
  const badge = o.badge ?? 1533n;
  return jws(
    { alg: 'Ed25519', typ: 'aa-agent+jwt', kid: 'k1', ...o.header },
    {
      dwk: 'aauth-agent.json',
      cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(o.key ?? AGENT_PUB), alg: 'Ed25519' } },
      concordium: {
        network: TESTNET_CAIP2,
        owner: accountAddressToBase58(o.owner ?? OWNER),
        badge: agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, badge),
        cis8: { namespace: 'ccdtab:session-v1', key_type: 'ed25519' },
      },
      iss: ISSUER,
      sub: `aauth:badge-${badge}@aauth.test`,
      jti: `jti-${iat}-${badge}`,
      iat,
      exp: iat + 3600,
      ...o.claims,
    },
    o.seed ?? PROVIDER_SEED,
  );
}

/** A signer over a seed, standing in for keyd's buyer signer. */
export function seedSigner(seed = AGENT_SEED): AAuthSigner & { calls: AAuthSigningRequest[] } {
  const calls: AAuthSigningRequest[] = [];
  return {
    calls,
    publicKey: () => Promise.resolve(ed25519PublicKey(seed)),
    signAAuthRequest: (request) => {
      calls.push(request);
      return Promise.resolve(ed25519Sign(aauthSignatureBase(aauthPartsFor(request, ed25519PublicKey(seed))), seed));
    },
  };
}

export interface FakeProviderOptions {
  readonly clock: Clock;
  /** The keys (hex) the chain would let enrol, and their badge. */
  readonly eligible?: Map<string, bigint>;
}

/** The fake provider and its fetch. `mode` changes what the enrolment endpoint answers. */
export class FakeProvider {
  readonly clock: Clock;
  readonly eligible: Map<string, bigint>;
  mode: 'ok' | 'down' | 'html' = 'ok';
  /** Issue tokens for this key instead of the enrolling one (a misbehaving provider). */
  issueKey: Uint8Array | null = null;
  enrolments = 0;
  jwksFetches = 0;
  readonly seen = new Set<string>();
  /** The last enrolment body. */
  lastBody: Record<string, unknown> | null = null;
  jwks: Record<string, unknown>;

  constructor(o: FakeProviderOptions) {
    this.clock = o.clock;
    this.eligible = o.eligible ?? new Map([[toHex(AGENT_PUB), 1533n]]);
    this.jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'k1', use: 'sig', alg: 'Ed25519', x: base64urlEncode(ed25519PublicKey(PROVIDER_SEED)) }] };
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== ISSUER) throw new TypeError('fetch failed');
    if (this.mode === 'down') throw new TypeError('fetch failed');
    if (req.method === 'GET' && url.pathname === '/.well-known/aauth-agent.json') {
      return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/aauth/jwks.json`, name: 'fake' });
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/aauth/jwks.json') {
      this.jwksFetches++;
      return Response.json(this.jwks);
    }
    if (req.method === 'POST' && url.pathname === '/.well-known/aauth/enroll') return this.#enroll(req, url);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  async #enroll(req: Request, url: URL): Promise<Response> {
    this.enrolments++;
    if (this.mode === 'html') return new Response('<html>bad gateway</html>', { status: 502 });
    const body = new Uint8Array(await req.arrayBuffer());
    const refuse = (why: string): Response => new Response(JSON.stringify({ error: 'invalid_signature' }), { status: 401, headers: { 'signature-error': why } });
    const key = parseDictionary(req.headers.get('signature-key') ?? '').get('sig');
    if (key === undefined || key.kind !== 'item' || typeof key.value !== 'object' || !('token' in key.value) || key.value.token !== 'hwk') return refuse('error=invalid_key');
    const x = key.params.get('x');
    if (typeof x !== 'string') return refuse('error=invalid_key');
    const pub = base64urlDecode(x);
    const input = parseDictionary(req.headers.get('signature-input') ?? '').get('sig');
    const created = input?.params.get('created');
    if (typeof created !== 'number' || Math.abs(created - Math.floor(this.clock.ms / 1000)) > 60) return refuse('error=invalid_input');
    const sig = parseDictionary(req.headers.get('signature') ?? '').get('sig');
    if (sig === undefined || sig.kind !== 'item' || !(sig.value instanceof Uint8Array)) return refuse('error=invalid_signature');
    const digest = parseDictionary(req.headers.get('content-digest') ?? '').get('sha-256');
    if (digest === undefined || digest.kind !== 'item' || !(digest.value instanceof Uint8Array) || !bytesEqual(digest.value, sha256(body))) return refuse('error=invalid_digest');
    const expectedInput = 'sig=("@method" "@authority" "@path" "content-type" "content-digest" "signature-key");created=' + created;
    if (req.headers.get('signature-input') !== expectedInput) return refuse('error=invalid_input');
    const base = aauthSignatureBase({
      method: 'POST',
      authority: url.host,
      path: url.pathname,
      query: null,
      contentType: req.headers.get('content-type'),
      contentDigest: sha256(body),
      created,
      signatureKey: { scheme: 'hwk', publicKey: pub },
    });
    if (!ed25519Verify(sig.value, base, pub)) return refuse('error=invalid_signature');
    const sigHex = toHex(sig.value);
    if (this.seen.has(sigHex)) return refuse('error=replay');
    this.seen.add(sigHex);
    this.lastBody = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
    const badge = this.eligible.get(toHex(pub));
    if (badge === undefined) return Response.json({ error: 'not_eligible', reason: 'no_badge', detail: 'no live badge links this key' }, { status: 403 });
    const agent_token = issueToken(this.clock.ms, { key: this.issueKey ?? pub, badge });
    return Response.json({ agent_token, token_type: 'aa-agent+jwt', expires_in: 3600, agent: `aauth:badge-${badge}@aauth.test` });
  }
}
