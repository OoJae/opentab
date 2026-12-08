/**
 * Test fixtures: line terms, a fake verification service and a fake chain that build real CCDVRA /
 * CCDVAA anchor bytes with @concordium/web-sdk (so the anchor checks run the SDK's own hashing),
 * presentations that answer a request, and fully wired deps.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  AccountAddress,
  type BlockItemStatus,
  BlockHash,
  RpcError,
  TransactionEventTag,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  VerifiablePresentationV1,
  VerificationAuditRecordV1,
  VerificationRequestV1,
} from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  contractAddress,
  ed25519KeyId,
  type LineTermsV1,
  LineTermsV1Codec,
  sessionKeyHash,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import type { AccountEvidence, AgentView, CredentialEvidence } from '@opentab/registry';
import { type AnchorGrpc, auditAnchorHash, checkAnchor, requestAnchorHash } from '../src/anchors.js';
import { AuditCipher, AuditLog } from '../src/audit.js';
import type { AttestorSettings, VerifierDeps } from '../src/deps.js';
import { VerifierError } from '../src/errors.js';
import type { Logger, LogFields } from '../src/logger.js';
import { Metrics } from '../src/metrics.js';
import { FixedWindowLimiter } from '../src/rateLimit.js';
import type { AttestBody } from '../src/api.js';
import { createVerificationRequest, type CreateRequestResult } from '../src/flows/createRequest.js';
import { verifyPresentation, type VerifyResult } from '../src/flows/verify.js';
import { type CredentialType, DEFAULT_POLICY, type PresentedStatement, type RequestedClaim, type TierNumber } from '../src/policy.js';
import type {
  ChainPort,
  CreateVerificationRequestBody,
  CredentialStatusName,
  PresentationVerification,
  VerificationServicePort,
  VerifyPresentationBody,
} from '../src/ports.js';
import { SeedAttestorSigner } from '../src/signer.js';
import { VerifierStore } from '../src/store.js';
import { SubjectKeyer } from '../src/subjectKey.js';
import type { PresentationJson, VerificationRequestJson } from '../src/v1.js';

// ---------------------------------------------------------------------------
// Constants

/** 18 Nov 2026 12:00 UTC. */
export const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const BUREAU = contractAddress(13000n, 0n);
export const BUYER_TOKEN = 42n;

const account = (fill: number): string => accountAddressToBase58(new Uint8Array(32).fill(fill));
export const OWNER = account(1);
export const OTHER_OWNER = account(2);
export const ANCHOR = account(3);
export const STRANGER = account(4);
export const CI_OWNER = account(5);

/** Valid BLS12-381 G1 points (the generator and its double), usable as credential ids. */
export const CRED_ID = '97f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb';
export const OTHER_CRED_ID = 'a572cbea904d67468808c8eb50a9450c9721db309128012543902d0ac358a62ae28f75bb8f1c7c42c39a8c5529bf0f4e';

export const ATTESTOR_SEED = new Uint8Array(32).fill(7);
export const CI_SEED = new Uint8Array(32).fill(8);
export const HMAC_KEY = new Uint8Array(32).fill(9);
export const AUDIT_KEY = new Uint8Array(32).fill(10);
export const CI_TOKEN = 'ci-token-0123456789abcdef';

/** Distinctive revealed values, so tests can search logs and storage for them. */
export const REVEALED = Object.freeze({
  idDocNo: 'Zq-77 31-Xk',
  idDocIssuer: 'De',
  businessNumber: 'HRB 998877 Q',
  registrationAuth: 'Amtsgericht   Zzyzx',
});

// ---------------------------------------------------------------------------
// Terms

export function makeTerms(overrides: Partial<LineTermsV1> = {}): LineTermsV1 {
  return {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    buyerToken: BUYER_TOKEN,
    owner: AccountAddress.fromBase58(OWNER).decodedAddress,
    sessionKeyHash: sessionKeyHash(ed25519KeyId(new Uint8Array(32).fill(11))),
    lineLimit: 100_000_000n,
    perSellerMax: 50_000_000n,
    maxCycleMs: BigInt(DAY),
    validUntil: BigInt(NOW + 90 * DAY),
    nonce: 1n,
    expiry: BigInt(NOW + 3_600_000),
    ...overrides,
  };
}

