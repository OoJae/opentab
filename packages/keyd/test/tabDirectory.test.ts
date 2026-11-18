import {
  BlockHash,
  type ConsensusStatus,
  type ContractContext,
  Energy,
  type InvokeContractResult,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import {
  ed25519KeyId,
  ed25519PublicKey,
  encodeSellerOfResult,
  encodeTabOfResult,
  type SellerView,
  type TabView,
  TESTNET_GENESIS_HEX,
  toHex,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { BureauTabDirectory, type BureauGrpcClient } from '../src/chain/bureauTabDirectory.js';
import { KeydError } from '../src/errors.js';
import { BUREAU, GENESIS, OTHER_SELLER_SEED, SELLER_PUB, testBytes32 } from './helpers.js';

const SELLER_OWNER = testBytes32('seller owner');
const ROTATED = ed25519PublicKey(OTHER_SELLER_SEED);

function tabView(over: Partial<TabView> = {}): TabView {
  return {
    lineId: 3n,
    sellerToken: 55n,
    sellerOwner: SELLER_OWNER,
    sellerWallet: testBytes32('seller wallet'),
    sellerKey: SELLER_PUB,
    limit: 10_000_000n,
    cycleMs: 3_600_000n,
    graceMs: 600_000n,
    settleWindowMs: 86_400_000n,
    maxLanes: 8,
    openedAt: 1_799_000_000_000n,
    lanes: Array.from({ length: 8 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: testBytes32('agreement'),
    ...over,
  };
}

function sellerView(over: Partial<SellerView> = {}): SellerView {
  return {
    owner: SELLER_OWNER,
    wallet: testBytes32('seller wallet'),
    idp: 0,
    createdAt: 1n,
    sessionKey: ed25519KeyId(ROTATED),
    policy: {
      maxTabLimit: 1n,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 10,
      priceScheduleHash: testBytes32('prices'),
      admitBadgeInvalid: false,
    },
    registeredAt: 1n,
    day: 1n,
    tabsToday: 0,
    ...over,
  };
}

class FakeNode implements BureauGrpcClient {
  calls: string[] = [];
  tab: TabView | null = tabView();
  seller: SellerView | null = sellerView();
  fail: string | null = null;
  genesis = TESTNET_GENESIS_HEX;

  async invokeContract(ctx: ContractContext): Promise<InvokeContractResult> {
    const method = ReceiveName.toString(ctx.method);
    this.calls.push(`${method}|${ctx.parameter === undefined ? '' : Parameter.toHexString(ctx.parameter)}`);
    if (this.fail === method) {
      return {
        tag: 'failure',
        usedEnergy: Energy.create(1n),
        reason: { tag: RejectReasonTag.RejectedReceive, contractAddress: ctx.contract, receiveName: ctx.method, rejectReason: -1, parameter: Parameter.empty() },
      } as InvokeContractResult;
    }
    const bytes = method === 'tab_bureau.tabOf' ? encodeTabOfResult(this.tab) : encodeSellerOfResult(this.seller);
    return { tag: 'success', usedEnergy: Energy.create(1n), events: [], returnValue: ReturnValue.fromHexString(toHex(bytes)) } as InvokeContractResult;
  }

  async getConsensusStatus(): Promise<ConsensusStatus> {
    this.calls.push('getConsensusStatus');
    return { genesisBlock: BlockHash.fromHexString(this.genesis) } as unknown as ConsensusStatus;
  }
}

describe('BureauTabDirectory', () => {
  it('reads tabOf and sellerOf and accepts the snapshot key plus the current key of the same owner', async () => {
    const node = new FakeNode();
    const dir = new BureauTabDirectory(node, { bureau: BUREAU, expectGenesis: GENESIS });
    const terms = await dir.tabTerms(7n);
    expect(terms).toEqual({
      tabId: 7n,
      maxLanes: 8,
      openedAt: 1_799_000_000_000n,
      cycleMs: 3_600_000n,
      sellerKeys: [SELLER_PUB, ROTATED],
      onChainLimit: 10_000_000n,
    });
    expect(node.calls).toEqual(['getConsensusStatus', 'tab_bureau.tabOf|0700000000000000', 'tab_bureau.sellerOf|3700000000000000']);
  });

  it('reads the on-chain bound keyd clamps every voucher policy to: settled_total + limit', async () => {
    const node = new FakeNode();
    node.tab = tabView({ settledTotal: 4_000_000n, limit: 10_000_000n });
    expect((await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n))?.onChainLimit).toBe(14_000_000n);
  });

  it('drops the current key once the seller agent changed hands, and de-duplicates an unrotated key', async () => {
    const node = new FakeNode();
    node.seller = sellerView({ owner: testBytes32('new owner') });
    expect((await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n))!.sellerKeys).toEqual([SELLER_PUB]);
    node.seller = sellerView({ sessionKey: ed25519KeyId(SELLER_PUB) });
    expect((await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n))!.sellerKeys).toEqual([SELLER_PUB]);
    node.seller = null;
    expect((await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n))!.sellerKeys).toEqual([SELLER_PUB]);
  });

  it('caches terms until the TTL or a fresh read, and never caches a missing tab', async () => {
    const node = new FakeNode();
    let now = 0;
    const dir = new BureauTabDirectory(node, { bureau: BUREAU, ttlMs: 1_000, now: () => now });
    await dir.tabTerms(7n);
    await dir.tabTerms(7n);
    expect(node.calls.filter((c) => c.startsWith('tab_bureau.tabOf'))).toHaveLength(1);
    await dir.tabTerms(7n, { fresh: true });
    now = 2_000;
    await dir.tabTerms(7n);
    expect(node.calls.filter((c) => c.startsWith('tab_bureau.tabOf'))).toHaveLength(3);
    node.tab = null;
    expect(await dir.tabTerms(8n)).toBeNull();
    expect(await dir.tabTerms(8n)).toBeNull();
    expect(node.calls.filter((c) => c.startsWith('tab_bureau.tabOf|08'))).toHaveLength(2);
  });

  it('fails closed on a wrong network, a rejected view or malformed bytes', async () => {
    const wrong = new FakeNode();
    wrong.genesis = 'ab'.repeat(32);
    await expect(new BureauTabDirectory(wrong, { bureau: BUREAU, expectGenesis: GENESIS }).tabTerms(7n)).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'wrong_network',
    );
    const rejected = new FakeNode();
    rejected.fail = 'tab_bureau.tabOf';
    await expect(new BureauTabDirectory(rejected, { bureau: BUREAU }).tabTerms(7n)).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'unavailable',
    );
    const garbage = new FakeNode();
    garbage.invokeContract = async () =>
      ({ tag: 'success', usedEnergy: Energy.create(1n), events: [], returnValue: ReturnValue.fromHexString('01ff') }) as InvokeContractResult;
    await expect(new BureauTabDirectory(garbage, { bureau: BUREAU }).tabTerms(7n)).rejects.toThrow();
  });
});
