import { ed25519PublicKey, ed25519Sign, ed25519Verify, jcs, sha256, toHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  createDrpHandler,
  type DrpCase,
  DrpClaimantError,
  type DrpClaimantSigner,
  type DrpPackResponse,
  type DrpRequestV1,
  encodeDrpRequestV1,
  parseCase,
  parseDrpAuthHeader,
  requestDrpPack,
} from '../src/index.js';
import { BUREAU, GENESIS, KEY_2, NOW, OTHER_SEED, SELLER_SEED, SELLER_TOKEN, world } from './fixtures.js';

const URL_ = 'https://bureau.opentab.example/v1/drp/packs';

/** A claimant signer with the same shape as keyd's seller signer (`signDrpRequest`), over a TEST-ONLY seed. */
function signer(seed: Uint8Array, seen: DrpRequestV1[] = []): DrpClaimantSigner {
  return {
    async signDrpRequest(request) {
      seen.push(request);
      return ed25519Sign(encodeDrpRequestV1(request), seed);
    },
  };
}

interface Sent {
  readonly header: string | null;
  readonly body: Uint8Array;
  readonly contentType: string | null;
}

/** The route over the fake chain, as a fetch; records what each request carried. */
function route(chain = world().chain, wrap?: (res: Response) => Promise<Response>): { fetch: typeof fetch; sent: Sent[] } {
  const handle = createDrpHandler({ chain, bureau: BUREAU, now: () => NOW });
  const sent: Sent[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = new Uint8Array(await req.clone().arrayBuffer());
    sent.push({ header: req.headers.get('CCD-TAB-DRP'), body, contentType: req.headers.get('content-type') });
    const res = await handle(req);
    return wrap === undefined ? res : wrap(res);
  }) as typeof fetch;
  return { fetch: f, sent };
}

async function refusal(p: Promise<unknown>): Promise<{ code: string; status: number | null }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DrpClaimantError) return { code: e.code, status: e.status };
    throw e;
  }
  throw new Error('expected a DrpClaimantError');
}