export function termsHex(terms: LineTermsV1 = makeTerms()): string {
  return toHex(LineTermsV1Codec.encode(terms));
}

// ---------------------------------------------------------------------------
// Fake gRPC (block item statuses)

const randomHex = (n: number): string => randomBytes(n).toString('hex');

export class FakeGrpc implements AnchorGrpc {
  readonly statuses = new Map<string, BlockItemStatus>();
  failWith: Error | null = null;

  async getBlockItemStatus(hash: Parameters<AnchorGrpc['getBlockItemStatus']>[0]): Promise<BlockItemStatus> {
    if (this.failWith !== null) throw this.failWith;
    const status = this.statuses.get(hash.toJSON());
    if (status === undefined) throw new RpcError('transaction not found', 'NOT_FOUND');
    return status;
  }

  /** Registers a finalized RegisterData transaction and returns its hash. */
  registerData(data: Uint8Array, opts: { sender?: string; blockHash?: string; tx?: string } = {}): { tx: string; blockHash: string } {
    const tx = opts.tx ?? randomHex(32);
    const blockHash = opts.blockHash ?? randomHex(32);
    this.statuses.set(tx, registerDataStatus(data, opts.sender ?? ANCHOR, blockHash));
    return { tx, blockHash };
  }
}

export function registerDataStatus(data: Uint8Array, sender: string, blockHash: string): BlockItemStatus {
  return {
    status: TransactionStatusEnum.Finalized,
    outcome: {
      blockHash: BlockHash.fromHexString(blockHash),
      summary: {
        type: TransactionSummaryType.AccountTransaction,
        transactionType: TransactionKindString.RegisterData,
        sender: AccountAddress.fromBase58(sender),
        dataRegistered: { tag: TransactionEventTag.DataRegistered, data: toHex(data) },
        cost: 0n,
        index: 0n,
      },
    },
  } as unknown as BlockItemStatus;
}

// ---------------------------------------------------------------------------
// Fake verification service

export interface FakeCvsOptions {
  /** Return sets in reverse order (the real service may reorder them). */
  reorderSets?: boolean;
}

export class FakeCvs implements VerificationServicePort {
  readonly grpc: FakeGrpc;
  readonly created: CreateVerificationRequestBody[] = [];
  readonly verified: VerifyPresentationBody[] = [];
  /** Lets a test alter the request the service returns. */
  mutateRequest: ((json: VerificationRequestJson) => void) | null = null;
  /** Lets a test replace the verify answer. */
  verifyAnswer: ((body: VerifyPresentationBody) => unknown) | null = null;
  /** Block hash of each VRA, by transaction. */
  readonly vraBlocks = new Map<string, string>();
  /** False makes `health` throw, as an unreachable service does. */
  healthy = true;
  readonly #opts: FakeCvsOptions;

  constructor(grpc: FakeGrpc, opts: FakeCvsOptions = {}) {
    this.grpc = grpc;
    this.#opts = opts;
  }

  async createVerificationRequest(body: CreateVerificationRequestBody): Promise<unknown> {
    this.created.push(body);
    const claims: RequestedClaim[] = structuredClone(body.requestedClaims);
    if (this.#opts.reorderSets === true) {
      for (const c of claims) for (const s of c.statements) if ('set' in s) s.set.reverse();
    }
    const json: VerificationRequestJson = {
      type: 'ConcordiumVerificationRequestV1',
      context: {
        type: 'ConcordiumUnfilledContextInformationV1',
        given: [
          { label: 'Nonce', context: randomHex(32) },
          { label: 'ConnectionID', context: body.connectionId },
          { label: 'ResourceID', context: body.resourceId },
          { label: 'ContextString', context: body.contextString },
        ],
        requested: ['BlockHash'],
      },
      subjectClaims: claims,
      transactionRef: '00'.repeat(32),
    };
    this.mutateRequest?.(json);
    const sdk = VerificationRequestV1.fromJSON(json);
    const { tx, blockHash } = this.grpc.registerData(VerificationRequestV1.createAnchor(sdk.context, sdk.subjectClaims));
    json.transactionRef = tx;
    this.vraBlocks.set(tx, blockHash);
    return json;
  }

