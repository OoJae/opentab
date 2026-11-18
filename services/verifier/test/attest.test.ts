import { createHmac } from 'node:crypto';
import {
  accountAddressFromBase58,
  ATTESTOR_KEY_NAMESPACE,
  ConsentAttestationV1Codec,
  decodeConsentAttestationV1,
  ed25519PublicKey,
  fromHex,
  statementsHash,
  termsHash,
  toHex,
  zeroHash,
} from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { attest } from '../src/flows/attest.js';
import { subjectKeyMessage } from '../src/subjectKey.js';
import {
  agent,
  ATTESTOR_SEED,
  BUREAU,
  CI_OWNER,
  CI_SEED,
  CI_TOKEN,
  credential,
  DAY,
  evidence,
  HMAC_KEY,
  makeEnv,
  makeTerms,
  NOW,
  OTHER_CRED_ID,
  OTHER_OWNER,
  OWNER,
  prepareLine,
  refusal,
  REVEALED,
  STRANGER,
  termsHex,
  type TestEnv,
} from './helpers.js';

const PROD_KEY = ed25519PublicKey(ATTESTOR_SEED);
const CI_KEY = ed25519PublicKey(CI_SEED);
const CI_AUTH = `Bearer ${CI_TOKEN}`;

function expectedSubjectKey(tier: 1 | 2, values: [string, string]): string {
  return createHmac('sha256', HMAC_KEY).update(subjectKeyMessage(tier, values)).digest('hex');
}

describe('attest: issued attestations', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = makeEnv();
  });

  it('T0 individual: builds ConsentAttestationV1 with the codec and signs it with the production key', async () => {
    const line = await prepareLine(env);
    const res = await attest(env.deps, line.body, undefined);
    const a = decodeConsentAttestationV1(fromHex(res.attestation));

    expect(ConsentAttestationV1Codec.verify(a, fromHex(res.signature), PROD_KEY)).toBe(true);
    expect(res.attestorKey).toBe(toHex(PROD_KEY));
    expect(res.attestorKeyId).toEqual({ namespace: ATTESTOR_KEY_NAMESPACE, keyType: 'ed25519', publicKey: toHex(PROD_KEY) });
    expect(res.ci).toBe(false);
    expect(res.tier).toBe(0);
    expect(toHex(a.genesis)).toBe(toHex(line.terms.genesis));
    expect(a.bureau).toEqual(BUREAU);
    expect(toHex(a.owner)).toBe(toHex(line.terms.owner));
    expect(toHex(a.termsHash)).toBe(toHex(termsHash(line.terms)));
    expect(toHex(a.vraTx)).toBe(line.vr.transactionRef);
    expect(toHex(a.vaaTx)).toBe(line.verified.anchorTransactionHash);
    expect(toHex(a.statementsHash)).toBe(toHex(statementsHash(line.vr.subjectClaims)));
    expect(toHex(a.subjectKey)).toBe(toHex(zeroHash()));
    expect(a.tier).toBe(0);
    // valid_until = min(terms.expiry, now + attestation TTL); here the terms expire first.
    expect(a.validUntil).toBe(line.terms.expiry);
    expect(res.attestationBody).toBe(toHex(ConsentAttestationV1Codec.encodeBody(a)));
    expect(res.attestation.endsWith(res.attestationBody)).toBe(true);
  });

  it('caps valid_until at now + the attestation TTL', async () => {
    const line = await prepareLine(env, { terms: makeTerms({ expiry: BigInt(NOW + 5 * DAY) }) });
    const res = await attest(env.deps, line.body, undefined);
    expect(res.validUntil).toBe(String(NOW + 60 * 60_000));
  });

  it('T1 individual: subject key = HMAC(k_bureau, tag ‖ tier ‖ normalised idDocNo, idDocIssuer)', async () => {
    const line = await prepareLine(env, { tier: 1 });
    const res = await attest(env.deps, line.body, undefined);
    const a = decodeConsentAttestationV1(fromHex(res.attestation));
    expect(a.tier).toBe(1);
    expect(toHex(a.subjectKey)).toBe(expectedSubjectKey(1, ['zq7731xk', 'de']));
  });

  it('T1: the same document typed differently gives the same subject key', async () => {
    const a = await attest(env.deps, (await prepareLine(env, { tier: 1 })).body, undefined);
    const env2 = makeEnv();
    const b = await attest(
      env2.deps,
      (await prepareLine(env2, { tier: 1, presentation: { revealed: { idDocNo: 'ZQ7731xk', idDocIssuer: ' de ' } } })).body,
      undefined,
    );
    const key = (hex: string): string => toHex(decodeConsentAttestationV1(fromHex(hex)).subjectKey);
    expect(key(a.attestation)).toBe(key(b.attestation));
  });

  it('T2 company (IdP 4): subject key from business number and registration authority', async () => {
    const line = await prepareLine(env, { type: 'company', tier: 2 });
    const res = await attest(env.deps, line.body, undefined);
    const a = decodeConsentAttestationV1(fromHex(res.attestation));
    expect(a.tier).toBe(2);
    expect(toHex(a.subjectKey)).toBe(expectedSubjectKey(2, ['hrb998877q', 'amtsgericht zzyzx']));
  });

  it('T0 company: legal country only, zero subject key', async () => {
    const line = await prepareLine(env, { type: 'company', tier: 0 });
    const res = await attest(env.deps, line.body, undefined);
    expect(toHex(decodeConsentAttestationV1(fromHex(res.attestation)).subjectKey)).toBe(toHex(zeroHash()));
  });

  it('accepts a request whose sets the service reordered', async () => {
    const env2 = makeEnv({ cvs: { reorderSets: true } });
    const line = await prepareLine(env2);
    expect(line.vr.subjectClaims[0]?.statements[2]).toMatchObject({ set: expect.arrayContaining(['AT', 'NO']) });
    await expect(attest(env2.deps, line.body, undefined)).resolves.toMatchObject({ tier: 0 });
  });

  it('is idempotent: a retry returns the stored attestation unchanged', async () => {
    const line = await prepareLine(env);
    const first = await attest(env.deps, line.body, undefined);
    env.clock.now += 60_000;
    const second = await attest(env.deps, line.body, undefined);
    expect(second).toEqual(first);
  });

  it('still issues with an earlier request whose age bound is a day older', async () => {
    const line = await prepareLine(env);
    env.clock.now += 20 * 60_000; // within the request TTL, and possibly past midnight in other tests
    await expect(attest(env.deps, line.body, undefined)).resolves.toBeDefined();
  });
});

