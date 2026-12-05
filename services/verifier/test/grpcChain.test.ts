import { AccountAddress, CcdAmount, type ConcordiumGRPCClient, CredentialStatus, RpcError, VerifiablePresentationV1, VerificationRequestV1 } from '@concordium/web-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chainFailureFields, GrpcChain } from '../src/adapters/grpcChain.js';
import { VerifierError } from '../src/errors.js';
import type { VerificationRequestJson } from '../src/v1.js';
import { agent, ANCHOR, evidence, FakeGrpc, makePresentation, OWNER } from './helpers.js';

// verifyWithNode needs real ZK proofs and a node; replace only that function.
const verifyWithNode = vi.hoisted(() => vi.fn());
vi.mock('@concordium/web-sdk', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@concordium/web-sdk')>();
  return { ...mod, VerifiablePresentationV1: { ...mod.VerifiablePresentationV1, verifyWithNode } };
});

async function err(p: Promise<unknown>): Promise<VerifierError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VerifierError) return e;
    throw e;
  }
  throw new Error('expected a VerifierError');
}

const VR: VerificationRequestJson = {
  type: 'ConcordiumVerificationRequestV1',
  context: { type: 'ConcordiumUnfilledContextInformationV1', given: [{ label: 'Nonce', context: '00'.repeat(32) }], requested: ['BlockHash'] },
  subjectClaims: [{ type: 'identity', source: ['accountCredential'], statements: [{ type: 'AttributeInSet', attributeTag: 'legalCountry', set: ['DE'] }], issuers: ['did:ccd:testnet:idp:4'] }],
  transactionRef: '00'.repeat(32),
};

describe('GrpcChain', () => {
  const registry = {
    accountEvidence: vi.fn(async (address: string) => evidence({ address })),
    agentOf: vi.fn(async () => agent()),
  };
  beforeEach(() => verifyWithNode.mockReset());

  it('checks anchors against its anchor account', async () => {
    const grpc = new FakeGrpc();
    const sdk = VerificationRequestV1.fromJSON(VR);
    const { tx, blockHash } = grpc.registerData(VerificationRequestV1.createAnchor(sdk.context, sdk.subjectClaims));
    const anchored = VerificationRequestV1.fromJSON({ ...VR, transactionRef: tx });
    await expect(new GrpcChain(grpc as unknown as ConcordiumGRPCClient, registry, ANCHOR).checkRequestAnchor(anchored)).resolves.toEqual({ blockHash });
    expect((await err(new GrpcChain(grpc as unknown as ConcordiumGRPCClient, registry, OWNER).checkRequestAnchor(anchored))).code).toBe(
      'anchor_wrong_sender',
    );
  });

  it('maps verifyWithNode results and errors', async () => {
    const chain = new GrpcChain({} as ConcordiumGRPCClient, registry, ANCHOR);
    const p = VerifiablePresentationV1.fromJSON(makePresentation(VR, '11'.repeat(32), { idp: 4 }));
    verifyWithNode.mockResolvedValueOnce({ type: 'success', result: { request: {}, credentialsStatus: [CredentialStatus.Active, CredentialStatus.Expired] } });
    await expect(chain.verifyPresentation(p)).resolves.toEqual({ ok: true, statuses: ['Active', 'Expired'] });
    verifyWithNode.mockResolvedValueOnce({ type: 'success', result: { request: {}, credentialsStatus: [CredentialStatus.Revoked, CredentialStatus.NotActivated] } });
    await expect(chain.verifyPresentation(p)).resolves.toEqual({ ok: true, statuses: ['Revoked', 'NotActivated'] });
    verifyWithNode.mockResolvedValueOnce({ type: 'failed', error: new Error('bad proof') });
    await expect(chain.verifyPresentation(p)).resolves.toEqual({ ok: false });
    // Metadata lookups throw for initial or unknown credentials: a verdict, not an outage.
    verifyWithNode.mockRejectedValueOnce(new Error('Initial credential cannot be used'));
    await expect(chain.verifyPresentation(p)).resolves.toEqual({ ok: false });
    verifyWithNode.mockRejectedValueOnce(new RpcError('no such credential', 'NOT_FOUND'));
    await expect(chain.verifyPresentation(p)).resolves.toEqual({ ok: false });
    verifyWithNode.mockRejectedValueOnce(new RpcError('down', 'UNAVAILABLE'));
    expect((await err(chain.verifyPresentation(p))).code).toBe('chain_unavailable');
    expect(verifyWithNode.mock.calls[0]?.[2]).toBe('Testnet');
  });

  it('delegates registry reads and maps their failures', async () => {
    const chain = new GrpcChain({} as ConcordiumGRPCClient, registry, ANCHOR);
    await expect(chain.accountEvidence(OWNER)).resolves.toMatchObject({ address: OWNER });
    await expect(chain.agentOf(42n)).resolves.toMatchObject({ tokenId: 42n });
    registry.accountEvidence.mockRejectedValueOnce(new RpcError('no account', 'NOT_FOUND'));
    expect((await err(chain.accountEvidence(OWNER))).code).toBe('owner_not_found');
    registry.accountEvidence.mockRejectedValueOnce(new Error('parse'));
    expect((await err(chain.accountEvidence(OWNER))).code).toBe('chain_unavailable');
    registry.agentOf.mockRejectedValueOnce(new Error('registry module changed'));
    expect((await err(chain.agentOf(42n))).code).toBe('chain_unavailable');
  });

  it('reports each read that ends in chain_unavailable, with primitive fields', async () => {
    const seen: Record<string, string>[] = [];
    const chain = new GrpcChain({} as ConcordiumGRPCClient, registry, ANCHOR, undefined, (read, e) => seen.push(chainFailureFields(read, e)));
    registry.agentOf.mockRejectedValueOnce(new RpcError('Received HTTP status code 429', 'UNAVAILABLE'));
    expect((await err(chain.agentOf(42n))).code).toBe('chain_unavailable');
    registry.accountEvidence.mockRejectedValueOnce(new RpcError('no account', 'NOT_FOUND'));
    expect((await err(chain.accountEvidence(OWNER))).code).toBe('owner_not_found');
    registry.accountEvidence.mockRejectedValueOnce(new Error('deadline exceeded'));
    expect((await err(chain.accountEvidence(OWNER))).code).toBe('chain_unavailable');
    expect(seen).toEqual([
      { read: 'agentOf', error: 'RpcError', code: 'UNAVAILABLE', message: 'Received HTTP status code 429' },
      { read: 'accountEvidence', error: 'Error', code: '', message: 'deadline exceeded' },
    ]);
  });

  it('reads the available balance of an account, and reports a failed read', async () => {
    const seen: string[] = [];
    const asked: string[] = [];
    const grpc = {
      getAccountInfo: vi.fn(async (address: AccountAddress.Type) => {
        asked.push(AccountAddress.toBase58(address));
        return { accountAvailableBalance: CcdAmount.fromMicroCcd(1_234_567n) };
      }),
    };
    const chain = new GrpcChain(grpc as unknown as ConcordiumGRPCClient, registry, ANCHOR, undefined, (read) => seen.push(read));
    await expect(chain.accountBalance(ANCHOR)).resolves.toBe(1_234_567n);
    expect(asked).toEqual([ANCHOR]);
    grpc.getAccountInfo.mockRejectedValueOnce(new RpcError('Received HTTP status code 429', 'UNAVAILABLE'));
    expect((await err(chain.accountBalance(ANCHOR))).code).toBe('chain_unavailable');
    expect(seen).toEqual(['accountBalance']);
  });
});
