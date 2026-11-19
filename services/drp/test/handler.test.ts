import { fromHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { createDrpHandler, type DrpHandlerOptions, type DrpLogger, type DrpPackResponse, verifyPack } from '../src/index.js';
import { BUREAU, KEY_1, NOW, OTHER_SEED, personalStrings, signedHeader, txHash, world, type FakeChain } from './fixtures.js';

interface Harness {
  readonly chain: FakeChain;
  readonly lines: string[];
  readonly handle: (req: Request) => Promise<Response>;
  readonly post: (body: unknown, header?: string | null, extra?: Record<string, string>) => Promise<Response>;
}

function harness(extra: Partial<DrpHandlerOptions> = {}): Harness & { caseFile: ReturnType<typeof world>['caseFile'] } {
  const { chain, caseFile } = world();
  const lines: string[] = [];
  const log: DrpLogger = (level, msg, fields) => lines.push(JSON.stringify({ level, msg, ...fields }));
  const handle = createDrpHandler({ chain, bureau: BUREAU, now: () => NOW, newKey: () => KEY_1, log, ...extra });
  const post = (body: unknown, header?: string | null, headers: Record<string, string> = {}) => {
    const bytes = typeof body === 'string' ? utf8(body) : utf8(JSON.stringify(body));
    const h = header === undefined ? signedHeader(bytes) : header;
    return handle(
      new Request('https://bureau.opentab.example/v1/drp/packs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(h === null ? {} : { 'CCD-TAB-DRP': h }), ...headers },
        body: bytes,
      }),
    );
  };
  return { chain, caseFile, lines, handle, post };
}

async function errorOf(res: Response): Promise<{ status: number; error: string; body: Record<string, unknown> }> {
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, error: String(body['error']), body };
}

