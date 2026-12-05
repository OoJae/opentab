import { ed25519KeyId, ed25519PublicKey } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { type ChainEvent, type ChainEventHandler, SpendGate } from '../src/index.js';
import { BUYER_KEY, BUYER_OWNER, BUYER_TOKEN, CCD, FakeBureau, makeLine, makeTab, SELLER_TOKEN, testSeed } from './helpers.js';

/** Tabs 1 and 2 on line 1 (buyer token 101, buyer key), tab 3 on line 2 (token 202, another key). */
function fixture() {
  const bureau = new FakeBureau();
  bureau.tabs.set(1n, makeTab({ lineId: 1n }));
  bureau.tabs.set(2n, makeTab({ lineId: 1n }));
  bureau.tabs.set(3n, makeTab({ lineId: 2n }));
  bureau.lines.set(1n, makeLine());
  bureau.lines.set(2n, makeLine({ buyerToken: 202n, sessionKey: OTHER_KEY }));
  let now = 1_000_000;
  const gate = new SpendGate(bureau, { now: () => now });
  return {
    bureau,
    gate,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const OTHER_KEY = ed25519KeyId(ed25519PublicKey(testSeed('line 2 key')));

async function warm(gate: SpendGate, ...tabs: bigint[]) {
  for (const t of tabs) expect((await gate.decision(t, 0n)).go).toBe(true);
}

/** check_spend reads for each tab when every tab is asked again. */
async function reads(f: ReturnType<typeof fixture>, ...tabs: bigint[]): Promise<number> {
  const before = f.bureau.calls.checkSpend;
  for (const t of tabs) await f.gate.decision(t, 0n);
  return f.bureau.calls.checkSpend - before;
}

describe('SpendGate: the check_spend cache', () => {
  it('reuses an answer for 30 s and asks the chain again after that', async () => {
    const f = fixture();
    await warm(f.gate, 1n);
    expect(await reads(f, 1n)).toBe(0);
    f.advance(29_999);
    expect(await reads(f, 1n)).toBe(0);
    f.advance(1);
    expect(await reads(f, 1n)).toBe(1);
  });

  it('decides OverLimit locally from the cached tab (amount_after - settled_total > limit)', async () => {
    const f = fixture();
    f.bureau.update(1n, { settledTotal: 10n * CCD, limit: 5n * CCD });
    await warm(f.gate, 1n);
    expect((await f.gate.decision(1n, 15n * CCD)).go).toBe(true);
    expect(await f.gate.decision(1n, 15n * CCD + 1n)).toMatchObject({ go: false, reason: 'OverLimit', code: 9 });
    expect(f.bureau.calls.checkSpend).toBe(1);
  });

  it('caches the amount-independent answer even when the first read was OverLimit', async () => {
    const f = fixture();
    f.bureau.update(1n, { limit: CCD });
    expect(await f.gate.decision(1n, 2n * CCD)).toMatchObject({ go: false, reason: 'OverLimit' });
    expect((await f.gate.decision(1n, CCD)).go).toBe(true);
    expect(f.bureau.calls.checkSpend).toBe(1);
  });

  it('caches NoGo answers with their reason', async () => {
    const f = fixture();
    f.bureau.noGo.set(1n, 'OwnerDefaulted');
    expect(await f.gate.decision(1n, 0n)).toMatchObject({ go: false, reason: 'OwnerDefaulted', code: 4 });
    expect(await f.gate.decision(1n, 0n)).toMatchObject({ go: false, reason: 'OwnerDefaulted' });
    expect(f.bureau.calls.checkSpend).toBe(1);
  });

  it('shares one chain read between concurrent requests', async () => {
    const f = fixture();
    await Promise.all(Array.from({ length: 10 }, () => f.gate.decision(1n, 0n)));
    expect(f.bureau.calls.checkSpend).toBe(1);
    expect(f.bureau.calls.tabOf).toBe(1);
  });

  it('does not cache an answer whose read started before an invalidation', async () => {
    const f = fixture();
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => {
      release = r;
    });
    const original = f.bureau.checkSpend.bind(f.bureau);
    f.bureau.checkSpend = async (t, a) => {
      await gateOpen;
      return original(t, a);
    };
    const pending = f.gate.decision(1n, 0n);
    f.gate.apply({ source: 'bureau', event: { type: 'DefaultReported', tabId: 2n, evidenceHash: new Uint8Array(32) } });
    release();
    expect((await pending).go).toBe(true);
    f.bureau.checkSpend = original;
    expect(await reads(f, 1n)).toBe(1);
  });

  it('never hands a request made after an invalidation the answer of a read started before it', async () => {
    const f = fixture();
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => {
      release = r;
    });
    const original = f.bureau.checkSpend.bind(f.bureau);
    f.bureau.checkSpend = async (t, a) => {
      const answer = original(t, a); // the chain state at the moment the read was made
      await gateOpen;
      return answer;
    };
    const before = f.gate.decision(1n, 0n);
    // The owner defaults on another tab: the chain answers NoGo from now on and the event arrives.
    f.bureau.noGo.set(1n, 'OwnerDefaulted');
    f.gate.apply({ source: 'bureau', event: { type: 'DefaultReported', tabId: 2n, evidenceHash: new Uint8Array(32) } });
    const after = f.gate.decision(1n, 0n);
    release();
    expect((await before).go).toBe(true);
    expect(await after).toMatchObject({ go: false, reason: 'OwnerDefaulted' });
  });

  it('never hands a tab read started before an invalidation to a request made after it', async () => {
    const f = fixture();
    await warm(f.gate, 1n);
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => {
      release = r;
    });
    const original = f.bureau.tabOf.bind(f.bureau);
    f.bureau.tabOf = async (t) => {
      const answer = original(t);
      await gateOpen;
      return answer;
    };
    f.gate.invalidateTab(1n);
    const before = f.gate.tab(1n);
    f.bureau.update(1n, { status: 'Defaulted' });
    f.gate.apply({ source: 'bureau', event: { type: 'DefaultReported', tabId: 1n, evidenceHash: new Uint8Array(32) } });
    const after = f.gate.tab(1n);
    release();
    expect((await before)?.status).toBe('Active');
    expect((await after)?.status).toBe('Defaulted');
  });
});