describe('attest: refusals', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = makeEnv();
  });

  it('bad terms bytes', async () => {
    const line = await prepareLine(env);
    const e = await refusal(() => attest(env.deps, { ...line.body, terms: `ff${line.body.terms.slice(2)}` }, undefined));
    expect([e.code, e.status]).toEqual(['bad_terms', 400]);
  });

  it('terms for another bureau', async () => {
    const line = await prepareLine(env);
    const other = termsHex(makeTerms({ bureau: { index: 1n, subindex: 0n } }));
    expect((await refusal(() => attest(env.deps, { ...line.body, terms: other }, undefined))).code).toBe('wrong_domain');
  });

  it('expired terms', async () => {
    const line = await prepareLine(env);
    env.clock.now = NOW + 2 * 3_600_000;
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('terms_expired');
  });

  it('tampered terms: different terms than the request was made for', async () => {
    const line = await prepareLine(env);
    const tampered = termsHex(makeTerms({ lineLimit: 999_000_000n }));
    expect((await refusal(() => attest(env.deps, { ...line.body, terms: tampered }, undefined))).code).toBe('terms_mismatch');
  });

  it('unknown verification request', async () => {
    const line = await prepareLine(env);
    const e = await refusal(() => attest(env.deps, { ...line.body, vraTx: 'ab'.repeat(32) }, undefined));
    expect([e.code, e.status]).toEqual(['unknown_request', 404]);
  });

  it('expired verification request', async () => {
    const line = await prepareLine(env);
    env.clock.now += 31 * 60_000;
    const e = await refusal(() => attest(env.deps, line.body, undefined));
    expect([e.code, e.status]).toEqual(['request_expired', 409]);
  });

  it('a request never verified through this attestor', async () => {
    const env2 = makeEnv();
    const line = await prepareLine(env2);
    // Same request, but the store never recorded a verification.
    const created = env2.store.getRequest(line.vr.transactionRef);
    expect(created).not.toBeNull();
    const fresh = makeEnv();
    fresh.store.insertRequest({ ...created!, vraTx: line.vr.transactionRef });
    const e = await refusal(() => attest(fresh.deps, line.body, undefined));
    expect([e.code, e.status]).toEqual(['not_verified', 409]);
  });

  it('audit references that differ from the recorded verification', async () => {
    const line = await prepareLine(env);
    expect((await refusal(() => attest(env.deps, { ...line.body, vaaTx: 'cd'.repeat(32) }, undefined))).code).toBe('audit_mismatch');
  });

  it('tampered context: the presentation names another context string', async () => {
    const line = await prepareLine(env);
    const p = structuredClone(line.presentation);
    const item = p.presentationContext.given.find((g) => g.label === 'ContextString');
    item!.context = 'ab'.repeat(32);
    expect((await refusal(() => attest(env.deps, { ...line.body, presentation: p }, undefined))).code).toBe('context_mismatch');
  });

  it('wrong resource id in the presentation', async () => {
    const line = await prepareLine(env);
    const p = structuredClone(line.presentation);
    p.presentationContext.given.find((g) => g.label === 'ResourceID')!.context = 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:other';
    expect((await refusal(() => attest(env.deps, { ...line.body, presentation: p }, undefined))).code).toBe('context_mismatch');
  });

  it('a stored request bound to another resource id (wrong buyer token)', async () => {
    env.cvs.mutateRequest = (json) => {
      json.context.given.find((g) => g.label === 'ResourceID')!.context = 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:x';
    };
    expect((await refusal(() => prepareLine(env))).code).toBe('upstream_inconsistent');
  });

  it('a presentation that names a block other than the request anchor block', async () => {
    const line = await prepareLine(env, { presentation: { blockHash: 'ee'.repeat(32) } });
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('context_mismatch');
  });

  it('statements that do not answer the request', async () => {
    const line = await prepareLine(env);
    const p = structuredClone(line.presentation);
    const s = p.verifiableCredential[0]!.credentialSubject.statement[2]!;
    if (s.type === 'AttributeInSet') s.set = ['DE'];
    expect((await refusal(() => attest(env.deps, { ...line.body, presentation: p }, undefined))).code).toBe('statements_mismatch');
  });

  it('a credential from an identity provider outside the policy', async () => {
    const line = await prepareLine(env, { presentation: { idp: 7 } });
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('issuer_not_allowed');
  });

  it('a company tier proven with an individual identity provider', async () => {
    const line = await prepareLine(env, { type: 'company', tier: 2, presentation: { idp: 0 } });
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('issuer_not_allowed');
  });

  it('anchor mismatch: the VRA transaction holds another request anchor', async () => {
    const line = await prepareLine(env);
    const status = env.grpc.statuses.get(line.vr.transactionRef)!;
    const other = await prepareLine(env, { terms: makeTerms({ nonce: 2n }) });
    env.grpc.statuses.set(line.vr.transactionRef, env.grpc.statuses.get(other.vr.transactionRef)!);
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('anchor_mismatch');
    env.grpc.statuses.set(line.vr.transactionRef, status);
  });

  it('unfinalized VRA anchor', async () => {
    const line = await prepareLine(env);
    const status = env.grpc.statuses.get(line.vr.transactionRef)!;
    if (status.status !== 'finalized') throw new Error('fixture');
    env.grpc.statuses.set(line.vr.transactionRef, { status: 'committed', outcomes: [status.outcome] } as never);
    const e = await refusal(() => attest(env.deps, line.body, undefined));
    expect([e.code, e.status]).toEqual(['anchor_not_finalized', 409]);
  });

  it('a VRA anchor sent by another account', async () => {
    const line = await prepareLine(env);
    env.chain.anchorAccount = STRANGER;
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('anchor_wrong_sender');
  });

  it('proofs that do not verify', async () => {
    const line = await prepareLine(env);
    env.chain.verdict = { ok: false };
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('proof_invalid');
  });

  for (const status of ['Revoked', 'Expired', 'NotActivated'] as const) {
    it(`a ${status} credential (verifyWithNode alone accepts Expired)`, async () => {
      const line = await prepareLine(env);
      env.chain.setStatuses([status]);
      expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('credential_not_active');
    });
  }

  it('VAA mismatch: the presentation differs from the one whose audit record was anchored', async () => {
    const line = await prepareLine(env);
    const p = structuredClone(line.presentation);
    p.verifiableCredential[0]!.proof.created = '2026-11-18T12:00:01Z';
    expect((await refusal(() => attest(env.deps, { ...line.body, presentation: p }, undefined))).code).toBe('anchor_mismatch');
  });

  it('unfinalized or missing VAA anchor', async () => {
    const line = await prepareLine(env);
    env.grpc.statuses.delete(line.body.vaaTx);
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('anchor_not_found');
  });

  it('initial-account owner', async () => {
    const line = await prepareLine(env);
    env.chain.evidenceByAccount.set(OWNER, evidence({ isInitialAccount: true, credentials: [credential({ type: 'initial' })] }));
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('initial_account');
  });

  it('a credential that is not on the owner account', async () => {
    const line = await prepareLine(env);
    env.chain.evidenceByAccount.set(OWNER, evidence({ credentials: [credential({ credId: OTHER_CRED_ID })] }));
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('credential_not_on_owner');
  });

  it('an initial credential on a multi-credential account', async () => {
    const line = await prepareLine(env);
    env.chain.evidenceByAccount.set(
      OWNER,
      evidence({ credentials: [credential({ credId: OTHER_CRED_ID }), credential({ index: 1, type: 'initial' })] }),
    );
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('initial_account');
  });

  it('a buyer agent owned by someone else, or revoked', async () => {
    const line = await prepareLine(env);
    env.chain.agents.set(line.terms.buyerToken, agent({ ownerAccount: OTHER_OWNER }));
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('agent_not_owned');
    env.chain.agents.set(line.terms.buyerToken, agent({ status: 'Revoked' }));
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('agent_not_owned');
  });

  it('a T1 presentation whose revealed number is unusable', async () => {
    const line = await prepareLine(env, { tier: 1, presentation: { revealed: { idDocNo: '#$%' } } });
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('attribute_unusable');
  });

  it('an anchor account mix-up: a VAA transaction presented as the VRA', async () => {
    const line = await prepareLine(env);
    env.grpc.statuses.set(line.vr.transactionRef, env.grpc.statuses.get(line.body.vaaTx)!);
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('anchor_mismatch');
  });

  it('does not touch the chain when a local check fails', async () => {
    const line = await prepareLine(env);
    env.chain.calls.length = 0;
    await refusal(() => attest(env.deps, { ...line.body, vaaTx: 'cd'.repeat(32) }, undefined));
    expect(env.chain.calls).toEqual([]);
  });
});

