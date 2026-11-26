import {
  AccountAddress,
  CcdAmount,
  type ContractAddress,
  type ContractContext,
  Energy,
  InitName,
  type InstanceInfo,
  type InvokeContractResult,
  ModuleReference,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  encodeAgentOfParams,
  encodeAgentOfResult,
  encodeExternalKeyId,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOwnerOfKeyResult,
  encodeSellerOfResult,
  encodeStanding,
  encodeStandingOfParams,
  base64urlEncode,
  cardKid,
  cardProtected,
  cardSigningInput,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  type ExternalKeyId,
  type Registration,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  toHex,
  withCardSignature,
} from '@opentab/codec';
import { CIS8, CIS8004, type AgentView as RegistryAgentView, type RegistryGrpcClient } from '@opentab/registry';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  registryAdapters,
  registryBadgeVerifier,
  registryCardSource,
  registryChain,
  registryCredentialSource,
  ViewRejectedError,
  yearMonthExpiryMs,
} from '../src/index.js';
import {
  agent,
  BUREAU,
  BUYER_KEY,
  BUYER_OWNER,
  BUYER_TOKEN,
  BUYER_WALLET,
  lineRecord,
  LINE_ID,
  registration,
  SELLER_KEY,
  SELLER_OWNER,
  SELLER_TOKEN,
  SELLER_WALLET,
  sellerRecord,
  STRANGER,
  SUBJECT_KEY,
} from './fakes.js';

type Answer = { returnValue: Uint8Array } | { reject: number } | { fail: true };

/** Answers `invokeContract` from a table keyed by `<index>|<method>|<parameter hex>`. */
class FakeGrpc implements RegistryGrpcClient {
  readonly answers = new Map<string, Answer>();
  readonly modules = new Map<string, string>([
    [`${CIS8004.address.index}`, CIS8004.moduleRef],
    [`${CIS8.address.index}`, CIS8.moduleRef],
  ]);
  readonly calls: string[] = [];

  answer(index: bigint, method: string, parameter: Uint8Array, answer: Answer): void {
    this.answers.set(`${index}|${method}|${toHex(parameter)}`, answer);
  }

  async invokeContract(context: ContractContext): Promise<InvokeContractResult> {
    const method = ReceiveName.toString(context.method);
    const key = `${context.contract.index}|${method}|${context.parameter === undefined ? '' : Parameter.toHexString(context.parameter)}`;
    this.calls.push(key);
    const a = this.answers.get(key);
    if (a === undefined) throw new Error(`no answer for ${key}`);
    if ('returnValue' in a) {
      return { tag: 'success', usedEnergy: Energy.create(500n), events: [], returnValue: ReturnValue.fromHexString(toHex(a.returnValue)) };
    }
    if ('reject' in a) {
      return {
        tag: 'failure',
        usedEnergy: Energy.create(500n),
        reason: { tag: RejectReasonTag.RejectedReceive, contractAddress: context.contract, receiveName: context.method, rejectReason: a.reject, parameter: Parameter.empty() },
      } as InvokeContractResult;
    }
    return { tag: 'failure', usedEnergy: Energy.create(500n), reason: { tag: RejectReasonTag.OutOfEnergy } } as InvokeContractResult;
  }

  async getInstanceInfo(address: ContractAddress.Type): Promise<InstanceInfo> {
    this.calls.push(`instance|${address.index}`);
    const ref = this.modules.get(`${address.index}`);
    if (ref === undefined) throw new Error('unknown instance');
    const name = address.index === CIS8004.address.index ? CIS8004.contractName : CIS8.contractName;
    return {
      version: 1,
      amount: CcdAmount.zero(),
      sourceModule: ModuleReference.fromHexString(ref),
      owner: AccountAddress.fromBase58(accountAddressToBase58(SELLER_OWNER)),
      methods: [],
      name: InitName.fromString(`init_${name}`),
    };
  }

  getAccountInfo(): never {
    throw new Error('not used');
  }
  getConsensusStatus(): never {
    throw new Error('not used');
  }
}

/** The AgentTokenId wire form (`0x08` then the u64) and a plain u64, as the views take them. */
const tokenParam = encodeAgentOfParams;
const u64Param = encodeLineOfParams;

