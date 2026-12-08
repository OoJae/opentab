import { AccountAddress } from '@concordium/web-sdk';
import { statementsHash, termsHash, toHex } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { VerifierError } from '../src/errors.js';
import { attest } from '../src/flows/attest.js';
import { createVerificationRequest } from '../src/flows/createRequest.js';
import { verifyPresentation } from '../src/flows/verify.js';
import { DEFAULT_POLICY, requestedClaims } from '../src/policy.js';
import {
  agent,
  evidence,
  makeEnv,
  makePresentation,
  makeTerms,
  NOW,
  OTHER_OWNER,
  OWNER,
  prepareLine,
  refusal,
  termsHex,
  type TestEnv,
} from './helpers.js';

const BODY = { terms: termsHex(), credentialType: 'individual' as const, tier: 0 as const, connectionId: 'wc-topic-1' };

describe('create-verification-request', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = makeEnv();
  });

  it('asks the service for the tier statements bound to the terms and stores the request', async () => {
    const res = await createVerificationRequest(env.deps, BODY, undefined);
    const terms = makeTerms();
    expect(env.cvs.created).toHaveLength(1);
    const sent = env.cvs.created[0]!;
    expect(sent.contextString).toBe(toHex(termsHash(terms)));
    expect(sent.resourceId).toBe(res.resourceId);
    expect(sent.connectionId).toBe('wc-topic-1');
    expect(sent.requestedClaims).toEqual(requestedClaims(DEFAULT_POLICY, 'individual', 0, Number(terms.validUntil), NOW));
    expect(res.termsHash).toBe(toHex(termsHash(terms)));
    expect(res.statementsHash).toBe(toHex(statementsHash(res.verificationRequest.subjectClaims)));
    expect(res.expiresAt).toBe(NOW + 30 * 60_000);
    const rec = env.store.getRequest(res.verificationRequest.transactionRef);
    expect(rec).toMatchObject({ owner: OWNER, tier: 0, credentialType: 'individual', ci: false, verifyAttempts: 0, vaaTx: null });
    expect(env.deps.metrics.get('verification_requests_total', { tier: 'T0', type: 'individual' })).toBe(1);
  });

  it('checks before spending CCD: no anchor for expired terms, unsupported tiers or wrong owners', async () => {
    const cases: Array<[Parameters<typeof createVerificationRequest>[1], string, () => void]> = [
      [{ ...BODY, terms: termsHex(makeTerms({ expiry: BigInt(NOW) })) }, 'terms_expired', () => {}],
      [{ ...BODY, tier: 2 }, 'tier_not_supported', () => {}],
      [BODY, 'agent_not_owned', () => env.chain.agents.set(42n, agent({ ownerAccount: OTHER_OWNER }))],
      [BODY, 'agent_not_owned', () => env.chain.agents.clear()],
      [BODY, 'initial_account', () => {
        env.chain.agents.set(42n, agent());
        env.chain.evidenceByAccount.set(OWNER, evidence({ isInitialAccount: true }));
      }],
    ];
    for (const [body, expected, arrange] of cases) {
      arrange();
      expect((await refusal(() => createVerificationRequest(env.deps, body, undefined))).code).toBe(expected);
    }
    expect(env.cvs.created).toHaveLength(0);
  });

  it('reads agentOf once more before refusing, and says which refusal it is', async () => {
    const cases: Array<[() => void, RegExp, string]> = [
      [() => env.chain.agents.clear(), /buyer agent 42 is not in the registry at the node's last finalized block/, 'not_found'],
      [() => env.chain.agents.set(42n, agent({ status: 'Revoked' })), /buyer agent 42 is Revoked, not Active/, 'not_active'],
      [() => env.chain.agents.set(42n, agent({ ownerAccount: OTHER_OWNER })), new RegExp(`buyer agent 42 is owned by ${OTHER_OWNER}, not by the terms' owner ${OWNER}`), 'other_owner'],
    ];
    for (const [arrange, message, reason] of cases) {
      env.sleeps.length = 0;
      arrange();
      const err = await refusal(() => createVerificationRequest(env.deps, BODY, undefined));
      expect(err.code).toBe('agent_not_owned');
      expect(err.message).toMatch(message);
      expect(env.sleeps).toEqual([2_000]);
      expect(JSON.parse(env.logger.lines.at(-1)!)).toMatchObject({ event: 'ownership_refused', buyerToken: '42', reason });
    }
    expect(env.cvs.created).toHaveLength(0);
  });

  it('passes when the second read finds the agent a lagging node did not have yet', async () => {
    let first = true;
    env = makeEnv({
      onSleep: () => {
        if (first) env.chain.agents.set(42n, agent());
        first = false;
      },
    });
    env.chain.agents.clear();
    env.chain.evidenceByAccount.set(OWNER, evidence());
    await createVerificationRequest(env.deps, BODY, undefined);
    expect(env.sleeps).toEqual([2_000]);
    expect(env.cvs.created).toHaveLength(1);
  });

  it('reads agentOf once when the first answer is the owner\'s Active agent', async () => {
    await createVerificationRequest(env.deps, BODY, undefined);
    expect(env.sleeps).toEqual([]);
  });

  it('refuses an answer that is not the request it asked for', async () => {
    const mutations: Array<(json: Parameters<NonNullable<typeof env.cvs.mutateRequest>>[0]) => void> = [
      (j) => void (j.context.given.find((g) => g.label === 'ContextString')!.context = '00'.repeat(32)),
      (j) => void (j.context.given.find((g) => g.label === 'ConnectionID')!.context = 'other'),
      (j) => void j.subjectClaims[0]!.statements.pop(),
      (j) => void (j.subjectClaims[0]!.source = ['identityCredential']),
    ];
    for (const m of mutations) {
      env.cvs.mutateRequest = m;
      const e = await refusal(() => createVerificationRequest(env.deps, BODY, undefined));
      expect([e.code, e.status]).toEqual(['upstream_inconsistent', 502]);
    }
  });

  it('refuses a malformed answer and a reused anchor transaction', async () => {
    const real = env.cvs.createVerificationRequest.bind(env.cvs);
    env.cvs.createVerificationRequest = async () => ({ type: 'nope' });
    expect((await refusal(() => createVerificationRequest(env.deps, BODY, undefined))).code).toBe('bad_verification_request');
    let first: unknown;
    env.cvs.createVerificationRequest = async (b) => (first ??= await real(b));
    await createVerificationRequest(env.deps, BODY, undefined);
    expect((await refusal(() => createVerificationRequest(env.deps, BODY, undefined))).code).toBe('upstream_inconsistent');
  });
});

