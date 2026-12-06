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
  VoucherV1Codec,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { BureauTabDirectory, type BureauGrpcClient } from '../src/chain/bureauTabDirectory.js';
import { isTransientNodeError, ReadRetry } from '../src/chain/retry.js';
import { KeydError } from '../src/errors.js';
import { LocalKeyring } from '../src/local.js';
import { BUREAU, BUYER_PUB, BUYER_SEED, GENESIS, OTHER_SELLER_SEED, SELLER_PUB, T0, testBytes32, voucher } from './helpers.js';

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
  /**
   * Runs after the node has read its state for a call and before it answers: it may delay the
   * answer or throw (a transport error). Gets the method name (`getConsensusStatus` or the view).
   */
  hook: ((method: string) => void | Promise<void>) | null = null;

  count(prefix: string): number {
    return this.calls.filter((c) => c.startsWith(prefix)).length;
  }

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
    await this.hook?.(method);
    return { tag: 'success', usedEnergy: Energy.create(1n), events: [], returnValue: ReturnValue.fromHexString(toHex(bytes)) } as InvokeContractResult;
  }

  async getConsensusStatus(): Promise<ConsensusStatus> {
    this.calls.push('getConsensusStatus');
    const genesis = this.genesis;
    await this.hook?.('getConsensusStatus');
    return { genesisBlock: BlockHash.fromHexString(genesis) } as unknown as ConsensusStatus;
  }
}

/** An error as the web-sdk's gRPC transport throws it (protobuf-ts RpcError: a status name in `code`). */
function rpcError(code: string, message: string = code): Error {
  return Object.assign(new Error(message), { name: 'RpcError', code });
}

