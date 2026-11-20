/**
 * The process entry's chain reads before it serves (`src/main.ts`): the testnet genesis check and
 * the seller's registration wait out the public node's HTTP 429 and slow spells (startupRead from
 * @opentab/registry), and fail at once on another network or an unregistered seller. Importing the
 * module does not start the gate; started as the entry (`tsx src/main.ts`), it runs.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SellerView } from '@opentab/codec';
import { ReadRetryExhaustedError, retryLogFields, TESTNET_GENESIS, WrongNetworkError } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { startupChecks } from '../src/main.js';

type Grpc = Parameters<typeof startupChecks>[0];
type Status = Awaited<ReturnType<Grpc['getConsensusStatus']>>;

/** How the public node's HTTP 429 reaches a gRPC client. */
const rateLimited = (): Error => Object.assign(new Error('14 UNAVAILABLE: Received HTTP status code 429'), { code: 'UNAVAILABLE' });

/** A node whose first `failures` answers are 429s, then its genesis. */
function node(failures: number, genesis = TESTNET_GENESIS): { client: Grpc; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    client: {
      getConsensusStatus: async () => {
        calls++;
        if (calls <= failures) throw rateLimited();
        return { genesisBlock: { buffer: Uint8Array.from(Buffer.from(genesis, 'hex')) } } as unknown as Status;
      },
    },
  };
}

const SELLER = { wallet: new Uint8Array(32).fill(7) } as unknown as SellerView;

/** A bureau whose sellerOf fails `failures` times, then answers `seller`. */
function bureau(failures: number, seller: SellerView | null = SELLER) {
  let calls = 0;
  return {
    calls: () => calls,
    sellerOf: async (_token: bigint): Promise<SellerView | null> => {
      calls++;
      // GrpcBureauReader wraps a failed invocation in a BureauReadError carrying the node's message.
      if (calls <= failures) throw new Error('tab_bureau.sellerOf: invocation failed: 14 UNAVAILABLE: Received HTTP status code 429');
      return seller;
    },
  };
}

/** A fake clock for the retry waits. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

describe('tab-gate startup reads', () => {
  it('waits out 429s on the genesis check and the seller read, logging each retry', async () => {
    const c = clock();
    const n = node(2);
    const b = bureau(1);
    const logged: string[] = [];
    const seller = await startupChecks(n.client, b, 77n, (r) => logged.push(retryLogFields(r).read), { now: c.now, sleep: c.sleep, random: () => 0 });
    expect(seller).toBe(SELLER);
    expect([n.calls(), b.calls()]).toEqual([3, 2]);
    expect(logged).toEqual(['testnet genesis check', 'testnet genesis check', 'sellerOf 77']);
  });

  it('fails at once on another network, and gives up on a node that never answers', async () => {
    const c = clock();
    const wrong = node(0, '00'.repeat(32));
    await expect(startupChecks(wrong.client, bureau(0), 77n, undefined, { now: c.now, sleep: c.sleep })).rejects.toBeInstanceOf(WrongNetworkError);
    expect(wrong.calls()).toBe(1);
    const dead = node(1_000);
    const err = await startupChecks(dead.client, bureau(0), 77n, undefined, { now: c.now, sleep: c.sleep, random: () => 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    expect((err as Error).message).toMatch(/^testnet genesis check: /);
  });

  it('refuses to start for a seller token the bureau does not know, without retrying the answer', async () => {
    const c = clock();
    const b = bureau(0, null);
    await expect(startupChecks(node(0).client, b, 77n, undefined, { now: c.now, sleep: c.sleep })).rejects.toThrow(/seller token 77 is not registered/);
    expect(b.calls()).toBe(1);
  });
});

describe('tab-gate process entry', () => {
  it('runs when started as the container does (`tsx src/main.ts`): with no configuration it fails at once', () => {
    // Importing the module (above) starts nothing; started as the entry, it reads the environment.
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const run = spawnSync(path.join(dir, 'node_modules', '.bin', 'tsx'), ['src/main.ts'], {
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/^tab-gate failed to start: invalid configuration: /);
  }, 90_000);
});