describe('verify', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = makeEnv();
  });

  it('forwards the stored request with an attestor-chosen audit record id, and records the VAA', async () => {
    const line = await prepareLine(env);
    const sent = env.cvs.verified[0]!;
    expect(sent.auditRecordId).toMatch(/^opentab-[0-9a-f-]{36}$/);
    expect(sent.verificationRequest).toEqual(line.vr);
    expect(line.verified).toEqual({ result: 'verified', auditRecordId: sent.auditRecordId, anchorTransactionHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(env.store.getRequest(line.vr.transactionRef)).toMatchObject({ vaaTx: line.verified.anchorTransactionHash, verifyAttempts: 1 });
  });

  it('returns the recorded verification again without anchoring a second VAA', async () => {
    const line = await prepareLine(env);
    const again = await verifyPresentation(env.deps, { presentation: line.presentation, verificationRequest: line.vr });
    expect(again).toEqual(line.verified);
    expect(env.cvs.verified).toHaveLength(1);
  });

  it('refuses unknown, expired and altered requests', async () => {
    const created = await createVerificationRequest(env.deps, BODY, undefined);
    const vr = created.verificationRequest;
    const p = makePresentation(vr, env.cvs.vraBlocks.get(vr.transactionRef)!);
    expect((await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: { ...vr, transactionRef: '01'.repeat(32) } }))).code).toBe(
      'unknown_request',
    );
    const altered = structuredClone(vr);
    altered.subjectClaims[0]!.issuers.push('did:ccd:testnet:idp:9');
    expect((await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: altered }))).code).toBe('request_mismatch');
    env.clock.now += 31 * 60_000;
    expect((await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: vr }))).code).toBe('request_expired');
    expect(env.cvs.verified).toHaveLength(0);
  });

  it('refuses presentations for another context before calling the service', async () => {
    const created = await createVerificationRequest(env.deps, BODY, undefined);
    const vr = created.verificationRequest;
    const p = makePresentation(vr, env.cvs.vraBlocks.get(vr.transactionRef)!);
    p.presentationContext.given[0]!.context = '99'.repeat(32);
    expect((await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: vr }))).code).toBe('context_mismatch');
    expect(env.cvs.verified).toHaveLength(0);
  });

  it('caps attempts per request and blocks concurrent verification', async () => {
    const created = await createVerificationRequest(env.deps, BODY, undefined);
    const vr = created.verificationRequest;
    const p = makePresentation(vr, env.cvs.vraBlocks.get(vr.transactionRef)!);
    env.cvs.verifyAnswer = () => ({ result: { failed: { code: 'invalidProof', message: 'x' } }, verificationAuditRecord: {}, anchorTransactionHash: null });
    for (let i = 0; i < 3; i++) {
      const e = await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: vr }));
      expect([e.code, e.status, e.upstreamCode]).toEqual(['presentation_rejected', 422, 'invalidProof']);
    }
    const e = await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: vr }));
    expect([e.code, e.status]).toEqual(['too_many_attempts', 429]);

    const second = await createVerificationRequest(env.deps, { ...BODY, terms: termsHex(makeTerms({ nonce: 5n })) }, undefined);
    const vr2 = second.verificationRequest;
    env.deps.inFlight.add(vr2.transactionRef);
    const p2 = makePresentation(vr2, env.cvs.vraBlocks.get(vr2.transactionRef)!);
    expect((await refusal(() => verifyPresentation(env.deps, { presentation: p2, verificationRequest: vr2 }))).code).toBe('verification_in_progress');
  });

  it('maps service refusals and inconsistent answers', async () => {
    const answers: Array<[() => unknown, string]> = [
      [() => { throw new VerifierError('upstream_rejected', 502, 'x', 'REQUEST_ANCHOR_NOT_FOUND'); }, 'presentation_rejected'],
      [() => { throw new VerifierError('upstream_timeout', 504, 'x'); }, 'upstream_timeout'],
      [() => ({ result: 'verified', anchorTransactionHash: null }), 'upstream_inconsistent'],
      [() => ({ result: 'maybe' }), 'upstream_inconsistent'],
    ];
    for (const [answer, expected] of answers) {
      const fresh = makeEnv();
      const c = await createVerificationRequest(fresh.deps, BODY, undefined);
      const vr = c.verificationRequest;
      const p = makePresentation(vr, fresh.cvs.vraBlocks.get(vr.transactionRef)!);
      fresh.cvs.verifyAnswer = answer;
      expect((await refusal(() => verifyPresentation(fresh.deps, { presentation: p, verificationRequest: vr }))).code).toBe(expected);
      expect(fresh.deps.inFlight.size).toBe(0);
    }
  });

  it('a failed verification does not record a VAA, so attest refuses it', async () => {
    const created = await createVerificationRequest(env.deps, BODY, undefined);
    env.cvs.verifyAnswer = () => ({ result: { failed: { code: 'expiredCredential', message: 'x' } }, verificationAuditRecord: {} });
    const vr = created.verificationRequest;
    const p = makePresentation(vr, env.cvs.vraBlocks.get(vr.transactionRef)!);
    await refusal(() => verifyPresentation(env.deps, { presentation: p, verificationRequest: vr }));
    expect(env.store.getRequest(vr.transactionRef)?.vaaTx).toBeNull();
    expect(env.deps.metrics.get('verifications_total', { outcome: 'failed' })).toBe(1);
  });
});