  async verifyPresentation(body: VerifyPresentationBody): Promise<unknown> {
    this.verified.push(body);
    if (this.verifyAnswer !== null) return this.verifyAnswer(body);
    const record = VerificationAuditRecordV1.create(
      body.auditRecordId,
      VerificationRequestV1.fromJSON(body.verificationRequest as VerificationRequestV1.JSON),
      VerifiablePresentationV1.fromJSON(body.presentation as VerifiablePresentationV1.JSON),
    );
    const { tx } = this.grpc.registerData(VerificationAuditRecordV1.createAnchor(record));
    return { result: 'verified', verificationAuditRecord: record.toJSON(), anchorTransactionHash: tx };
  }

  async health(): Promise<void> {
    if (!this.healthy) throw new VerifierError('upstream_unavailable', 503, 'the verification service is unreachable');
  }
}

// ---------------------------------------------------------------------------
// Fake chain

export function credential(overrides: Partial<CredentialEvidence> = {}): CredentialEvidence {
  return {
    index: 0,
    type: 'normal',
    credId: CRED_ID,
    ipIdentity: 0,
    policy: { createdAt: '202601', validTo: '202812' },
    revocationThreshold: 1,
    arData: [{ arIdentity: 1, encIdCredPubShare: 'ab' }],
    ...overrides,
  };
}

export function evidence(overrides: Partial<AccountEvidence> = {}): AccountEvidence {
  return { address: OWNER, accountIndex: 77n, accountThreshold: 1, isInitialAccount: false, credentials: [credential()], ...overrides };
}

export function agent(overrides: Partial<AgentView> = {}): AgentView {
  return {
    tokenId: BUYER_TOKEN,
    ownerAccount: OWNER,
    agentUri: null,
    metadataHash: null,
    externalReference: null,
    agentWallet: null,
    status: 'Active',
    registeredAt: 0n,
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
    ...overrides,
  };
}

export class FakeChain implements ChainPort {
  readonly grpc: FakeGrpc;
  anchorAccount = ANCHOR;
  verdict: PresentationVerification = { ok: true, statuses: ['Active'] };
  evidenceByAccount = new Map<string, AccountEvidence>([[OWNER, evidence()]]);
  agents = new Map<bigint, AgentView>([[BUYER_TOKEN, agent()]]);
  /** Available balances by account, microCCD; an account without one is unreadable. */
  balances = new Map<string, bigint>([[ANCHOR, 1_000_000_000n]]);
  readonly calls: string[] = [];

  constructor(grpc: FakeGrpc) {
    this.grpc = grpc;
  }

  checkRequestAnchor(request: VerificationRequestV1.Type) {
    this.calls.push('checkRequestAnchor');
    return checkAnchor(this.grpc, request.transactionRef.toJSON(), 'CCDVRA', requestAnchorHash(request), this.anchorAccount);
  }

  checkAuditAnchor(record: VerificationAuditRecordV1.Type, txHex: string) {
    this.calls.push('checkAuditAnchor');
    return checkAnchor(this.grpc, txHex, 'CCDVAA', auditAnchorHash(record), this.anchorAccount);
  }

  async verifyPresentation(): Promise<PresentationVerification> {
    this.calls.push('verifyPresentation');
    return this.verdict;
  }

  async accountEvidence(address: string): Promise<AccountEvidence> {
    this.calls.push('accountEvidence');
    const ev = this.evidenceByAccount.get(address);
    if (ev === undefined) throw new VerifierError('owner_not_found', 422, 'no such account');
    return ev;
  }

  async agentOf(tokenId: bigint): Promise<AgentView | null> {
    this.calls.push('agentOf');
    return this.agents.get(tokenId) ?? null;
  }

  async accountBalance(address: string): Promise<bigint> {
    this.calls.push('accountBalance');
    const b = this.balances.get(address);
    if (b === undefined) throw new VerifierError('chain_unavailable', 503, 'the node could not be read');
    return b;
  }