/** A promise with its resolve function. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A fake clock that only the injected sleep moves. */
function fakeTime(start = 1_000) {
  const t = { now: start, sleeps: [] as number[] };
  return {
    t,
    now: () => t.now,
    sleep: async (ms: number) => {
      t.sleeps.push(ms);
      t.now += ms;
    },
  };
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
      closed: false,
      lineId: 3n,
      settledTotal: 0n,
    });
    expect(node.calls).toEqual(['getConsensusStatus', 'tab_bureau.tabOf|0700000000000000', 'tab_bureau.sellerOf|3700000000000000']);
  });

  it('says whether the tab is Closed (keyd may then drop its lane state); Defaulted is not', async () => {
    const node = new FakeNode();
    node.tab = tabView({ status: 'Closed' });
    expect((await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n))?.closed).toBe(true);
    node.tab = tabView({ status: 'Defaulted' });
    expect((await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n))?.closed).toBe(false);
  });

  it('reads the on-chain bound keyd clamps every voucher policy to: settled_total + limit', async () => {
    const node = new FakeNode();
    node.tab = tabView({ settledTotal: 4_000_000n, limit: 10_000_000n });
    const terms = await new BureauTabDirectory(node, { bureau: BUREAU }).tabTerms(7n);
    expect(terms?.onChainLimit).toBe(14_000_000n);
    // Spend alerts measure what is not settled yet, and link the line.
    expect(terms?.settledTotal).toBe(4_000_000n);
    expect(terms?.lineId).toBe(3n);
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

describe('ReadRetry', () => {
  it('classifies transient node errors: UNAVAILABLE, DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED and HTTP 429 only', () => {
    expect(isTransientNodeError(rpcError('UNAVAILABLE', 'No connection established'))).toBe(true);
    expect(isTransientNodeError(rpcError('UNAVAILABLE', 'Received HTTP status code 429'))).toBe(true);
    expect(isTransientNodeError(rpcError('DEADLINE_EXCEEDED'))).toBe(true);
    expect(isTransientNodeError(rpcError('RESOURCE_EXHAUSTED'))).toBe(true);
    expect(isTransientNodeError(Object.assign(new Error('x'), { code: 14 }))).toBe(true);
    expect(isTransientNodeError(new Error('Received HTTP status code 429'))).toBe(true);
    expect(isTransientNodeError(rpcError('NOT_FOUND'))).toBe(false);
    expect(isTransientNodeError(rpcError('INVALID_ARGUMENT'))).toBe(false);
    expect(isTransientNodeError(new KeydError('unavailable', 'tab_bureau.tabOf failed (RejectedReceive)'))).toBe(false);
    expect(isTransientNodeError(new Error('Unexpected end of input'))).toBe(false);
  });

  it('backs off exponentially with jitter between half and all of each step, up to the ceiling', async () => {
    for (const [random, expected] of [
      [1, [100, 200, 400, 400]],
      [0, [50, 100, 200, 200]],
    ] as const) {
      const time = fakeTime();
      const retry = new ReadRetry({ attempts: 5, baseDelayMs: 100, maxDelayMs: 400, budgetMs: 60_000, now: time.now, sleep: time.sleep, random: () => random });
      let n = 0;
      expect(await retry.run(async () => (n++ < 4 ? Promise.reject(rpcError('UNAVAILABLE')) : 'ok'))).toBe('ok');
      expect(time.t.sleeps).toEqual(expected);
    }
  });

  it('gives up after the attempt bound, or when the next wait would pass the deadline, with the last error', async () => {
    const time = fakeTime();
    const retry = new ReadRetry({ attempts: 3, baseDelayMs: 100, maxDelayMs: 1_000, budgetMs: 60_000, now: time.now, sleep: time.sleep, random: () => 1 });
    let n = 0;
    await expect(retry.run(() => Promise.reject(rpcError('UNAVAILABLE', `down ${++n}`)))).rejects.toThrow('down 3');
    const tight = fakeTime();
    const budgeted = new ReadRetry({ attempts: 10, baseDelayMs: 100, maxDelayMs: 1_000, budgetMs: 250, now: tight.now, sleep: tight.sleep, random: () => 1 });
    let m = 0;
    await expect(budgeted.run(() => Promise.reject(rpcError('DEADLINE_EXCEEDED', `slow ${++m}`)))).rejects.toThrow('slow 2');
    expect(tight.t.sleeps).toEqual([100]);
  });

  it('never retries an answer', async () => {
    const time = fakeTime();
    const retry = new ReadRetry({ now: time.now, sleep: time.sleep });
    let n = 0;
    await expect(retry.run(() => (n++, Promise.reject(rpcError('NOT_FOUND'))))).rejects.toThrow('NOT_FOUND');
    expect(n).toBe(1);
    expect(time.t.sleeps).toEqual([]);
  });

  it('holds every read back while the node rate-limits (HTTP 429)', async () => {
    let now = 1_000;
    const sleeping: { ms: number; wake: () => void }[] = [];
    const retry = new ReadRetry({
      baseDelayMs: 100,
      random: () => 1,
      now: () => now,
      sleep: (ms) =>
        new Promise<void>((resolve) =>
          sleeping.push({
            ms,
            wake: () => {
              now += ms;
              resolve();
            },
          }),
        ),
    });
    let first = 0;
    const p1 = retry.run(async () => (first++ === 0 ? Promise.reject(rpcError('UNAVAILABLE', 'Received HTTP status code 429')) : 'one'));
    await new Promise((r) => setImmediate(r));
    expect(sleeping.map((s) => s.ms)).toEqual([100]);
    let second = 0;
    const p2 = retry.run(async () => (second++, 'two'));
    await new Promise((r) => setImmediate(r));
    // The second read waits out the pause before its first attempt.
    expect(second).toBe(0);
    expect(sleeping.map((s) => s.ms)).toEqual([100, 100]);
    sleeping[0]!.wake();
    expect(await p1).toBe('one');
    sleeping[1]!.wake();
    expect(await p2).toBe('two');
    expect(second).toBe(1);
  });
});

describe('BureauTabDirectory on a slow or flaky node', () => {
  it('retries transient failures of each call and returns the terms', async () => {
    const node = new FakeNode();
    const failures = [rpcError('UNAVAILABLE'), rpcError('DEADLINE_EXCEEDED'), rpcError('UNAVAILABLE', 'Received HTTP status code 429')];
    let sellerFailed = false;
    node.hook = (method) => {
      if (method === 'getConsensusStatus' && failures.length === 3) throw rpcError('UNAVAILABLE');
      if (method === 'tab_bureau.tabOf' && failures.length > 0) throw failures.shift();
      if (method === 'tab_bureau.sellerOf' && !sellerFailed) {
        sellerFailed = true;
        throw rpcError('RESOURCE_EXHAUSTED');
      }
    };
    const time = fakeTime();
    const dir = new BureauTabDirectory(node, { bureau: BUREAU, expectGenesis: GENESIS, now: time.now, retry: { now: time.now, sleep: time.sleep } });
    expect(await dir.tabTerms(7n)).toMatchObject({ tabId: 7n, maxLanes: 8, onChainLimit: 10_000_000n });
    expect(node.count('getConsensusStatus')).toBe(2);
    expect(node.count('tab_bureau.tabOf')).toBe(4);
    expect(node.count('tab_bureau.sellerOf')).toBe(2);
    expect(time.t.sleeps.length).toBeGreaterThanOrEqual(5);
  });

  it('fails closed after its retries and caches nothing, so the next lookup reads again', async () => {
    const node = new FakeNode();
    let down = true;
    node.hook = (method) => {
      if (down && method === 'tab_bureau.tabOf') throw rpcError('UNAVAILABLE');
    };
    const time = fakeTime();
    const dir = new BureauTabDirectory(node, { bureau: BUREAU, now: time.now, retry: { attempts: 3, now: time.now, sleep: time.sleep } });
    await expect(dir.tabTerms(7n)).rejects.toThrow('UNAVAILABLE');
    expect(node.count('tab_bureau.tabOf')).toBe(3);
    down = false;
    expect((await dir.tabTerms(7n))?.tabId).toBe(7n);
    expect(node.count('tab_bureau.tabOf')).toBe(4);
  });

  it('does not retry a rejected view or a wrong network', async () => {
    const node = new FakeNode();
    node.fail = 'tab_bureau.tabOf';
    const time = fakeTime();
    await expect(new BureauTabDirectory(node, { bureau: BUREAU, retry: { now: time.now, sleep: time.sleep } }).tabTerms(7n)).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'unavailable',
    );
    expect(node.count('tab_bureau.tabOf')).toBe(1);
    const wrong = new FakeNode();
    wrong.genesis = 'ab'.repeat(32);
    await expect(
      new BureauTabDirectory(wrong, { bureau: BUREAU, expectGenesis: GENESIS, retry: { now: time.now, sleep: time.sleep } }).tabTerms(7n),
    ).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'wrong_network');
    expect(wrong.count('getConsensusStatus')).toBe(1);
    expect(time.t.sleeps).toEqual([]);
  });

  it('makes concurrent lookups of one tab share a single read, the genesis check included', async () => {
    const node = new FakeNode();
    const slow = gate();
    node.hook = (method) => (method === 'tab_bureau.tabOf' ? slow.promise : undefined);
    const dir = new BureauTabDirectory(node, { bureau: BUREAU, expectGenesis: GENESIS });
    const lookups = Array.from({ length: 16 }, () => dir.tabTerms(7n));
    const other = dir.tabTerms(8n);
    await new Promise((r) => setImmediate(r));
    slow.open();
    const terms = await Promise.all(lookups);
    await other;
    expect(new Set(terms).size).toBe(1);
    expect(node.count('getConsensusStatus')).toBe(1);
    expect(node.count('tab_bureau.tabOf|07')).toBe(1);
    expect(node.count('tab_bureau.tabOf|08')).toBe(1);
    expect(node.count('tab_bureau.sellerOf')).toBe(2);
  });

  it('fails every waiter of a failed shared read, then reads again', async () => {
    const node = new FakeNode();
    const slow = gate();
    let fail = true;
    node.hook = async (method) => {
      if (method !== 'tab_bureau.tabOf') return;
      await slow.promise;
      if (fail) throw rpcError('INVALID_ARGUMENT');
    };
    const dir = new BureauTabDirectory(node, { bureau: BUREAU });
    const lookups = Array.from({ length: 16 }, () => dir.tabTerms(7n).then(() => 'ok', () => 'failed'));
    slow.open();
    expect(new Set(await Promise.all(lookups))).toEqual(new Set(['failed']));
    expect(node.count('tab_bureau.tabOf')).toBe(1);
    fail = false;
    expect((await dir.tabTerms(7n))?.tabId).toBe(7n);
    expect(node.count('tab_bureau.tabOf')).toBe(2);
  });

  it('answers a fresh lookup with a read started after it, and never lets an older read overwrite newer terms', async () => {
    const node = new FakeNode();
    const slow = gate();
    let first = true;
    node.hook = (method) => {
      if (method !== 'tab_bureau.tabOf' || !first) return undefined;
      first = false;
      return slow.promise;
    };
    const dir = new BureauTabDirectory(node, { bureau: BUREAU });
    const before = dir.tabTerms(7n); // reads settled_total 0, answers late
    await new Promise((r) => setImmediate(r));
    node.tab = tabView({ settledTotal: 4_000_000n }); // a settlement finalizes
    const fresh = await dir.tabTerms(7n, { fresh: true });
    expect(fresh?.onChainLimit).toBe(14_000_000n);
    expect(node.count('tab_bureau.tabOf')).toBe(2);
    slow.open();
    expect((await before)?.onChainLimit).toBe(10_000_000n);
    // The cache keeps the newer read.
    expect((await dir.tabTerms(7n))?.onChainLimit).toBe(14_000_000n);
    expect(node.count('tab_bureau.tabOf')).toBe(2);
  });

  it('keeps a later read in flight when an earlier one ends, so a fresh lookup still joins it', async () => {
    const node = new FakeNode();
    const first = gate();
    const second = gate();
    let n = 0;
    node.hook = (method) => {
      if (method !== 'tab_bureau.tabOf') return undefined;
      n++;
      return n === 1 ? first.promise : n === 2 ? second.promise : undefined;
    };
    const dir = new BureauTabDirectory(node, { bureau: BUREAU });
    const plain = dir.tabTerms(7n);
    const fresh = dir.tabTerms(7n, { fresh: true });
    first.open();
    await plain;
    // The fresh read is still in flight: a second fresh lookup shares it instead of starting a third.
    const fresh2 = dir.tabTerms(7n, { fresh: true });
    second.open();
    const [a, b] = await Promise.all([fresh, fresh2]);
    expect(b).toBe(a);
    expect(node.count('tab_bureau.tabOf')).toBe(2);
  });

  it('keeps one time budget per lookup across its calls: a late sellerOf failure is not retried past it', async () => {
    const node = new FakeNode();
    const time = fakeTime();
    let sellerCalls = 0;
    node.hook = (method) => {
      if (method === 'tab_bureau.tabOf') time.t.now += 900; // a slow answer uses most of the 1 s budget
      if (method === 'tab_bureau.sellerOf' && sellerCalls++ === 0) throw rpcError('UNAVAILABLE');
    };
    const dir = new BureauTabDirectory(node, {
      bureau: BUREAU,
      now: time.now,
      retry: { budgetMs: 1_000, random: () => 1, now: time.now, sleep: time.sleep },
    });
    // The next wait (250 ms) would end 1 150 ms after the lookup began.
    await expect(dir.tabTerms(7n)).rejects.toThrow('UNAVAILABLE');
    expect(node.count('tab_bureau.sellerOf')).toBe(1);
    expect(time.t.sleeps).toEqual([]);
  });

  it('lets a plain lookup join a fresh read in flight', async () => {
    const node = new FakeNode();
    const slow = gate();
    node.hook = (method) => (method === 'tab_bureau.tabOf' ? slow.promise : undefined);
    const dir = new BureauTabDirectory(node, { bureau: BUREAU });
    const fresh = dir.tabTerms(7n, { fresh: true });
    const plain = dir.tabTerms(7n);
    const fresh2 = dir.tabTerms(7n, { fresh: true });
    slow.open();
    const [a, b, c] = await Promise.all([fresh, plain, fresh2]);
    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(node.count('tab_bureau.tabOf')).toBe(1);
  });
});