describe('anchor budget', () => {
  it('is spent only by calls that make the service anchor', async () => {
    const env = makeEnv({ anchorsPerDay: 2 });
    // Refused before anchoring: no budget spent.
    for (let i = 0; i < 5; i++) await refusal(() => createVerificationRequest(env.deps, { ...BODY, tier: 2 }, undefined));
    const created = await createVerificationRequest(env.deps, BODY, undefined);
    const vr = created.verificationRequest;
    await verifyPresentation(env.deps, { presentation: makePresentation(vr, env.cvs.vraBlocks.get(vr.transactionRef)!), verificationRequest: vr });
    const e = await refusal(() => createVerificationRequest(env.deps, { ...BODY, terms: termsHex(makeTerms({ nonce: 3n })) }, undefined));
    expect([e.code, e.status]).toEqual(['anchor_budget_exhausted', 429]);
    expect(env.cvs.created).toHaveLength(1);
    env.clock.now += 86_400_000;
    await expect(createVerificationRequest(env.deps, { ...BODY, terms: termsHex(makeTerms({ nonce: 3n, expiry: BigInt(NOW + 2 * 86_400_000) })) }, undefined)).resolves.toBeDefined();
  });
});

describe('anchors kept for new owners', () => {
  it("junk requests stop at the budget less the reserve; an owner's first request of the day may use it", async () => {
    const env = makeEnv({ anchorsPerDay: 3, anchorsReservedForNewOwners: 1 });
    const other = 43n;
    env.chain.agents.set(other, agent({ tokenId: other, ownerAccount: OTHER_OWNER }));
    env.chain.evidenceByAccount.set(OTHER_OWNER, evidence({ address: OTHER_OWNER }));
    const forOwner = (nonce: bigint) => ({ ...BODY, terms: termsHex(makeTerms({ nonce })) });
    const forOther = (nonce: bigint) => ({
      ...BODY,
      terms: termsHex(makeTerms({ nonce, buyerToken: other, owner: AccountAddress.fromBase58(OTHER_OWNER).decodedAddress })),
    });
    // Junk naming one owner takes the two anchors open to everyone.
    await createVerificationRequest(env.deps, forOwner(1n), undefined, 'attacker');
    await createVerificationRequest(env.deps, forOwner(2n), undefined, 'attacker');
    expect((await refusal(() => createVerificationRequest(env.deps, forOwner(3n), undefined, 'attacker'))).code).toBe('anchor_budget_exhausted');
    // An owner with no request today still gets one.
    await expect(createVerificationRequest(env.deps, forOther(4n), undefined, 'honest')).resolves.toBeDefined();
    expect((await refusal(() => createVerificationRequest(env.deps, forOther(5n), undefined, 'honest'))).code).toBe('anchor_budget_exhausted');
    expect(env.cvs.created).toHaveLength(3);
  });
});

