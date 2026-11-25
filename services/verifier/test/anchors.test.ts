import {
  type BlockItemStatus,
  RpcError,
  TransactionStatusEnum,
  VerifiablePresentationV1,
  VerificationAuditRecordV1,
  VerificationRequestV1,
} from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { auditAnchorHash, checkAnchor, requestAnchorHash } from '../src/anchors.js';
import { VerifierError } from '../src/errors.js';
import { DEFAULT_POLICY, requestedClaims } from '../src/policy.js';
import type { VerificationRequestJson } from '../src/v1.js';
import { ANCHOR, FakeGrpc, makePresentation, NOW, registerDataStatus, STRANGER } from './helpers.js';

function requestJson(contextString = 'ab'.repeat(32)): VerificationRequestJson {
  return {
    type: 'ConcordiumVerificationRequestV1',
    context: {
      type: 'ConcordiumUnfilledContextInformationV1',
      given: [
        { label: 'Nonce', context: '11'.repeat(32) },
        { label: 'ConnectionID', context: 'wc' },
        { label: 'ResourceID', context: 'r' },
        { label: 'ContextString', context: contextString },
      ],
      requested: ['BlockHash'],
    },
    subjectClaims: requestedClaims(DEFAULT_POLICY, 'individual', 0, NOW + 86_400_000, NOW),
    transactionRef: 'ef'.repeat(32),
  };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VerifierError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('CCDVRA anchors', () => {
  const sdk = VerificationRequestV1.fromJSON(requestJson());
  const anchor = VerificationRequestV1.createAnchor(sdk.context, sdk.subjectClaims);

  it('requestAnchorHash is the hash inside the SDK anchor', () => {
    expect(VerificationRequestV1.decodeAnchor(anchor).hash).toEqual(requestAnchorHash(sdk));
  });

  it('accepts a finalized RegisterData anchor from the anchor account and returns its block', async () => {
    const grpc = new FakeGrpc();
    const { tx, blockHash } = grpc.registerData(anchor);
    await expect(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR)).resolves.toEqual({ blockHash });
  });

  it('refuses an anchor of another request (tampered context string)', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(anchor);
    const tampered = VerificationRequestV1.fromJSON(requestJson('cd'.repeat(32)));
    expect(await code(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(tampered), ANCHOR))).toBe('anchor_mismatch');
  });

  it('refuses an anchor sent by another account', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(anchor, { sender: STRANGER });
    expect(await code(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR))).toBe('anchor_wrong_sender');
  });

  it('refuses received and committed anchors (409) and unknown ones', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(anchor);
    const finalized = grpc.statuses.get(tx)!;
    if (finalized.status !== TransactionStatusEnum.Finalized) throw new Error('fixture');
    grpc.statuses.set(tx, { status: TransactionStatusEnum.Committed, outcomes: [finalized.outcome] });
    const e = await checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR).catch((x: VerifierError) => x);
    expect([(e as VerifierError).code, (e as VerifierError).status]).toEqual(['anchor_not_finalized', 409]);
    grpc.statuses.set(tx, { status: TransactionStatusEnum.Received });
    expect(await code(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR))).toBe('anchor_not_finalized');
    expect(await code(checkAnchor(grpc, '00'.repeat(32), 'CCDVRA', requestAnchorHash(sdk), ANCHOR))).toBe('anchor_not_found');
  });

  it('waits for a committed anchor to finalize', async () => {
    const grpc = new FakeGrpc();
    const { tx, blockHash } = grpc.registerData(anchor);
    const finalized = grpc.statuses.get(tx)!;
    if (finalized.status !== TransactionStatusEnum.Finalized) throw new Error('fixture');
    grpc.statuses.set(tx, { status: TransactionStatusEnum.Committed, outcomes: [finalized.outcome] });
    let clock = 0;
    const slept: number[] = [];
    const wait = {
      timeoutMs: 60_000,
      pollMs: 2_000,
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms);
        clock += ms;
        if (slept.length === 3) grpc.statuses.set(tx, finalized);
      },
    };
    await expect(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR, wait)).resolves.toEqual({ blockHash });
    expect(slept).toEqual([2_000, 2_000, 2_000]);
  });

  it('gives up with anchor_not_finalized when the wait runs out', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(anchor);
    grpc.statuses.set(tx, { status: TransactionStatusEnum.Received });
    let clock = 0;
    let polls = 0;
    const wait = { timeoutMs: 60_000, pollMs: 2_000, now: () => clock, sleep: async (ms: number) => void (polls++, (clock += ms)) };
    expect(await code(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR, wait))).toBe('anchor_not_finalized');
    expect(polls).toBe(30);
    expect(clock).toBe(60_000);
  });

  it('maps node failures to chain_unavailable (503)', async () => {
    const grpc = new FakeGrpc();
    grpc.failWith = new RpcError('unavailable', 'UNAVAILABLE');
    const e = await checkAnchor(grpc, '00'.repeat(32), 'CCDVRA', requestAnchorHash(sdk), ANCHOR).catch((x: VerifierError) => x);
    expect([(e as VerifierError).code, (e as VerifierError).status]).toEqual(['chain_unavailable', 503]);
  });

  it('refuses other transaction types and unknown summaries', async () => {
    const grpc = new FakeGrpc();
    const status = registerDataStatus(anchor, ANCHOR, '22'.repeat(32)) as BlockItemStatus & { outcome: { summary: Record<string, unknown> } };
    status.outcome.summary['transactionType'] = 'transfer';
    grpc.statuses.set('aa'.repeat(32), status);
    expect(await code(checkAnchor(grpc, 'aa'.repeat(32), 'CCDVRA', requestAnchorHash(sdk), ANCHOR))).toBe('anchor_wrong_type');
    const unknown = registerDataStatus(anchor, ANCHOR, '22'.repeat(32)) as BlockItemStatus & { outcome: { summary: unknown } };
    unknown.outcome.summary = null;
    grpc.statuses.set('bb'.repeat(32), unknown);
    expect(await code(checkAnchor(grpc, 'bb'.repeat(32), 'CCDVRA', requestAnchorHash(sdk), ANCHOR))).toBe('anchor_wrong_type');
  });

  it('refuses payloads that do not decode as the expected anchor type', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(Uint8Array.of(1, 2, 3));
    expect(await code(checkAnchor(grpc, tx, 'CCDVRA', requestAnchorHash(sdk), ANCHOR))).toBe('anchor_mismatch');
  });
});