describe('requestDrpPack (the claimant seller’s side of the route)', () => {
  it('signs the exact body with the claimant key, and checks the pack against its key and the case', async () => {
    const { chain, caseFile } = world();
    const r = route(chain);
    const seen: DrpRequestV1[] = [];
    const got = await requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED, seen), bureau: BUREAU, fetch: r.fetch, now: () => NOW });
    expect(got.anchored).toBe(false);
    expect(got.root).toBe(got.pack.integrity.root);
    expect(got.key).toMatch(/^[0-9a-f]{64}$/);
    expect(got.pack.caseHash).toBe(parseCase(caseFile).caseHash);
    expect(got.pack.claimant.sellerToken).toBe(SELLER_TOKEN.toString());
    expect(toHex(got.bytes)).toBe(toHex(jcs(got.pack)));

    // One request: the RFC 8785 bytes of the case, bound by body_hash, signed over the 126 bytes.
    expect(r.sent).toHaveLength(1);
    const sent = r.sent[0]!;
    expect(sent.contentType).toBe('application/json');
    expect(toHex(sent.body)).toBe(toHex(jcs(caseFile)));
    const header = parseDrpAuthHeader(sent.header);
    expect(header).not.toBeNull();
    expect(toHex(header!.request.bodyHash)).toBe(toHex(sha256(sent.body)));
    expect(header!.request.sellerToken).toBe(SELLER_TOKEN);
    expect(header!.request.issuedAt).toBe(BigInt(NOW));
    expect(toHex(header!.request.genesis)).toBe(toHex(GENESIS));
    expect(ed25519Verify(header!.sig, header!.bytes, ed25519PublicKey(SELLER_SEED))).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it('uses a fresh nonce for every request', async () => {
    const { chain, caseFile } = world();
    const r = route(chain);
    const seen: DrpRequestV1[] = [];
    await requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED, seen), bureau: BUREAU, fetch: r.fetch, now: () => NOW });
    await requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED, seen), bureau: BUREAU, fetch: r.fetch, now: () => NOW });
    expect(seen).toHaveLength(2);
    expect(toHex(seen[0]!.nonce)).not.toBe(toHex(seen[1]!.nonce));
    expect(seen.every((s) => s.nonce.length === 16 && s.nonce.some((b) => b !== 0))).toBe(true);
  });

  it('refuses an invalid case before signing anything', async () => {
    const seen: DrpRequestV1[] = [];
    const r = route();
    const bad = { format: 'DRP-1/case', claimantSellerToken: SELLER_TOKEN.toString(), defaults: [] } as unknown as DrpCase;
    expect(await refusal(requestDrpPack({ url: URL_, case: bad, signer: signer(SELLER_SEED, seen), bureau: BUREAU, fetch: r.fetch, now: () => NOW }))).toEqual({ code: 'invalid_case', status: null });
    expect(seen).toEqual([]);
    expect(r.sent).toEqual([]);
  });

  it('passes the route’s refusal code and status on', async () => {
    const { chain, caseFile } = world();
    // Another seller's key: the route answers 401 unauthorized.
    expect(await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(OTHER_SEED), bureau: BUREAU, fetch: route(chain).fetch, now: () => NOW }))).toEqual({
      code: 'unauthorized',
      status: 401,
    });
    // One owner account only: no pattern, no pack.
    const single: DrpCase = { ...caseFile, defaults: caseFile.defaults.filter((d) => d.tabId !== '3') };
    expect(await refusal(requestDrpPack({ url: URL_, case: single, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: route(chain).fetch, now: () => NOW }))).toEqual({
      code: 'no_malpractice_pattern',
      status: 422,
    });
  });

  it('refuses a pack that does not verify against its key, or that answers another case', async () => {
    const { chain, caseFile } = world();
    const tamper = (patch: (a: DrpPackResponse) => DrpPackResponse) => async (res: Response) => {
      if (res.status !== 200) return res;
      const a = (await res.json()) as DrpPackResponse;
      return new Response(JSON.stringify(patch(a)), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const changed = route(chain, tamper((a) => ({ ...a, pack: { ...a.pack, pattern: { ...a.pack.pattern, unpaidMicroCcd: '1' } } })));
    expect((await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: changed.fetch, now: () => NOW }))).code).toBe('invalid_pack');
    const otherKey = route(chain, tamper((a) => ({ ...a, key: toHex(KEY_2) })));
    expect((await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: otherKey.fetch, now: () => NOW }))).code).toBe('invalid_pack');
    const otherCase = route(chain, tamper((a) => ({ ...a, pack: { ...a.pack, caseHash: toHex(sha256(utf8('another case'))) } })));
    expect((await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: otherCase.fetch, now: () => NOW }))).code).toBe('invalid_pack');
    const lying = route(chain, tamper((a) => ({ ...a, anchored: true })));
    expect((await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: lying.fetch, now: () => NOW }))).code).toBe('invalid_response');
  });

  it('refuses a genuine pack that answers another case of the same claimant', async () => {
    const { chain, caseFile } = world();
    // A real pack for a smaller case (tabs 1 and 3: still two owner accounts) verifies against its key...
    const smaller: DrpCase = { ...caseFile, defaults: caseFile.defaults.filter((d) => d.tabId !== '2') };
    let answer = '';
    const capture = route(chain, async (res) => {
      answer = await res.clone().text();
      return res;
    });
    const other = await requestDrpPack({ url: URL_, case: smaller, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: capture.fetch, now: () => NOW });
    expect(other.pack.caseHash).not.toBe(parseCase(caseFile).caseHash);
    // ...but it is not the pack for this case.
    const replay = (async () => new Response(answer, { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    expect(await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: replay, now: () => NOW }))).toEqual({
      code: 'invalid_pack',
      status: 200,
    });
  });

  it('reports an unreachable route and an answer that is not JSON', async () => {
    const { caseFile } = world();
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: down, now: () => NOW }))).toEqual({ code: 'route_unreachable', status: null });
    const html = (async () => new Response('<html>', { status: 502 })) as unknown as typeof fetch;
    expect(await refusal(requestDrpPack({ url: URL_, case: caseFile, signer: signer(SELLER_SEED), bureau: BUREAU, fetch: html, now: () => NOW }))).toEqual({ code: 'invalid_response', status: 502 });
  });
});