describe('createDrpHandler', () => {
  it('issues the pack and its key to the claimant, uncached', async () => {
    const h = harness();
    const res = await h.post(h.caseFile);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const answer = (await res.json()) as DrpPackResponse;
    expect(answer.anchored).toBe(false);
    expect(answer.key).toMatch(/^[0-9a-f]{64}$/);
    const verified = await verifyPack(answer.pack, fromHex(answer.key, 32), { expectedRoot: answer.pack.integrity.root });
    expect(verified.ok).toBe(true);
    expect(answer.pack.readyForAuthority).toBe(true);
  });

  it('never writes personal data to its logs', async () => {
    const h = harness();
    await h.post(h.caseFile);
    await h.post({ ...h.caseFile, defaults: [{ tabId: '1', reportTx: txHash('r1') }] });
    await h.post(h.caseFile, signedHeader(utf8(JSON.stringify(h.caseFile)), { seed: OTHER_SEED }));
    const text = h.lines.join('\n');
    expect(h.lines.length).toBeGreaterThanOrEqual(3);
    for (const s of personalStrings(h.chain)) expect(text).not.toContain(s);
    expect(text).not.toContain(txHash('r1'));
    expect(text).not.toContain('"tabId"');
  });

  it('refuses a request without a valid claimant signature', async () => {
    const h = harness();
    expect(await errorOf(await h.post(h.caseFile, null))).toMatchObject({ status: 401, error: 'unauthorized' });
    const bytes = utf8(JSON.stringify(h.caseFile));
    expect(await errorOf(await h.post(h.caseFile, signedHeader(bytes, { seed: OTHER_SEED })))).toMatchObject({ status: 401, error: 'unauthorized' });
    expect(await errorOf(await h.post(h.caseFile, signedHeader(bytes, { issuedAt: NOW - 61_000 })))).toMatchObject({ status: 401, error: 'unauthorized' });
    expect(h.chain.calls.filter((c) => c !== 'sellerOf')).toEqual([]);
  });

  it('refuses a replayed request', async () => {
    const h = harness();
    const header = signedHeader(utf8(JSON.stringify(h.caseFile)));
    expect((await h.post(h.caseFile, header)).status).toBe(200);
    expect(await errorOf(await h.post(h.caseFile, header))).toMatchObject({ status: 409, error: 'replayed' });
  });

  it('refuses a case for another claimant than the signer', async () => {
    const h = harness();
    const forOther = { ...h.caseFile, claimantSellerToken: '13' };
    expect(await errorOf(await h.post(forOther))).toMatchObject({ status: 403, error: 'claimant_mismatch' });
  });

  it('refuses a tab of another seller', async () => {
    const h = harness();
    const body = { ...h.caseFile, defaults: [...h.caseFile.defaults, { tabId: '4', reportTx: txHash('r4') }] };
    expect(await errorOf(await h.post(body))).toMatchObject({ status: 403, error: 'not_claimant_tab' });
  });

  it('withholds the pack when there is no malpractice pattern, showing only the checklist', async () => {
    const h = harness();
    const res = await errorOf(await h.post({ ...h.caseFile, defaults: [{ tabId: '1', reportTx: txHash('r1') }] }));
    expect(res).toMatchObject({ status: 422, error: 'no_malpractice_pattern' });
    expect(res.body['pack']).toBeUndefined();
    expect(res.body['legalBasis']).toContainEqual({ id: 'pattern_across_accounts', status: 'not_met', required: true });
  });

  it('refuses invalid cases and unknown reports', async () => {
    const h = harness();
    expect(await errorOf(await h.post('{"format":"DRP-1/case"}'))).toMatchObject({ status: 400, error: 'invalid_case' });
    const unknown = { ...h.caseFile, defaults: [{ tabId: '1', reportTx: txHash('nope') }, { tabId: '3', reportTx: txHash('r3') }] };
    expect(await errorOf(await h.post(unknown))).toMatchObject({ status: 422, error: 'report_not_found' });
  });

  it('refuses wrong methods, media types and oversized bodies', async () => {
    const h = harness();
    expect((await h.handle(new Request('https://x.example/', { method: 'GET' }))).status).toBe(405);
    expect((await h.post(h.caseFile, undefined, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await h.post('x'.repeat(16 * 1024 + 1))).status).toBe(413);
  });

  it('answers 503 when the chain is down', async () => {
    const h = harness();
    h.chain.failWith = new Error('UNAVAILABLE');
    expect(await errorOf(await h.post(h.caseFile))).toMatchObject({ status: 503, error: 'chain_unavailable' });
  });

  it('anchors the root when an anchor signer is configured', async () => {
    const payloads: string[] = [];
    const h = harness({
      anchor: {
        registerData: async (payload) => {
          payloads.push(Buffer.from(payload).toString('hex'));
          return { txHash: txHash('anchor') };
        },
      },
    });
    const answer = (await (await h.post(h.caseFile)).json()) as DrpPackResponse;
    expect(answer.anchored).toBe(true);
    expect(answer.pack.integrity.anchor.txHash).toBe(txHash('anchor'));
    expect(payloads).toEqual([answer.pack.integrity.anchor.payload]);
    expect((await verifyPack(answer.pack, fromHex(answer.key, 32))).ok).toBe(true);
  });

  it('still issues the pack when the anchor fails', async () => {
    const h = harness({ anchor: { registerData: async () => Promise.reject(new Error('insufficient funds')) } });
    const answer = (await (await h.post(h.caseFile)).json()) as DrpPackResponse;
    expect(answer.anchored).toBe(false);
    expect(h.lines.some((l) => l.includes('drp anchor failed'))).toBe(true);
  });

  it('limits packs built at once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({ maxInFlight: 1 });
    const slowEvidence = h.chain.accountEvidence.bind(h.chain);
    h.chain.accountEvidence = async (a: string) => {
      await gate;
      return slowEvidence(a);
    };
    const first = h.post(h.caseFile);
    await new Promise((r) => setTimeout(r, 10));
    expect((await h.post(h.caseFile)).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
  });
});