  setStatuses(statuses: CredentialStatusName[]): void {
    this.verdict = { ok: true, statuses };
  }
}

// ---------------------------------------------------------------------------
// Logger and deps

export class CaptureLogger implements Logger {
  readonly lines: string[] = [];
  info(event: string, fields?: LogFields): void {
    this.lines.push(JSON.stringify({ level: 'info', event, ...fields }));
  }
  warn(event: string, fields?: LogFields): void {
    this.lines.push(JSON.stringify({ level: 'warn', event, ...fields }));
  }
  error(event: string, fields?: LogFields): void {
    this.lines.push(JSON.stringify({ level: 'error', event, ...fields }));
  }
}

export interface TestEnv {
  deps: VerifierDeps;
  grpc: FakeGrpc;
  cvs: FakeCvs;
  chain: FakeChain;
  store: VerifierStore;
  audit: AuditLog;
  logger: CaptureLogger;
  clock: { now: number };
  /** Every wait the flows asked for, in ms (they resolve at once). */
  sleeps: number[];
}

export function testSettings(overrides: Partial<AttestorSettings> = {}): AttestorSettings {
  return {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    anchorAccount: ANCHOR,
    policy: DEFAULT_POLICY,
    // Every tier, so the flow tests reach T1/T2; app.test.ts checks the hosted default (T0 only).
    offeredTiers: [0, 1, 2],
    requestTtlMs: 30 * 60_000,
    attestationTtlMs: 60 * 60_000,
    maxVerifyAttempts: 3,
    ci: { tokenSha256: createHash('sha256').update(CI_TOKEN).digest(), owners: new Set([CI_OWNER]) },
    ...overrides,
  };
}

export function makeEnv(
  opts: {
    settings?: Partial<AttestorSettings>;
    cvs?: FakeCvsOptions;
    ciSigner?: boolean;
    anchorsPerDay?: number;
    anchorsReservedForNewOwners?: number;
    createPerOwnerPerHour?: number;
    createPerTermsPerHour?: number;
    /** Runs on each wait before it resolves, e.g. to change the chain between two reads. */
    onSleep?: () => void;
  } = {},
): TestEnv {
  const grpc = new FakeGrpc();
  const cvs = new FakeCvs(grpc, opts.cvs);
  const chain = new FakeChain(grpc);
  chain.evidenceByAccount.set(CI_OWNER, evidence({ address: CI_OWNER }));
  const store = VerifierStore.open(':memory:');
  const clock = { now: NOW };
  const now = (): number => clock.now;
  const audit = new AuditLog(store, new AuditCipher(AUDIT_KEY), now, 90 * DAY);
  const logger = new CaptureLogger();
  const sleeps: number[] = [];
  const deps: VerifierDeps = {
    settings: testSettings(opts.settings),
    chain,
    cvs,
    store,
    audit,
    signers: { production: new SeedAttestorSigner(ATTESTOR_SEED), ci: opts.ciSigner === false ? null : new SeedAttestorSigner(CI_SEED) },
    subjectKeys: new SubjectKeyer(HMAC_KEY),
    now,
    logger,
    metrics: new Metrics(),
    inFlight: new Set(),
    anchorBudget: new FixedWindowLimiter(opts.anchorsPerDay ?? 1000, DAY, now),
    newOwnerAnchors: { reserved: opts.anchorsReservedForNewOwners ?? 0, owners: new FixedWindowLimiter(1, DAY, now) },
    createQuotas: {
      perOwner: new FixedWindowLimiter(opts.createPerOwnerPerHour ?? 1000, HOUR, now),
      perTerms: new FixedWindowLimiter(opts.createPerTermsPerHour ?? 1000, HOUR, now),
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      opts.onSleep?.();
    },
  };
  return { deps, grpc, cvs, chain, store, audit, logger, clock, sleeps };
}

// ---------------------------------------------------------------------------
// Presentations

export interface PresentationOptions {
  credId?: string;
  idp?: number;
  /** Override the block hash the presentation names. */
  blockHash?: string;
  revealed?: Partial<Record<string, string>>;
}

