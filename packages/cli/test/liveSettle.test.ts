/**
 * `tab settle` gives keyd at least 60 s per request. keyd's worst case is about 55 s (the first
 * voucher on a tab waits for its terms), and keyd goes on with a request its client gave up on, so a
 * shorter limit could leave the close signed after the CLI stopped waiting and its retry refused
 * (`seq_not_next`). The CLI 0.1.3 left it at the keyd client's 10 s default.
 */
import { describe, expect, it, vi } from 'vitest';

const keydClients = vi.hoisted(() => [] as unknown[]);
const tabs = vi.hoisted(() => ({ deps: [] as Record<string, unknown>[], outcome: null as object | null, sellerReads: [] as bigint[] }));

vi.mock('@opentab/keyd', () => ({
  KeydClient: class {
    constructor(opts: unknown) {
      keydClients.push(opts);
    }
    buyer(): object {
      return {};
    }
    close(): void {}
  },
  KeyFileAccountSigner: { fromFile: async () => ({ destroy: () => undefined }) },
}));

vi.mock('@opentab/client', () => ({
  GrpcClientChain: class {
    async tabOf(): Promise<object> {
      return {};
    }
    async sellerOf(token: bigint): Promise<null> {
      tabs.sellerReads.push(token);
      return null;
    }
  },
  HttpFacilitator: class {},
  SponsoredSender: class {},
  Tab: class {
    constructor(deps: Record<string, unknown>) {
      tabs.deps.push(deps);
    }
    async resync(): Promise<void> {}
    async settle(): Promise<object | null> {
      return tabs.outcome;
    }
  },
}));

const { cliConfig } = await import('../src/config.js');
const { KEYD_TIMEOUT_MS, settleLive } = await import('../src/liveSettle.js');

describe('tab settle: the keyd client', () => {
  it('waits at least 60 s for keyd, past its 55 s worst case', async () => {
    const config = cliConfig({ HOME: '/home/u', OPENTAB_FACILITATOR_URL: 'https://pay.opentab.example' });
    const io = { fetch: globalThis.fetch, now: () => 0 } as unknown as Parameters<typeof settleLive>[0]['io'];
    const grpc = {} as Parameters<typeof settleLive>[0]['grpc'];
    const settled = await settleLive({ config, io, grpc }, { tabId: 7n, origin: 'https://meter.opentab.example', walletKeyFile: '/k/W.export', keyName: 'scout', maxPricePerCall: 1_000_000n, through: 'previous' });
    expect(settled).toBeNull();
    expect(keydClients).toEqual([{ socketPath: '/home/u/.opentab/run/keyd.sock', timeoutMs: 60_000 }]);
    expect(KEYD_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });
});

describe('tab settle: the tab', () => {
  it("reads the seller's current key, logs recoveries, and reports a self-paid or unacked settlement", async () => {
    const config = cliConfig({ HOME: '/home/u', OPENTAB_FACILITATOR_URL: 'https://pay.opentab.example' });
    const errs: string[] = [];
    const io = { fetch: globalThis.fetch, now: () => 0, stderr: (t: string) => errs.push(t) } as unknown as Parameters<typeof settleLive>[0]['io'];
    const grpc = {} as Parameters<typeof settleLive>[0]['grpc'];
    tabs.outcome = { cycle: 3, total: 9n, amount: 4n, acked: false, noAck: 'ack_timeout', selfPaid: true, txHash: 'ab'.repeat(32), blockHash: 'cd'.repeat(32) };
    const settled = await settleLive({ config, io, grpc }, { tabId: 7n, origin: 'https://meter.opentab.example', walletKeyFile: '/k/W.export', keyName: 'scout', maxPricePerCall: 1_000_000n, through: 'previous' });
    expect(settled).toEqual({ cycle: 3, total: 9n, amount: 4n, acked: false, noAck: 'ack_timeout', selfPaid: true, txHash: 'ab'.repeat(32) });
    const deps = tabs.deps.at(-1)!;
    await (deps['sellerOf'] as (t: bigint) => Promise<unknown>)(1307n);
    expect(tabs.sellerReads).toEqual([1307n]);
    (deps['log'] as (l: string, m: string, f: object) => void)('warn', 'settled without an ack', { tabId: 7n });
    expect(errs).toEqual(['warn: settled without an ack {"tabId":"7"}\n']);
  });
});