describe('attest: CI key separation', () => {
  it('signs CI lines with the flagged CI key only', async () => {
    const env = makeEnv();
    env.chain.agents.set(77n, agent({ tokenId: 77n, ownerAccount: CI_OWNER }));
    const terms = makeTerms({ buyerToken: 77n, owner: accountAddressFromBase58(CI_OWNER) });
    const line = await prepareLine(env, { terms, auth: CI_AUTH });
    const res = await attest(env.deps, line.body, CI_AUTH);
    const a = decodeConsentAttestationV1(fromHex(res.attestation));
    expect(res.ci).toBe(true);
    expect(res.attestorKey).toBe(toHex(CI_KEY));
    expect(ConsentAttestationV1Codec.verify(a, fromHex(res.signature), CI_KEY)).toBe(true);
    expect(ConsentAttestationV1Codec.verify(a, fromHex(res.signature), PROD_KEY)).toBe(false);
  });

  it('the production key refuses CI owners', async () => {
    const env = makeEnv();
    env.chain.agents.set(77n, agent({ tokenId: 77n, ownerAccount: CI_OWNER }));
    const terms = makeTerms({ buyerToken: 77n, owner: accountAddressFromBase58(CI_OWNER) });
    const e = await refusal(() => prepareLine(env, { terms }));
    expect([e.code, e.status]).toEqual(['ci_owner', 403]);
  });

  it('the CI key refuses non-CI owners', async () => {
    const env = makeEnv();
    const e = await refusal(() => prepareLine(env, { auth: CI_AUTH }));
    expect([e.code, e.status]).toEqual(['not_ci_owner', 403]);
  });

  it('a wrong CI token is refused, never downgraded to production', async () => {
    const env = makeEnv();
    const line = await prepareLine(env);
    for (const auth of ['Bearer wrong-token-0123456789', 'Basic abc', 'Bearer short']) {
      expect((await refusal(() => attest(env.deps, line.body, auth))).code).toBe('unauthorized');
    }
  });

  it('a CI request is stored as CI and cannot be attested without the CI credential', async () => {
    const env = makeEnv({ settings: { ci: { tokenSha256: makeEnv().deps.settings.ci.tokenSha256, owners: new Set([CI_OWNER, OWNER]) } } });
    const line = await prepareLine(env, { auth: CI_AUTH });
    expect(env.store.getRequest(line.vr.transactionRef)?.ci).toBe(true);
    expect((await refusal(() => attest(env.deps, line.body, undefined))).code).toBe('ci_owner');
    await expect(attest(env.deps, line.body, CI_AUTH)).resolves.toMatchObject({ ci: true, attestorKey: toHex(CI_KEY) });
  });

  it('CI attestation is refused when no CI key is configured', async () => {
    const env = makeEnv({ ciSigner: false });
    env.chain.agents.set(77n, agent({ tokenId: 77n, ownerAccount: CI_OWNER }));
    const terms = makeTerms({ buyerToken: 77n, owner: accountAddressFromBase58(CI_OWNER) });
    expect((await refusal(() => prepareLine(env, { terms, auth: CI_AUTH }))).code).toBe('ci_disabled');
  });

  it('records mode_mismatch when a stored request was made in the other mode', async () => {
    const env = makeEnv();
    const line = await prepareLine(env);
    const rec = env.store.getRequest(line.vr.transactionRef)!;
    const env2 = makeEnv({ settings: { ci: { tokenSha256: env.deps.settings.ci.tokenSha256, owners: new Set([CI_OWNER, OWNER]) } } });
    env2.store.insertRequest({ ...rec, ci: false });
    env2.store.setVerified(rec.vraTx, line.verified.auditRecordId, line.verified.anchorTransactionHash);
    expect((await refusal(() => attest(env2.deps, line.body, CI_AUTH))).code).toBe('mode_mismatch');
  });
});