describe('registryChain', () => {
  function setup() {
    const grpc = new FakeGrpc();
    let now = 0;
    const chain = registryChain({ client: grpc, bureau: BUREAU, now: () => now, moduleCheckTtlMs: 1_000 });
    return { grpc, chain, tick: (ms: number) => (now += ms) };
  }

  it('reads agentOf, ownerOfKey and the bureau views with the right parameters', async () => {
    const { grpc, chain } = setup();
    const buyer = agent(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET);
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(BUYER_TOKEN), { returnValue: encodeAgentOfResult(buyer) });
    grpc.answer(12801n, 'CIS-8.ownerOfKey', encodeExternalKeyId(BUYER_KEY), { returnValue: encodeOwnerOfKeyResult(registration(BUYER_OWNER, BUYER_KEY)) });
    grpc.answer(9000n, 'tab_bureau.lineOf', u64Param(LINE_ID), { returnValue: encodeLineOfResult(lineRecord()) });
    const seller = sellerRecord(SELLER_OWNER, SELLER_WALLET, SELLER_KEY);
    grpc.answer(9000n, 'tab_bureau.sellerOf', u64Param(SELLER_TOKEN), { returnValue: encodeSellerOfResult(seller) });
    const key = { kind: 'subject', subjectKey: SUBJECT_KEY } as const;
    const standing = { k: 3, openLimits: 5n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 1, onTimeCycles: 9 };
    grpc.answer(9000n, 'tab_bureau.standingOf', encodeStandingOfParams(key), { returnValue: encodeStanding(standing) });

    expect(await chain.agentOf(BUYER_TOKEN)).toEqual(buyer);
    expect(await chain.ownerOfKey(BUYER_KEY)).toEqual(registration(BUYER_OWNER, BUYER_KEY));
    expect(await chain.lineOf(LINE_ID)).toEqual(lineRecord());
    expect(await chain.sellerOf(SELLER_TOKEN)).toEqual(seller);
    expect(await chain.standingOf(key)).toEqual(standing);
  });

  it('maps missing records to null', async () => {
    const { grpc, chain } = setup();
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(5n), { returnValue: Uint8Array.of(0) });
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(6n), { reject: -7200 });
    grpc.answer(9000n, 'tab_bureau.lineOf', u64Param(9n), { returnValue: Uint8Array.of(0) });
    expect(await chain.agentOf(5n)).toBeNull();
    expect(await chain.agentOf(6n)).toBeNull();
    expect(await chain.lineOf(9n)).toBeNull();
  });

  it('fails closed on rejections, node failures, wrong tokens and trailing bytes', async () => {
    const { grpc, chain } = setup();
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(7n), { reject: -1 });
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(8n), { fail: true });
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(9n), { returnValue: encodeAgentOfResult(agent(10n, BUYER_OWNER, null)) });
    grpc.answer(9000n, 'tab_bureau.lineOf', u64Param(1n), { returnValue: Uint8Array.of(...encodeLineOfResult(lineRecord()), 0) });
    await expect(chain.agentOf(7n)).rejects.toBeInstanceOf(ViewRejectedError);
    await expect(chain.agentOf(7n)).rejects.toMatchObject({ rejectCode: -1 });
    await expect(chain.agentOf(8n)).rejects.toMatchObject({ rejectCode: undefined });
    await expect(chain.agentOf(9n)).rejects.toThrow(/token 10/);
    await expect(chain.lineOf(1n)).rejects.toThrow();
  });

  it('caches a passed module check for the TTL and never caches a failure', async () => {
    const { grpc, chain, tick } = setup();
    expect(await chain.registryModulesOk()).toBe(true);
    expect(await chain.registryModulesOk()).toBe(true);
    expect(grpc.calls.filter((c) => c.startsWith('instance'))).toHaveLength(2);
    tick(1_000);
    grpc.modules.set(`${CIS8.address.index}`, 'ff'.repeat(32));
    expect(await chain.registryModulesOk()).toBe(false);
    expect(await chain.registryModulesOk()).toBe(false);
    expect(grpc.calls.filter((c) => c.startsWith('instance'))).toHaveLength(6);
  });
});