describe('16 lanes opening a new tab at once (daemon directory, on-chain bound required)', () => {
  const POLICY = { tabLimit: 1_000_000n };

  async function keyring(node: FakeNode): Promise<LocalKeyring> {
    const time = fakeTime();
    return LocalKeyring.open({
      keys: [{ name: 'buyer', role: 'buyer', seed: BUYER_SEED }],
      bureau: BUREAU,
      tabs: new BureauTabDirectory(node, { bureau: BUREAU, expectGenesis: GENESIS, retry: { now: time.now, sleep: time.sleep } }),
      now: () => T0,
      requireOnChainLimit: true,
    });
  }

  function newTab(): FakeNode {
    const node = new FakeNode();
    node.tab = tabView({ maxLanes: 16, lanes: Array.from({ length: 16 }, () => ({ seq: 0n, chargedCumulative: 0n })) });
    return node;
  }

  it('reads the terms once through a transient failure and signs every lane', async () => {
    const node = newTab();
    const slow = gate();
    let failed = false;
    node.hook = async (method) => {
      if (method !== 'tab_bureau.tabOf') return;
      await slow.promise;
      if (!failed) {
        failed = true;
        throw rpcError('UNAVAILABLE', 'Received HTTP status code 429');
      }
    };
    const k = await keyring(node);
    try {
      const vouchers = Array.from({ length: 16 }, (_, lane) => voucher({ lane }));
      const signing = vouchers.map((v) => k.buyer('buyer').signVoucher(v, POLICY));
      await new Promise((r) => setImmediate(r));
      slow.open();
      const sigs = await Promise.all(signing);
      sigs.forEach((sig, i) => expect(VoucherV1Codec.verify(vouchers[i]!, sig, BUYER_PUB)).toBe(true));
      expect(node.count('getConsensusStatus')).toBe(1);
      expect(node.count('tab_bureau.tabOf')).toBe(2);
      expect(node.count('tab_bureau.sellerOf')).toBe(1);
    } finally {
      await k.close();
    }
  });

  it('refuses every lane (unavailable, nothing signed) while the node stays down, and an unknown tab as tab_unknown', async () => {
    const node = newTab();
    node.hook = (method) => {
      if (method === 'tab_bureau.tabOf') throw rpcError('UNAVAILABLE');
    };
    const k = await keyring(node);
    try {
      const codes = await Promise.all(
        Array.from({ length: 16 }, (_, lane) => k.buyer('buyer').signVoucher(voucher({ lane }), POLICY).then(() => 'signed', (e: KeydError) => e.code)),
      );
      expect(new Set(codes)).toEqual(new Set(['unavailable']));
      node.hook = null;
      node.tab = null;
      const unknown = await Promise.all(
        Array.from({ length: 16 }, (_, lane) => k.buyer('buyer').signVoucher(voucher({ lane }), POLICY).then(() => 'signed', (e: KeydError) => e.code)),
      );
      expect(new Set(unknown)).toEqual(new Set(['tab_unknown']));
      expect(k.audit.head().seq).toBeGreaterThan(32);
    } finally {
      await k.close();
    }
  });
});