describe('SpendGate: invalidation by finalized-block events', () => {
  const cases: [string, ChainEvent, bigint[], bigint[]][] = [
    ['TabSettled drops that tab', { source: 'bureau', event: { type: 'TabSettled', tabId: 1n, cycle: 0, onTime: true, acked: true } }, [1n], [2n, 3n]],
    ['TabClosed drops that tab', { source: 'bureau', event: { type: 'TabClosed', tabId: 2n } }, [2n], [1n, 3n]],
    ['LineClosed drops the tabs of that line', { source: 'bureau', event: { type: 'LineClosed', lineId: 1n } }, [1n, 2n], [3n]],
    ['DefaultReported drops everything', { source: 'bureau', event: { type: 'DefaultReported', tabId: 3n, evidenceHash: new Uint8Array(32) } }, [1n, 2n, 3n], []],
    ['DefaultCured drops everything', { source: 'bureau', event: { type: 'DefaultCured', tabId: 3n } }, [1n, 2n, 3n], []],
    ['FlagCleared drops everything', { source: 'bureau', event: { type: 'FlagCleared', evidenceHash: new Uint8Array(32) } }, [1n, 2n, 3n], []],
    ['ParamsChanged drops everything', { source: 'bureau', event: { type: 'ParamsChanged', what: 3 } }, [1n, 2n, 3n], []],
    ['SellerRegistered drops everything', { source: 'bureau', event: { type: 'SellerRegistered', tokenId: SELLER_TOKEN, policyHash: new Uint8Array(32) } }, [1n, 2n, 3n], []],
    ['TabOpened changes nothing', { source: 'bureau', event: { type: 'TabOpened', tabId: 9n, lineId: 1n, sellerToken: SELLER_TOKEN } }, [], [1n, 2n, 3n]],
    ['CapStepped changes nothing', { source: 'bureau', event: { type: 'CapStepped', lineId: 1n, k: 1 } }, [], [1n, 2n, 3n]],
    [
      'CIS-8 ExternalKeyRevoked (232) drops the tabs whose line pins that key',
      { source: 'cis8', event: { type: 'ExternalKeyRevoked', owner: BUYER_OWNER, externalKey: BUYER_KEY } },
      [1n, 2n],
      [3n],
    ],
    [
      'CIS-8 ExternalKeyRegistered (231) of a pinned key drops its tabs (displacement)',
      { source: 'cis8', event: { type: 'ExternalKeyRegistered', owner: new Uint8Array(32), externalKey: OTHER_KEY, proofScheme: 'solana-ed25519', metadata: [] } },
      [3n],
      [1n, 2n],
    ],
    [
      'CIS-8 ExternalKeyRevoked of an unrelated key changes nothing',
      { source: 'cis8', event: { type: 'ExternalKeyRevoked', owner: BUYER_OWNER, externalKey: ed25519KeyId(ed25519PublicKey(testSeed('unrelated'))) } },
      [],
      [1n, 2n, 3n],
    ],
    [
      'CIS-8004 Revoked (244) of the buyer agent drops its tabs',
      { source: 'cis8004', event: { type: 'Revoked', tokenId: BUYER_TOKEN, ownerAccount: BUYER_OWNER, reason: null, revokedAt: 0n } },
      [1n, 2n],
      [3n],
    ],
    [
      'CIS-8004 Revoked (244) of the seller agent drops every tab of the seller',
      { source: 'cis8004', event: { type: 'Revoked', tokenId: SELLER_TOKEN, ownerAccount: BUYER_OWNER, reason: 'gone', revokedAt: 0n } },
      [1n, 2n, 3n],
      [],
    ],
    [
      'CIS-2 Transfer (255) of a buyer agent drops its tabs (owner changed)',
      {
        source: 'cis8004',
        event: { type: 'Transfer', tokenId: 202n, amount: 1n, from: { kind: 'account', address: BUYER_OWNER }, to: { kind: 'account', address: new Uint8Array(32) } },
      },
      [3n],
      [1n, 2n],
    ],
    [
      'CIS-2 Burn (253) of a buyer agent drops its tabs',
      { source: 'cis8004', event: { type: 'Burn', tokenId: BUYER_TOKEN, amount: 1n, owner: { kind: 'account', address: BUYER_OWNER } } },
      [1n, 2n],
      [3n],
    ],
    [
      'CIS-8004 AgentWalletSet changes nothing',
      { source: 'cis8004', event: { type: 'AgentWalletSet', tokenId: BUYER_TOKEN, newWallet: null, updatedAt: 0n } },
      [],
      [1n, 2n, 3n],
    ],
    [
      'CIS-8004 ExternalRegistriesUpdated drops everything',
      { source: 'cis8004', event: { type: 'ExternalRegistriesUpdated', previousCis8Contract: { index: 1n, subindex: 0n }, newCis8Contract: { index: 2n, subindex: 0n } } },
      [1n, 2n, 3n],
      [],
    ],
    ['a resync drops everything', { source: 'resync', reason: 'stream restarted' }, [1n, 2n, 3n], []],
  ];

  it.each(cases)('%s', async (_name, event, dropped, kept) => {
    const f = fixture();
    await warm(f.gate, 1n, 2n, 3n);
    f.gate.apply(event);
    expect(await reads(f, ...dropped)).toBe(dropped.length);
    expect(await reads(f, ...kept)).toBe(0);
  });

  it('turns a cached Go into the new NoGo right after the event', async () => {
    const f = fixture();
    await warm(f.gate, 1n);
    f.bureau.noGo.set(1n, 'KeyRevokedOrDisplaced');
    expect((await f.gate.decision(1n, 0n)).go).toBe(true); // still cached
    f.gate.apply({ source: 'cis8', event: { type: 'ExternalKeyRevoked', owner: BUYER_OWNER, externalKey: BUYER_KEY } });
    expect(await f.gate.decision(1n, 0n)).toMatchObject({ go: false, reason: 'KeyRevokedOrDisplaced' });
  });

  it('forgets that a tab id was missing once TabOpened names it, and raises the highest tab id', async () => {
    const f = fixture();
    // A probe of the next tab id, before the tab exists: cached as missing and TabNotActive.
    expect(await f.gate.tab(9n)).toBeNull();
    expect(await f.gate.decision(9n, 0n)).toMatchObject({ go: false, reason: 'TabNotActive' });
    f.bureau.tabs.set(9n, makeTab({ lineId: 1n }));
    expect(await f.gate.tab(9n)).toBeNull();
    f.gate.apply({ source: 'bureau', event: { type: 'TabOpened', tabId: 9n, lineId: 1n, sellerToken: SELLER_TOKEN } });
    expect(f.gate.highestTabId).toBe(9n);
    expect((await f.gate.tab(9n))?.lineId).toBe(1n);
    expect((await f.gate.decision(9n, 0n)).go).toBe(true);
  });

  it('refreshes settled_total after TabSettled so OverLimit clears', async () => {
    const f = fixture();
    f.bureau.update(1n, { limit: CCD });
    await warm(f.gate, 1n);
    expect((await f.gate.decision(1n, 2n * CCD)).go).toBe(false);
    f.bureau.update(1n, { settledTotal: CCD });
    f.gate.apply({ source: 'bureau', event: { type: 'TabSettled', tabId: 1n, cycle: 0, onTime: true, acked: false } });
    expect((await f.gate.decision(1n, 2n * CCD)).go).toBe(true);
  });

  it('follows an event source through attach and stops after detaching', async () => {
    const f = fixture();
    let handler: ChainEventHandler | undefined;
    const detach = f.gate.attach({
      subscribe(h) {
        handler = h;
        return () => {
          handler = undefined;
        };
      },
    });
    await warm(f.gate, 1n);
    handler?.({ source: 'resync', reason: 'test' });
    expect(await reads(f, 1n)).toBe(1);
    detach();
    expect(handler).toBeUndefined();
  });

  it('caches tabOf and lineOf, and a missing tab answers TabNotActive', async () => {
    const f = fixture();
    expect(await f.gate.tab(1n)).not.toBeNull();
    expect(await f.gate.tab(1n)).not.toBeNull();
    expect(await f.gate.line(1n)).not.toBeNull();
    expect(await f.gate.line(1n)).not.toBeNull();
    expect(f.bureau.calls).toMatchObject({ tabOf: 1, lineOf: 1 });
    expect(await f.gate.decision(42n, 0n)).toMatchObject({ go: false, reason: 'TabNotActive' });
  });
});