describe('registryCardSource', () => {
  const card = { name: 'Meter', url: 'https://seller.example/a2a' };
  const bytes = new TextEncoder().encode(JSON.stringify(card));
  const dataUri = `data:application/json;base64,${Buffer.from(bytes).toString('base64')}`;

  function chainWith(view: ReturnType<typeof agent> | null, ownerOfKey: (key: ExternalKeyId) => Promise<Registration | null> = async () => null) {
    let reads = 0;
    return { reads: () => reads, chain: { agentOf: async () => (reads++, view), ownerOfKey } };
  }

  it('returns the card only when its bytes hash to metadata_hash, and caches it', async () => {
    const ok = chainWith({ ...agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, dataUri), metadataHash: sha256(bytes) });
    const source = registryCardSource(ok.chain);
    expect(await source.verifiedCard(SELLER_TOKEN)).toEqual({ tokenId: SELLER_TOKEN, json: card, signature: { status: 'unsigned' } });
    await source.verifiedCard(SELLER_TOKEN);
    expect(ok.reads()).toBe(1);

    const tampered = chainWith({ ...agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, dataUri), metadataHash: sha256(Uint8Array.of(1)) });
    expect(await registryCardSource(tampered.chain).verifiedCard(SELLER_TOKEN)).toBeNull();
  });

  it('returns null without a card and throws when the fetch fails', async () => {
    expect(await registryCardSource(chainWith(null).chain).verifiedCard(1n)).toBeNull();
    expect(await registryCardSource(chainWith(agent(1n, SELLER_OWNER, null)).chain).verifiedCard(1n)).toBeNull();
    const notJson = new TextEncoder().encode('not json');
    const nj = chainWith({ ...agent(1n, SELLER_OWNER, null, `data:,not%20json`), metadataHash: sha256(notJson) });
    expect(await registryCardSource(nj.chain).verifiedCard(1n)).toBeNull();
    const broken = chainWith({ ...agent(1n, SELLER_OWNER, null, 'data:;base64,%%%'), metadataHash: sha256(bytes) });
    await expect(registryCardSource(broken.chain).verifiedCard(1n)).rejects.toThrow(/card fetch failed/);
    const ftp = chainWith({ ...agent(1n, SELLER_OWNER, null, 'ftp://seller.example/card.json'), metadataHash: sha256(bytes) });
    await expect(registryCardSource(ftp.chain).verifiedCard(1n)).rejects.toThrow(/card fetch failed/);
  });

  describe('a signed card (spec §2.12)', () => {
    const seed = sha256(new TextEncoder().encode('opentab test-only seed: handshake card signer'));
    const keyId = ed25519KeyId(ed25519PublicKey(seed));
    const unsignedCard = {
      name: 'Meter',
      description: 'A TEST-ONLY card.',
      supportedInterfaces: [{ url: 'https://seller.example/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      version: '1.0.0',
      capabilities: {},
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [{ id: 's', name: 'S', description: 'S.', tags: ['t'] }],
    };
    const prot = cardProtected(cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId }));
    const signed = withCardSignature(unsignedCard, { protected: prot, signature: base64urlEncode(ed25519Sign(cardSigningInput(prot, unsignedCard), seed)) });
    const signedBytes = new TextEncoder().encode(JSON.stringify(signed));
    const uri = `data:application/json;base64,${Buffer.from(signedBytes).toString('base64')}`;
    const view = { ...agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, uri), metadataHash: sha256(signedBytes) };
    const binding = (owner: Uint8Array, status: 'Active' | 'Revoked' = 'Active') => async (key: ExternalKeyId): Promise<Registration> => ({
      owner,
      externalKey: key,
      proofScheme: 'solana-ed25519',
      metadata: [],
      status,
      lastUpdated: 0n,
    });

    it("is valid when CIS-8 binds the signer to the agent's owner", async () => {
      const r = await registryCardSource(chainWith(view, binding(SELLER_OWNER)).chain).verifiedCard(SELLER_TOKEN);
      expect(r?.signature).toEqual({ status: 'valid' });
    });

    it('is invalid when the key is revoked, bound to someone else or not bound, and its reason is named', async () => {
      const revoked = await registryCardSource(chainWith(view, binding(SELLER_OWNER, 'Revoked')).chain).verifiedCard(SELLER_TOKEN);
      expect(revoked?.signature).toEqual({ status: 'invalid', reason: 'signature 0: key_revoked' });
      const other = await registryCardSource(chainWith(view, binding(STRANGER)).chain).verifiedCard(SELLER_TOKEN);
      expect(other?.signature).toEqual({ status: 'invalid', reason: 'signature 0: key_other_owner' });
      const none = await registryCardSource(chainWith(view).chain).verifiedCard(SELLER_TOKEN);
      expect(none?.signature).toEqual({ status: 'invalid', reason: 'signature 0: key_not_registered' });
    });

    it('is unverifiable, never invalid, when every signature names a key outside CIS-8 (a stock A2A SDK)', async () => {
      const es256 = { protected: base64urlEncode(new TextEncoder().encode('{"alg":"ES256","kid":"hs-interop-test-v1","jku":"https://seller.example/jwks.json"}')), signature: base64urlEncode(new Uint8Array(64)) };
      const stockBytes = new TextEncoder().encode(JSON.stringify({ ...unsignedCard, signatures: [es256] }));
      const stockUri = `data:application/json;base64,${Buffer.from(stockBytes).toString('base64')}`;
      let reads = 0;
      const stock = chainWith({ ...agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, stockUri), metadataHash: sha256(stockBytes) }, async (key) => {
        reads++;
        return binding(SELLER_OWNER)(key);
      });
      expect((await registryCardSource(stock.chain).verifiedCard(SELLER_TOKEN))?.signature).toEqual({ status: 'unverifiable' });
      expect(reads).toBe(0);
    });

    it('throws, uncached, when CIS-8 cannot be read', async () => {
      let fail = true;
      const flaky = chainWith(view, async (key) => {
        if (fail) throw new Error('UNAVAILABLE');
        return binding(SELLER_OWNER)(key);
      });
      const source = registryCardSource(flaky.chain);
      await expect(source.verifiedCard(SELLER_TOKEN)).rejects.toThrow('UNAVAILABLE');
      fail = false;
      expect((await source.verifiedCard(SELLER_TOKEN))?.signature).toEqual({ status: 'valid' });
    });
  });
});