/** A presentation that answers `request` (proof bytes are an empty proof list; the fake chain decides validity). */
export function makePresentation(request: VerificationRequestJson, blockHash: string, opts: PresentationOptions = {}): PresentationJson {
  const revealed: Partial<Record<string, string>> = { ...REVEALED, ...opts.revealed };
  const [claim] = request.subjectClaims;
  if (claim === undefined) throw new Error('request has no claims');
  const statement: PresentedStatement[] = claim.statements.map((s) => {
    if (s.type !== 'RevealAttribute') return structuredClone(s);
    const value = revealed[s.attributeTag];
    if (value === undefined) throw new Error(`no test value for ${s.attributeTag}`);
    return { type: 'AttributeValue', attributeTag: s.attributeTag, attributeValue: value };
  });
  return {
    type: ['VerifiablePresentation', 'ConcordiumVerifiablePresentationV1'],
    presentationContext: {
      type: 'ConcordiumContextInformationV1',
      given: structuredClone(request.context.given),
      requested: [{ label: 'BlockHash', context: opts.blockHash ?? blockHash }],
    },
    verifiableCredential: [
      {
        type: ['VerifiableCredential', 'ConcordiumVerifiableCredentialV1', 'ConcordiumAccountBasedCredential'],
        credentialSubject: { id: `did:ccd:testnet:cred:${opts.credId ?? CRED_ID}`, statement },
        issuer: `did:ccd:testnet:idp:${opts.idp ?? 0}`,
        proof: { type: 'ConcordiumZKProofV4', created: '2026-11-18T12:00:00Z', proofValue: '0000000000000000' },
      },
    ],
    proof: { type: 'ConcordiumWeakLinkingProofV1', created: '2026-11-18T12:00:00Z', proofValue: '' },
  };
}

// ---------------------------------------------------------------------------
// The flow up to attest

export interface PreparedLine {
  terms: LineTermsV1;
  termsHex: string;
  created: CreateRequestResult;
  vr: VerificationRequestJson;
  presentation: PresentationJson;
  verified: VerifyResult;
  /** A valid `/consent/attest` body. */
  body: AttestBody;
}

export interface PrepareOptions {
  type?: CredentialType;
  tier?: TierNumber;
  terms?: LineTermsV1;
  auth?: string;
  presentation?: PresentationOptions;
  /** Edit the presentation before it is verified (and anchored in the VAA). */
  editPresentation?: (p: PresentationJson) => void;
}

/** Creates a request, builds a presentation answering it, and verifies it through the attestor. */
export async function prepareLine(env: TestEnv, opts: PrepareOptions = {}): Promise<PreparedLine> {
  const type = opts.type ?? 'individual';
  const tier = opts.tier ?? 0;
  if (type === 'company') {
    for (const [addr, ev] of env.chain.evidenceByAccount) {
      env.chain.evidenceByAccount.set(addr, { ...ev, credentials: ev.credentials.map((c) => ({ ...c, ipIdentity: 4 })) });
    }
  }
  const terms = opts.terms ?? makeTerms();
  const hex = termsHex(terms);
  const created = await createVerificationRequest(env.deps, { terms: hex, credentialType: type, tier, connectionId: 'wc-topic-1' }, opts.auth);
  const vr = created.verificationRequest;
  const block = env.cvs.vraBlocks.get(vr.transactionRef);
  if (block === undefined) throw new Error('no VRA block');
  const presentation = makePresentation(vr, block, { idp: type === 'company' ? 4 : 0, ...opts.presentation });
  opts.editPresentation?.(presentation);
  const verified = await verifyPresentation(env.deps, { presentation, verificationRequest: vr });
  return {
    terms,
    termsHex: hex,
    created,
    vr,
    presentation,
    verified,
    body: { terms: hex, presentation, vraTx: vr.transactionRef, vaaTx: verified.anchorTransactionHash, auditRecordId: verified.auditRecordId },
  };
}

/** Runs `fn` and returns the VerifierError it throws (fails the test otherwise). */
export async function refusal(fn: () => Promise<unknown>): Promise<VerifierError> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof VerifierError) return e;
    throw e;
  }
  throw new Error('expected a VerifierError');
}