describe('offered tiers', () => {
  it('refuses a tier the attestor does not offer before anchoring', async () => {
    const env = makeEnv({ settings: { offeredTiers: [0] } });
    const e = await refusal(() => createVerificationRequest(env.deps, { ...BODY, tier: 1 }, undefined));
    expect([e.code, e.status]).toEqual(['tier_not_offered', 422]);
    const company = await refusal(() => createVerificationRequest(env.deps, { ...BODY, credentialType: 'company', tier: 2 }, undefined));
    expect(company.code).toBe('tier_not_offered');
    expect(env.cvs.created).toHaveLength(0);
    expect(env.chain.calls).toEqual([]);
  });

  it('a request made while its tier was offered is not verified or attested once the tier is withdrawn', async () => {
    const env = makeEnv();
    const withdrawn = { ...env.deps, settings: { ...env.deps.settings, offeredTiers: [0] as const } };
    // Created, not yet verified: verify anchors nothing.
    const created = await createVerificationRequest(env.deps, { ...BODY, terms: termsHex(makeTerms({ nonce: 9n })), tier: 1 }, undefined);
    const vr = created.verificationRequest;
    const presentation = makePresentation(vr, env.cvs.vraBlocks.get(vr.transactionRef)!);
    const verified = await refusal(() => verifyPresentation(withdrawn, { presentation, verificationRequest: vr }));
    expect(verified.code).toBe('tier_not_offered');
    expect(env.cvs.verified).toHaveLength(0);
    // Verified: attest issues nothing.
    const line = await prepareLine(env, { tier: 1 });
    expect((await refusal(() => attest(withdrawn, line.body, undefined))).code).toBe('tier_not_offered');
    // Still issued where the tier is offered.
    await expect(attest(env.deps, line.body, undefined)).resolves.toMatchObject({ tier: 1 });
  });
});

describe('per-owner and per-terms quotas', () => {
  it('are taken after the request passed its checks, terms first', async () => {
    const env = makeEnv({ createPerOwnerPerHour: 2, createPerTermsPerHour: 1 });
    // Refused before the quotas: nothing spent.
    for (let i = 0; i < 3; i++) await refusal(() => createVerificationRequest(env.deps, { ...BODY, tier: 2 }, undefined));
    await createVerificationRequest(env.deps, BODY, undefined);
    const again = await refusal(() => createVerificationRequest(env.deps, BODY, undefined));
    expect([again.code, again.status, again.message]).toEqual(['rate_limited', 429, expect.stringContaining('line terms')]);
    await createVerificationRequest(env.deps, { ...BODY, terms: termsHex(makeTerms({ nonce: 3n })) }, undefined);
    const owner = await refusal(() => createVerificationRequest(env.deps, { ...BODY, terms: termsHex(makeTerms({ nonce: 4n })) }, undefined));
    expect([owner.code, owner.message]).toEqual(['rate_limited', expect.stringContaining('owner account')]);
    expect(env.cvs.created).toHaveLength(2);
    env.clock.now += 3_600_000;
    const later = termsHex(makeTerms({ nonce: 4n, expiry: BigInt(NOW + 2 * 3_600_000) }));
    await expect(createVerificationRequest(env.deps, { ...BODY, terms: later }, undefined)).resolves.toBeDefined();
  });
});
