import { describe, expect, it } from 'vitest';
import { VerifierError } from '../src/errors.js';
import { DEFAULT_POLICY, requestedClaims } from '../src/policy.js';
import {
  checkPresentationContext,
  checkRequestContext,
  contextValue,
  credIdFromDid,
  idpFromDid,
  parsePresentation,
  parseVerificationRequest,
  type PresentationJson,
  singleCredential,
  type VerificationRequestJson,
} from '../src/v1.js';
import { CRED_ID, makePresentation, NOW } from './helpers.js';

const BINDING = { contextString: 'ab'.repeat(32), resourceId: 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:x' };
const BLOCK = 'cd'.repeat(32);

function request(): VerificationRequestJson {
  return {
    type: 'ConcordiumVerificationRequestV1',
    context: {
      type: 'ConcordiumUnfilledContextInformationV1',
      given: [
        { label: 'Nonce', context: '11'.repeat(32) },
        { label: 'ConnectionID', context: 'wc' },
        { label: 'ResourceID', context: BINDING.resourceId },
        { label: 'ContextString', context: BINDING.contextString },
      ],
      requested: ['BlockHash'],
    },
    subjectClaims: requestedClaims(DEFAULT_POLICY, 'individual', 1, NOW + 90 * 86_400_000, NOW),
    transactionRef: 'ef'.repeat(32),
  };
}

function presentation(): PresentationJson {
  return makePresentation(request(), BLOCK);
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof VerifierError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('parseVerificationRequest', () => {
  it('parses a request and builds the SDK object', () => {
    const parsed = parseVerificationRequest(request());
    expect(parsed.sdk.transactionRef.toJSON()).toBe('ef'.repeat(32));
    expect(parsed.sdk.subjectClaims[0]?.issuers.map((i) => i.index)).toEqual([0, 3, 5]);
  });

  const bad: Array<[string, (r: Record<string, unknown> & VerificationRequestJson) => void]> = [
    ['an unknown top-level field', (r) => void (r['extra'] = 1)],
    ['an unknown claim field', (r) => void ((r.subjectClaims[0] as unknown as Record<string, unknown>)['x'] = 1)],
    ['a mainnet issuer', (r) => void (r.subjectClaims[0]!.issuers = ['did:ccd:mainnet:idp:0'])],
    ['an uppercase transaction ref', (r) => void (r.transactionRef = 'EF'.repeat(32))],
    ['an unknown attribute tag', (r) => void ((r.subjectClaims[0]!.statements[0] as { attributeTag: string }).attributeTag = 'height')],
    ['an oversized set', (r) => { const s = r.subjectClaims[0]!.statements[2]!; if (s.type === 'AttributeInSet') s.set = Array.from({ length: 65 }, () => 'AT'); }],
    ['an oversized context value', (r) => void (r.context.given[0]!.context = 'x'.repeat(1025))],
    ['too many context items', (r) => void (r.context.given = Array.from({ length: 9 }, () => ({ label: 'Nonce' as const, context: 'x' })))],
    ['numeric attribute values', (r) => void ((r.subjectClaims[0]!.statements[0] as { lower: unknown }).lower = 18000101)],
  ];
  it.each(bad)('rejects %s', (_n, mutate) => {
    const r = request() as Record<string, unknown> & VerificationRequestJson;
    mutate(r);
    expect(code(() => parseVerificationRequest(r))).toBe('bad_verification_request');
  });

  it('reports a malformed answer from the service as 502', () => {
    try {
      parseVerificationRequest({}, 502);
    } catch (e) {
      expect((e as VerifierError).status).toBe(502);
    }
  });
});

describe('parsePresentation', () => {
  it('parses an account-credential presentation', () => {
    const parsed = parsePresentation(presentation());
    expect(parsed.sdk.verifiableCredential).toHaveLength(1);
  });

  const bad: Array<[string, (p: PresentationJson) => void]> = [
    ['an identity-based credential', (p) => void ((p.verifiableCredential[0]!.type as string[])[2] = 'ConcordiumIdBasedCredential')],
    ['an unknown field', (p) => void ((p as unknown as Record<string, unknown>)['holder'] = 'x')],
    ['a mainnet credential', (p) => void (p.verifiableCredential[0]!.credentialSubject.id = `did:ccd:mainnet:cred:${CRED_ID}`)],
    ['a short credential id', (p) => void (p.verifiableCredential[0]!.credentialSubject.id = 'did:ccd:testnet:cred:abcd')],
    ['a non-hex proof', (p) => void (p.verifiableCredential[0]!.proof.proofValue = 'zz')],
    ['an oversized proof', (p) => void (p.verifiableCredential[0]!.proof.proofValue = '00'.repeat(131_073))],
    ['an oversized revealed value', (p) => void ((p.verifiableCredential[0]!.credentialSubject.statement[3] as { attributeValue: string }).attributeValue = 'x'.repeat(65))],
    ['a RevealAttribute statement (must be AttributeValue)', (p) => void (p.verifiableCredential[0]!.credentialSubject.statement[3] = { type: 'RevealAttribute', attributeTag: 'idDocNo' } as never)],
    ['no credentials', (p) => void (p.verifiableCredential = [])],
    ['five credentials', (p) => void (p.verifiableCredential = Array.from({ length: 5 }, () => p.verifiableCredential[0]!))],
    ['a wrong weak-link proof type', (p) => void ((p.proof as { type: string }).type = 'Other')],
  ];
  it.each(bad)('rejects %s', (_n, mutate) => {
    const p = presentation();
    mutate(p);
    expect(code(() => parsePresentation(p))).toBe('bad_presentation');
  });

  it('rejects non-objects', () => {
    for (const v of [null, 'x', 1, [], undefined]) expect(code(() => parsePresentation(v))).toBe('bad_presentation');
  });
});

describe('context binding', () => {
  it('accepts a request bound to the terms', () => {
    expect(code(() => checkRequestContext(request(), BINDING))).toBe('no error');
    expect(checkPresentationContext(request(), presentation())).toBe(BLOCK);
  });

  const badRequest: Array<[string, (r: VerificationRequestJson) => void]> = [
    ['a tampered context string', (r) => void (r.context.given[3]!.context = 'cd'.repeat(32))],
    ['another resource id', (r) => void (r.context.given[2]!.context = 'other')],
    ['a missing context string', (r) => void r.context.given.pop()],
    ['a duplicated context string', (r) => void r.context.given.splice(0, 1, { label: 'ContextString', context: BINDING.contextString })],
    ['an extra payment hash', (r) => void r.context.given.push({ label: 'PaymentHash', context: '00' })],
    ['no requested block hash', (r) => void (r.context.requested = [])],
    ['an extra requested label', (r) => void r.context.requested.push('Nonce')],
  ];
  it.each(badRequest)('request: refuses %s', (_n, mutate) => {
    const r = request();
    mutate(r);
    expect(code(() => checkRequestContext(r, BINDING))).toBe('context_mismatch');
  });

  const badPresentation: Array<[string, (p: PresentationJson) => void]> = [
    ['a changed nonce', (p) => void (p.presentationContext.given[0]!.context = '22'.repeat(32))],
    ['a dropped item', (p) => void p.presentationContext.given.pop()],
    ['a duplicated item', (p) => void p.presentationContext.given.splice(1, 1, p.presentationContext.given[0]!)],
    ['no block hash', (p) => void (p.presentationContext.requested = [])],
    ['a non-hex block hash', (p) => void (p.presentationContext.requested[0]!.context = 'zz'.repeat(32))],
    ['another requested label', (p) => void (p.presentationContext.requested[0]!.label = 'Nonce')],
  ];
  it.each(badPresentation)('presentation: refuses %s', (_n, mutate) => {
    const p = presentation();
    mutate(p);
    expect(code(() => checkPresentationContext(request(), p))).toBe('context_mismatch');
  });

  it('contextValue needs exactly one item', () => {
    expect(contextValue([{ label: 'Nonce', context: 'a' }], 'Nonce')).toBe('a');
    expect(code(() => contextValue([], 'Nonce'))).toBe('context_mismatch');
  });
});

describe('credential helpers', () => {
  it('extracts ids and refuses others', () => {
    expect(credIdFromDid(`did:ccd:testnet:cred:${CRED_ID}`)).toBe(CRED_ID);
    expect(idpFromDid('did:ccd:testnet:idp:4')).toBe(4);
    expect(code(() => credIdFromDid('did:ccd:testnet:cred:00'))).toBe('bad_presentation');
    expect(code(() => idpFromDid('did:ccd:testnet:idp:01'))).toBe('bad_presentation');
  });

  it('singleCredential refuses several credentials', () => {
    const p = presentation();
    p.verifiableCredential.push(p.verifiableCredential[0]!);
    expect(code(() => singleCredential(p))).toBe('statements_mismatch');
  });
});
