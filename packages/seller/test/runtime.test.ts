import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Energy, ReturnValue, type ContractContext, type InvokeContractResult } from '@concordium/web-sdk';
import { encodeTabOfResult } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { createSellerRuntime, type SellerRuntimeOptions } from '../src/index.js';
import { BUREAU, GENESIS, makeTab, SeedSellerSigner, SELLER_TOKEN } from './helpers.js';

describe('createSellerRuntime', () => {
  it('wires the gRPC bureau, the watcher and the store, and stops cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opentab-runtime-'));
    let streams = 0;
    const grpc = {
      async invokeContract(_ctx: ContractContext): Promise<InvokeContractResult> {
        return { tag: 'success', usedEnergy: Energy.create(1n), events: [], returnValue: ReturnValue.fromHexString(Buffer.from(encodeTabOfResult(makeTab())).toString('hex')) };
      },
      async *getFinalizedBlocks(signal?: AbortSignal) {
        streams++;
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      },
      async *getBlockTransactionEvents() {},
    } as unknown as SellerRuntimeOptions['grpc'];
    try {
      const rt = createSellerRuntime({
        config: { genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN },
        signer: new SeedSellerSigner(),
        grpc,
        storePath: join(dir, 'seller.db'),
        facilitatorUrl: 'https://facilitator.test',
        reportIntervalMs: 60_000,
      });
      expect((await rt.gate.tab(7n))?.sellerToken).toBe(SELLER_TOKEN);
      rt.start();
      rt.start();
      await new Promise((r) => setTimeout(r, 5));
      expect(streams).toBe(1);
      expect(await rt.reporter.tick()).toEqual([]);
      rt.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