describe('registryBadgeVerifier', () => {
  function registryAgent(uri: string | null, metadataHash: string | null): RegistryAgentView {
    return {
      tokenId: BUYER_TOKEN,
      ownerAccount: accountAddressToBase58(BUYER_OWNER),
      agentUri: uri,
      metadataHash,
      externalReference: null,
      agentWallet: accountAddressToBase58(BUYER_WALLET),
      status: 'Active',
      registeredAt: 0n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
  }

  it('reports the local verdict, and caches it', async () => {
    let reads = 0;
    const missing = registryBadgeVerifier({ agentOf: async () => (reads++, null) });
    expect(await missing.verifyBadge(BUYER_TOKEN)).toEqual({ valid: false, issues: ['agent not found on chain'] });
    await missing.verifyBadge(BUYER_TOKEN);
    expect(reads).toBe(1);

    const cardBytes = new TextEncoder().encode('{}');
    const uri = `data:application/json;base64,${Buffer.from(cardBytes).toString('base64')}`;
    const noBadge = registryBadgeVerifier({ agentOf: async () => registryAgent(uri, toHex(sha256(cardBytes))) });
    const verdict = await noBadge.verifyBadge(BUYER_TOKEN);
    expect(verdict.valid).toBe(false);
    expect(verdict.issues).toContain('card has no Concordium badge');
  });

  it('throws, and caches nothing, when the card could not be fetched; the badge and card sources alike', async () => {
    // A card host on 127.0.0.1 (allowed by the test-only origin list) that answers 503 until told otherwise.
    const cardBytes = new TextEncoder().encode('{}');
    let status = 503;
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 200 ? cardBytes : 'unavailable');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const fetch = { testOnlyAllowOrigins: [origin] };
      const view = registryAgent(`${origin}/cards/1.json`, toHex(sha256(cardBytes)));
      const badges = registryBadgeVerifier({ agentOf: async () => view }, { fetch });
      const cards = registryCardSource(
        { agentOf: async () => ({ ...agent(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET, view.agentUri), metadataHash: sha256(cardBytes) }), ownerOfKey: async () => null },
        { fetch },
      );
      // A failed fetch is not an invalid badge: it throws, every time, and each call fetches again.
      await expect(badges.verifyBadge(BUYER_TOKEN)).rejects.toThrow('card fetch failed: HTTP 503');
      await expect(badges.verifyBadge(BUYER_TOKEN)).rejects.toThrow('card fetch failed: HTTP 503');
      await expect(cards.verifiedCard(BUYER_TOKEN)).rejects.toThrow('card fetch failed: HTTP 503');
      await expect(cards.verifiedCard(BUYER_TOKEN)).rejects.toThrow('card fetch failed: HTTP 503');
      expect(requests).toBe(4);
      // Once the host answers, the verdict and the card are cached.
      status = 200;
      expect(await badges.verifyBadge(BUYER_TOKEN)).toMatchObject({ valid: false, issues: expect.arrayContaining(['card has no Concordium badge']) });
      expect(await badges.verifyBadge(BUYER_TOKEN)).toMatchObject({ valid: false });
      expect(await cards.verifiedCard(BUYER_TOKEN)).toEqual({ tokenId: BUYER_TOKEN, json: {}, signature: { status: 'unsigned' } });
      expect(await cards.verifiedCard(BUYER_TOKEN)).toEqual({ tokenId: BUYER_TOKEN, json: {}, signature: { status: 'unsigned' } });
      expect(requests).toBe(6);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('throws for a card URI no fetch can serve, as the card source does', async () => {
    const view = registryAgent('data:;base64,%%%', null);
    await expect(registryBadgeVerifier({ agentOf: async () => view }).verifyBadge(BUYER_TOKEN)).rejects.toThrow(/card fetch failed/);
    // No agent_uri: nothing to fetch, so the verdict (invalid) stands and is cached.
    expect(await registryBadgeVerifier({ agentOf: async () => registryAgent(null, null) }).verifyBadge(BUYER_TOKEN)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining(['agent has no agent_uri']),
    });
  });
});

describe('registryCredentialSource', () => {
  it('turns validTo months into expiry instants', async () => {
    const seen: string[] = [];
    const source = registryCredentialSource({
      accountEvidence: async (address: string) => {
        seen.push(address);
        return {
          address,
          accountIndex: 1n,
          accountThreshold: 1,
          isInitialAccount: false,
          credentials: [
            { index: 0, type: 'normal', credId: '00'.repeat(48), ipIdentity: 0, policy: { createdAt: '202501', validTo: '202712' }, revocationThreshold: 1, arData: [] },
            { index: 1, type: 'normal', credId: '11'.repeat(48), ipIdentity: 0, policy: { createdAt: '202501', validTo: '202803' }, revocationThreshold: 1, arData: [] },
          ],
        };
      },
    });
    expect(await source.credentialExpiries(BUYER_OWNER)).toEqual([BigInt(Date.UTC(2028, 0, 1)), BigInt(Date.UTC(2028, 3, 1))]);
    expect(seen).toEqual([accountAddressToBase58(BUYER_OWNER)]);
  });

  it('caches each account for the TTL and never caches a failure', async () => {
    let t = 0;
    let calls = 0;
    let failing = true;
    const source = registryCredentialSource(
      {
        accountEvidence: async (address: string) => {
          calls++;
          if (failing) throw new Error('node down');
          return { address, accountIndex: 1n, accountThreshold: 1, isInitialAccount: false, credentials: [] };
        },
      },
      { ttlMs: 1_000, now: () => t },
    );
    await expect(source.credentialExpiries(BUYER_OWNER)).rejects.toThrow('node down');
    failing = false;
    expect(await source.credentialExpiries(BUYER_OWNER)).toEqual([]);
    expect(await source.credentialExpiries(BUYER_OWNER)).toEqual([]);
    expect(calls).toBe(2);
    await source.credentialExpiries(STRANGER);
    expect(calls).toBe(3);
    t = 1_000;
    await source.credentialExpiries(BUYER_OWNER);
    expect(calls).toBe(4);
  });

  it('yearMonthExpiryMs validates its input', () => {
    expect(yearMonthExpiryMs('202611')).toBe(BigInt(Date.UTC(2026, 11, 1)));
    for (const bad of ['202613', '2026-11', '20261', '']) expect(() => yearMonthExpiryMs(bad)).toThrow(RangeError);
  });
});

describe('registryAdapters', () => {
  it('wires every port over one client', async () => {
    const grpc = new FakeGrpc();
    grpc.answer(12802n, 'CIS-8004.agentOf', tokenParam(1n), { returnValue: Uint8Array.of(0) });
    const adapters = registryAdapters({ client: grpc, bureau: BUREAU, energy: 50_000n });
    expect(await adapters.chain.agentOf(1n)).toBeNull();
    expect(await adapters.cards.verifiedCard(1n)).toBeNull();
    expect(await adapters.badges.verifyBadge(1n)).toMatchObject({ valid: false });
    expect(typeof adapters.credentials.credentialExpiries).toBe('function');
  });
});