describe('CCDVAA anchors', () => {
  const vr = requestJson();
  const sdkRequest = VerificationRequestV1.fromJSON(vr);
  const presentation = VerifiablePresentationV1.fromJSON(makePresentation(vr, '22'.repeat(32)));
  const record = VerificationAuditRecordV1.create('opentab-1', sdkRequest, presentation);

  it('accepts the audit anchor of exactly this record', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(VerificationAuditRecordV1.createAnchor(record));
    await expect(checkAnchor(grpc, tx, 'CCDVAA', auditAnchorHash(record), ANCHOR)).resolves.toBeDefined();
  });

  it('refuses a record with another id', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(VerificationAuditRecordV1.createAnchor(record));
    const other = VerificationAuditRecordV1.create('opentab-2', sdkRequest, presentation);
    expect(await code(checkAnchor(grpc, tx, 'CCDVAA', auditAnchorHash(other), ANCHOR))).toBe('anchor_mismatch');
  });

  it('refuses a VRA presented as a VAA (anchor types are not interchangeable)', async () => {
    const grpc = new FakeGrpc();
    const { tx } = grpc.registerData(VerificationRequestV1.createAnchor(sdkRequest.context, sdkRequest.subjectClaims));
    expect(await code(checkAnchor(grpc, tx, 'CCDVAA', auditAnchorHash(record), ANCHOR))).toBe('anchor_mismatch');
  });
});
