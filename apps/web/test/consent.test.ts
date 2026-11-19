import { decodeOpenLineParams, ed25519KeyId, fromHex, termsHash, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { checkVerificationRequest, ConsentError, openLine, openLineParameterHex, type ProofStage, proveEligibility } from '../src/lib/consent.js';
import { ApiError } from '../src/lib/http.js';
import { SponsoredTransactionMismatch } from '../src/lib/sponsored.js';
import { buildLineTerms, buyerResourceId, termsHashHex } from '../src/lib/terms.js';
import { WalletError } from '../src/wallet/port.js';
import { BUREAU_INDEX, FakeFacilitator, FakeVerifier, FakeWallet, NOW, OPEN_TX, OTHER, OWNER, SESSION_PUB, SPONSOR, verifierConfig, VRA_TX } from './fakes.js';

const terms = buildLineTerms({
  bureauIndex: BUREAU_INDEX,
  buyerToken: 7n,
  owner: OWNER,
  sessionKey: SESSION_PUB,
  lineLimit: 100_000_000n,
  perSellerMax: 25_000_000n,
  maxCycleMs: 86_400_000n,
  validUntil: BigInt(NOW + 30 * 86_400_000),
  nonce: 42n,
  expiry: BigInt(NOW + 1_800_000),
});

function setup() {
  const verifier = new FakeVerifier();
  const wallet = new FakeWallet();
  const facilitator = new FakeFacilitator();
  const stages: ProofStage[] = [];
  const prove = (tier: 0 | 1 | 2 = 0) =>
    proveEligibility(
      { verifier, wallet },
      { terms, credentialType: 'individual', tier, connectionId: 'opentab-web-test', verifierConfig, nowMs: () => NOW, onStage: (s) => stages.push(s) },
    );
  return { verifier, wallet, facilitator, stages, prove };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

describe('proveEligibility', () => {
  it('binds the request to the terms, asks the wallet, verifies and checks the attestation', async () => {
    const { verifier, wallet, stages, prove } = setup();
    const eligibility = await prove();
    expect(stages).toEqual(['request', 'wallet', 'verify', 'attest']);
    expect(verifier.calls).toEqual(['createRequest', 'verify', 'attest']);
    expect(verifier.created[0]).toMatchObject({ credentialType: 'individual', tier: 0, connectionId: 'opentab-web-test' });
    expect(wallet.presentationRequests).toHaveLength(1);
    expect(verifier.attested[0]?.vraTx).toBe(VRA_TX);
    expect(eligibility.attestation.termsHash).toEqual(termsHash(terms));
    expect(eligibility.ci).toBe(false);
  });

  it('forwards the verification request to the wallet unchanged', async () => {
    const { verifier, wallet, prove } = setup();
    verifier.tamperRequest = (r) => ({ ...r, verificationRequest: { ...(r.verificationRequest as object), extra: 'kept' } });
    await prove();
    expect(wallet.presentationRequests[0]).toMatchObject({ extra: 'kept' });
  });

  it('accepts a T1 attestation with a subject key', async () => {
    const { prove } = setup();
    const e = await prove(1);
    expect(e.attestation.tier).toBe(1);
  });

  it('marks an attestation by the flagged CI key', async () => {
    const { verifier, prove } = setup();
    verifier.ci = true;
    expect((await prove()).ci).toBe(true);
  });

  it.each([
    ['another context string', (r: Record<string, unknown>) => swapContext(r, 'ContextString', '00'.repeat(32))],
    ['another resource id', (r: Record<string, unknown>) => swapContext(r, 'ResourceID', buyerResourceId(8n))],
    ['another connection id', (r: Record<string, unknown>) => swapContext(r, 'ConnectionID', 'someone-else')],
  ])('stops before the wallet when the request carries %s', async (_n, mutate) => {
    const { verifier, wallet, prove } = setup();
    verifier.tamperRequest = (r) => ({ ...r, verificationRequest: mutate(r.verificationRequest as Record<string, unknown>) });
    const e = await rejection(prove());
    expect(e).toBeInstanceOf(ConsentError);
    expect((e as ConsentError).code).toBe('request_mismatch');
    expect(wallet.calls).not.toContain('requestPresentation');
  });

  it('stops when the attestor echoes other terms or tier', async () => {
    for (const tamper of [
      (r: Awaited<ReturnType<FakeVerifier['createRequest']>>) => ({ ...r, termsHash: '00'.repeat(32) }),
      (r: Awaited<ReturnType<FakeVerifier['createRequest']>>) => ({ ...r, tier: 1 as const }),
    ]) {
      const { verifier, wallet, prove } = setup();
      verifier.tamperRequest = tamper;
      expect(((await rejection(prove())) as ConsentError).code).toBe('request_mismatch');
      expect(wallet.calls).toHaveLength(0);
    }
  });

  it('stops on an expired verification request', async () => {
    const { verifier, prove } = setup();
    verifier.tamperRequest = (r) => ({ ...r, expiresAt: NOW });
    expect(((await rejection(prove())) as ConsentError).code).toBe('request_expired');
  });

  it('passes a wallet rejection through without calling the attestor again', async () => {
    const { verifier, wallet, prove } = setup();
    wallet.failPresentation = new WalletError('rejected', 'You declined the request in the wallet.');
    expect(await rejection(prove())).toBe(wallet.failPresentation);
    expect(verifier.calls).toEqual(['createRequest']);
  });

  it('passes a refused presentation through', async () => {
    const { verifier, prove } = setup();
    verifier.failVerify = new ApiError(422, 'presentation_rejected', 'refused');
    expect(((await rejection(prove())) as ApiError).code).toBe('presentation_rejected');
    expect(verifier.calls).not.toContain('attest');
  });

  it.each([
    ['another owner', { owner: fromHex('02'.repeat(32)) }, 'attestation_mismatch'],
    ['another terms hash', { termsHash: new Uint8Array(32) }, 'attestation_mismatch'],
    ['another bureau', { bureau: { index: 1n, subindex: 0n } }, 'attestation_mismatch'],
    ['another tier', { tier: 2 }, 'attestation_mismatch'],
    ['another request anchor', { vraTx: new Uint8Array(32) }, 'attestation_mismatch'],
    ['an expired validity', { validUntil: BigInt(NOW) }, 'attestation_expired'],
  ])('refuses an attestation with %s', async (_n, patch, code) => {
    const { verifier, prove } = setup();
    verifier.tamperAttestation = (a) => ({ ...a, ...patch });
    expect(((await rejection(prove())) as ConsentError).code).toBe(code);
  });

  it('refuses a signature that does not verify', async () => {
    const { verifier, prove } = setup();
    verifier.tamperResult = (r) => ({ ...r, signature: `${r.signature.slice(0, -2)}${r.signature.endsWith('00') ? '01' : '00'}` });
    expect(((await rejection(prove())) as ConsentError).code).toBe('attestation_signature');
  });

  it('refuses a key the attestor does not publish', async () => {
    const { verifier, prove } = setup();
    verifier.tamperResult = (r) => ({ ...r, attestorKey: '99'.repeat(32) });
    expect(((await rejection(prove())) as ConsentError).code).toBe('unknown_attestor');
  });

  it('refuses a mislabelled CI attestation', async () => {
    const { verifier, prove } = setup();
    verifier.ci = true;
    verifier.tamperResult = (r) => ({ ...r, ci: false });
    expect(((await rejection(prove())) as ConsentError).code).toBe('attestation_mismatch');
  });

  it('refuses a body that differs from the signed bytes', async () => {
    const { verifier, prove } = setup();
    verifier.tamperResult = (r) => ({ ...r, attestationBody: `00${r.attestationBody.slice(2)}` });
    expect(((await rejection(prove())) as ConsentError).code).toBe('attestation_mismatch');
  });
});

describe('openLine', () => {
  it('sends the exact OpenLineParams through the sponsor and the wallet', async () => {
    const { wallet, facilitator, prove } = setup();
    const eligibility = await prove();
    const built: unknown[] = [];
    const result = await openLine(
      { facilitator, wallet },
      { terms, sessionKey: ed25519KeyId(SESSION_PUB), eligibility, sender: OWNER, nowMs: NOW, onBuilt: (s) => built.push(s) },
    );
    expect(result.txHash).toBe(OPEN_TX);
    expect(result.summary.sponsor).toBe(SPONSOR);
    expect(built).toHaveLength(1);
    const request = facilitator.requests[0];
    expect(request).toMatchObject({ sender: OWNER, entrypoint: 'openLine', contract: { index: BUREAU_INDEX.toString(), subindex: '0' } });
    const params = decodeOpenLineParams(fromHex(request?.parameter ?? ''));
    expect(toHex(termsHash(params.terms))).toBe(termsHashHex(terms));
    expect(params.attestationSig).toEqual(eligibility.attestationSig);
    expect(request?.parameter).toBe(openLineParameterHex(terms, ed25519KeyId(SESSION_PUB), eligibility));
    expect(wallet.sponsored[0]?.sender).toBe(OWNER);
  });

  it('never shows the wallet a transaction that differs from the request', async () => {
    const { wallet, facilitator, prove } = setup();
    const eligibility = await prove();
    for (const tamper of [
      (j: Record<string, unknown>) => ({ ...j, payload: { ...(j['payload'] as object), message: '00' } }),
      (j: Record<string, unknown>) => ({ ...j, payload: { ...(j['payload'] as object), amount: '1' } }),
      (j: Record<string, unknown>) => ({ ...j, header: { ...(j['header'] as object), sender: OTHER } }),
    ]) {
      facilitator.tamper = tamper;
      const e = await rejection(openLine({ facilitator, wallet }, { terms, sessionKey: ed25519KeyId(SESSION_PUB), eligibility, sender: OWNER, nowMs: NOW }));
      expect(e).toBeInstanceOf(SponsoredTransactionMismatch);
    }
    expect(wallet.calls).not.toContain('sendSponsored');
  });

  it('passes a wallet rejection and a bad hash through', async () => {
    const { wallet, facilitator, prove } = setup();
    const eligibility = await prove();
    const args = { terms, sessionKey: ed25519KeyId(SESSION_PUB), eligibility, sender: OWNER, nowMs: NOW };
    wallet.failSponsored = new WalletError('rejected', 'declined');
    expect(await rejection(openLine({ facilitator, wallet }, args))).toBe(wallet.failSponsored);
    wallet.failSponsored = null;
    wallet.txHash = 'not-a-hash';
    expect(((await rejection(openLine({ facilitator, wallet }, args))) as WalletError).code).toBe('failed');
  });
});

describe('checkVerificationRequest', () => {
  const good = {
    type: 'ConcordiumVerificationRequestV1',
    context: {
      type: 'ConcordiumUnfilledContextInformationV1',
      given: [
        { label: 'ContextString', context: 'aa' },
        { label: 'ResourceID', context: 'r' },
        { label: 'ConnectionID', context: 'c' },
      ],
      requested: ['BlockHash'],
    },
    subjectClaims: [{}],
    transactionRef: VRA_TX,
  };
  const expected = { termsHash: 'aa', resourceId: 'r', connectionId: 'c' };

  it('returns the anchor transaction', () => {
    expect(checkVerificationRequest(good, expected)).toBe(VRA_TX);
  });

  it('refuses duplicated context items, extra requested context and malformed requests', () => {
    const dup = { ...good, context: { ...good.context, given: [...good.context.given, { label: 'ContextString', context: 'aa' }] } };
    expect(() => checkVerificationRequest(dup, expected)).toThrow(ConsentError);
    const extra = { ...good, context: { ...good.context, requested: ['BlockHash', 'Nonce'] } };
    expect(() => checkVerificationRequest(extra, expected)).toThrow(ConsentError);
    expect(() => checkVerificationRequest({ ...good, transactionRef: 'xyz' }, expected)).toThrow(ConsentError);
    expect(() => checkVerificationRequest(null, expected)).toThrow(ConsentError);
  });
});

function swapContext(request: Record<string, unknown>, label: string, value: string): Record<string, unknown> {
  const context = request['context'] as { given: { label: string; context: string }[] };
  return { ...request, context: { ...context, given: context.given.map((g) => (g.label === label ? { label, context: value } : g)) } };
}