describe('attest: no personal data in logs, audit or storage', () => {
  const secrets = [
    REVEALED.idDocNo,
    'zq7731xk',
    REVEALED.businessNumber,
    'hrb998877q',
    REVEALED.registrationAuth,
    'amtsgericht zzyzx',
    'Zzyzx',
  ];

  async function everything(env: TestEnv): Promise<string> {
    const audit = env.audit.readAll();
    const rows = env.store.listAudit().map((r) => Buffer.from(r.ciphertext).toString('latin1'));
    const requests = [...env.grpc.statuses.keys()].map((tx) => JSON.stringify(env.store.getRequest(tx)));
    return [...env.logger.lines, JSON.stringify(audit), ...rows, ...requests, env.deps.metrics.render()].join('\n');
  }

  it('T1 and T2 issued and refused flows leave no revealed value anywhere', async () => {
    const env = makeEnv();
    const t1 = await prepareLine(env, { tier: 1 });
    await attest(env.deps, t1.body, undefined);
    const t1b = await prepareLine(env, { tier: 1, terms: makeTerms({ nonce: 9n }) });
    env.chain.setStatuses(['Revoked']);
    await refusal(() => attest(env.deps, t1b.body, undefined));
    env.chain.setStatuses(['Active']);
    const t2 = await prepareLine(env, { type: 'company', tier: 2, terms: makeTerms({ nonce: 10n }) });
    await attest(env.deps, t2.body, undefined);

    const dump = (await everything(env)).toLowerCase();
    for (const s of secrets) expect(dump).not.toContain(s.toLowerCase());
    const entries = env.audit.readAll();
    expect(entries.map((e) => e.outcome)).toEqual(['issued', 'refused', 'issued']);
    expect(entries[0]).toMatchObject({ tier: 1, code: 'ok', owner: OWNER, credId: expect.any(String), subjectKey: expect.any(String) });
    expect(entries[1]).toMatchObject({ outcome: 'refused', code: 'credential_not_active' });
  });

  it('the audit store holds ciphertext only', async () => {
    const env = makeEnv();
    const line = await prepareLine(env, { tier: 1 });
    await attest(env.deps, line.body, undefined);
    const [row] = env.store.listAudit();
    const raw = Buffer.from(row!.ciphertext).toString('latin1');
    expect(raw).not.toContain(OWNER);
    expect(raw).not.toContain(line.vr.transactionRef);
  });

  it('error responses never echo revealed values', async () => {
    const env = makeEnv();
    const line = await prepareLine(env, { tier: 1, presentation: { revealed: { idDocNo: '¤¤ SECRET ¤¤' } } });
    const e = await refusal(() => attest(env.deps, line.body, undefined));
    expect(e.message).not.toContain('SECRET');
    expect(env.logger.lines.join('\n')).not.toContain('SECRET');
  });
});
