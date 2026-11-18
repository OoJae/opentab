import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assertRegistryModules,
  checkRegistryModules,
  CIS8,
  CIS8004,
  parseRegistryManifest,
  PINNED_REGISTRIES,
  readRegistryManifest,
  RegistryChangedError,
  TESTNET_GENESIS,
  watchRegistryModules,
  type ModuleRefReport,
} from '../src/index.js';
import { chainFixture, FixtureGrpcClient } from './helpers.js';

const MANIFEST = join(import.meta.dirname, '..', '..', '..', 'contracts', 'tab_bureau', 'tests', 'fixtures', 'registry-modules.json');

describe('pinned module refs', () => {
  it('equal contracts/tab_bureau/tests/fixtures/registry-modules.json (and spec §1.1)', () => {
    const manifest = parseRegistryManifest(JSON.parse(readFileSync(MANIFEST, 'utf8')));
    expect(readRegistryManifest()).toEqual(manifest);
    expect(manifest.genesis).toBe(TESTNET_GENESIS);
    expect(manifest.cis8004).toEqual(CIS8004);
    expect(manifest.cis8).toEqual(CIS8);
    expect(CIS8004.moduleRef).toBe('0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb');
    expect(CIS8.moduleRef).toBe('3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd');
  });

  it('equal the refs recorded from the live instances', () => {
    expect(chainFixture.genesis).toBe(TESTNET_GENESIS);
    const byAddress = Object.fromEntries(chainFixture.instances.map((i) => [i.address, i]));
    expect(byAddress['<12802,0>']?.sourceModule).toBe(CIS8004.moduleRef);
    expect(byAddress['<12801,0>']?.sourceModule).toBe(CIS8.moduleRef);
    expect(byAddress['<12802,0>']?.name).toBe('init_CIS-8004');
  });

  it('rejects malformed manifests', () => {
    const good = JSON.parse(readFileSync(MANIFEST, 'utf8'));
    expect(() => parseRegistryManifest({ ...good, network: 'mainnet' })).toThrow(/testnet/);
    expect(() => parseRegistryManifest({ ...good, contracts: { ...good.contracts, cis8: { ...good.contracts.cis8, moduleRef: 'xyz' } } })).toThrow(
      /moduleRef/,
    );
    expect(() => parseRegistryManifest(null)).toThrow();
  });
});

describe('checkRegistryModules', () => {
  it('passes on the live refs', async () => {
    const report = await checkRegistryModules(new FixtureGrpcClient());
    expect(report.ok).toBe(true);
    expect(report.contracts.map((c) => [c.label, c.address, c.ok])).toEqual([
      ['cis8004', '<12802,0>', true],
      ['cis8', '<12801,0>', true],
    ]);
  });

  it('reports and throws on a changed module or name', async () => {
    const client = new FixtureGrpcClient();
    client.moduleOverride.set('<12802,0>', 'ab'.repeat(32));
    const report = await checkRegistryModules(client);
    expect(report.ok).toBe(false);
    expect(report.contracts[0]).toMatchObject({ ok: false, actualModule: 'ab'.repeat(32), expectedModule: CIS8004.moduleRef });
    expect(report.contracts[1]?.ok).toBe(true);
    const err = await assertRegistryModules(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistryChangedError);
    expect((err as RegistryChangedError).mismatches).toHaveLength(1);
    const renamed = await checkRegistryModules(new FixtureGrpcClient(), {
      ...PINNED_REGISTRIES,
      cis8: { ...CIS8, contractName: 'CIS-9' },
    });
    expect(renamed.contracts[1]).toMatchObject({ ok: false, expectedName: 'init_CIS-9', actualName: 'init_CIS-8' });
  });

  it('monitors and fires onChange when the status flips', async () => {
    vi.useFakeTimers();
    try {
      const client = new FixtureGrpcClient();
      const changes: ModuleRefReport[] = [];
      const reports: ModuleRefReport[] = [];
      const m = watchRegistryModules(client, { intervalMs: 1000, onChange: (r) => changes.push(r), onReport: (r) => reports.push(r) });
      await vi.advanceTimersByTimeAsync(0);
      expect(reports).toHaveLength(1);
      expect(changes).toHaveLength(0); // healthy at start: nothing to alert
      client.moduleOverride.set('<12801,0>', 'cd'.repeat(32));
      await vi.advanceTimersByTimeAsync(1000);
      expect(changes).toHaveLength(1);
      expect(changes[0]?.ok).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(changes).toHaveLength(1); // still broken: no repeat alert
      client.moduleOverride.clear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(changes.map((c) => c.ok)).toEqual([false, true]);
      m.stop();
      const before = reports.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(reports.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
