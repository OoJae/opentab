import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { silentLogger } from '@opentab/agent-kit';
import { describe, expect, it, vi } from 'vitest';

// The gRPC channel's close is observed; everything else in @opentab/registry is the real module.
const closed = vi.hoisted(() => ({ n: 0 }));
vi.mock('@opentab/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@opentab/registry')>()),
  closeGrpcClient: () => void (closed.n += 1),
}));

const { loadRunEnv } = await import('../src/config.js');
const { buildLiveScout } = await import('../src/wiring.js');

describe('buildLiveScout', () => {
  it('closes the gRPC channel it opened when a paid build fails, so retried builds leak nothing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scout-wiring-'));
    const env = loadRunEnv({
      INDEXER_URL: 'https://indexer.opentab.example/',
      OUTPUT_DIR: dir,
      SCOUT_TOKEN: '1',
      LINE_ID: '3',
      FACILITATOR_URL: 'https://facilitator.opentab.example',
      // No such file: the wallet signer cannot load, after the channel was created.
      WALLET_KEY_FILE: path.join(dir, 'no-such-wallet-key.json'),
      KEYD_SOCKET: path.join(dir, 'keyd.sock'),
    });
    for (let i = 1; i <= 3; i++) {
      await expect(buildLiveScout(env, { dryRun: false, log: silentLogger })).rejects.toThrow();
      expect(closed.n).toBe(i);
    }
  });

  it('closes the gRPC channel with the rest when a dry run is closed', async () => {
    const before = closed.n;
    const live = await buildLiveScout(loadRunEnv({ INDEXER_URL: 'https://indexer.opentab.example/', OUTPUT_DIR: await mkdtemp(path.join(tmpdir(), 'scout-wiring-')) }), { dryRun: true, log: silentLogger });
    expect(live.tabs ?? null).toBeNull();
    await live.close();
    expect(closed.n).toBe(before + 1);
  });
});
