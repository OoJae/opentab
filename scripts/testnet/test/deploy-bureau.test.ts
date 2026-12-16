/**
 * The pure parts of scripts/testnet/deploy-bureau.ts: a dry run by default, no overwrite of a
 * record that names an instance, the testnet configuration and the record it writes. The last
 * test runs the script itself against the committed record: it must refuse before it reads a key
 * or opens a connection.
 *
 *   pnpm exec vitest run scripts/testnet/test
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { accountAddressFromBase58, encodeInitParams, fromHex, TESTNET_CIS8_MODULE_HEX, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RECORD, deploymentRecord, existingInstance, parseDeployCli, testnetBureauConfig, UsageError } from '../deploy-bureau.js';

const REPO = resolve(import.meta.dirname, '..', '..', '..');
const live = JSON.parse(readFileSync(join(REPO, 'docs', 'deployments', 'testnet.json'), 'utf8')) as {
  admin: string;
  config: { attestors: string[]; ciAttestors: string[]; initParameterHex: string };
};
const [ATTESTOR, CI_ATTESTOR] = [live.config.attestors[0] as string, live.config.ciAttestors[0] as string];

describe('parseDeployCli', () => {
  it('is a dry run unless --execute, and a dry run needs --admin (it reads no key)', () => {
    expect(() => parseDeployCli(['m.wasm.v1', ATTESTOR, CI_ATTESTOR])).toThrow(/--admin/);
    const dry = parseDeployCli(['m.wasm.v1', ATTESTOR, CI_ATTESTOR, '--admin', live.admin]);
    expect(dry).toMatchObject({ execute: false, admin: live.admin, out: DEFAULT_RECORD });
    const run = parseDeployCli(['m.wasm.v1', ATTESTOR, CI_ATTESTOR, '--execute', '--out', 'new.json']);
    expect(run).toMatchObject({ execute: true, admin: undefined, out: resolve('new.json') });
  });
  it('refuses missing arguments and keys that are not 32 bytes of hex', () => {
    expect(() => parseDeployCli(['m.wasm.v1', ATTESTOR])).toThrow(UsageError);
    expect(() => parseDeployCli(['m.wasm.v1', ATTESTOR, CI_ATTESTOR, 'extra', '--execute'])).toThrow(UsageError);
    expect(() => parseDeployCli(['m.wasm.v1', ATTESTOR.slice(2), CI_ATTESTOR, '--execute'])).toThrow(/attestorPubHex/);
    expect(() => parseDeployCli(['m.wasm.v1', ATTESTOR, CI_ATTESTOR.toUpperCase(), '--execute'])).toThrow(/ciAttestorPubHex/);
  });
});

describe('existingInstance', () => {
  it('names the instance of the committed record, so it is never overwritten', () => {
    expect(existingInstance(readFileSync(DEFAULT_RECORD, 'utf8'))).toBe('<13064,0>');
  });
  it('allows only a missing file or a record without an instance', () => {
    expect(existingInstance(null)).toBeNull();
    expect(existingInstance('{"network":"testnet"}')).toBeNull();
    expect(existingInstance('not json')).toBe('(unreadable record)');
  });
});

// The live instance was initialised while CIS-8 ran 3236c12f. Its config moved to 4b9feb00 with
// repinRegistry after the 16 Dec 2026 upgrade (docs/runbooks/registry-upgrade.md); the recorded init
// parameter keeps the module of the init block.
const CIS8_MODULE_AT_INIT = '3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd';
const liveInitConfig = () => ({
  ...testnetBureauConfig(accountAddressFromBase58(live.admin), ATTESTOR, CI_ATTESTOR),
  cis8Module: fromHex(CIS8_MODULE_AT_INIT, 32),
});

describe('the configuration and the record', () => {
  it('pins the CIS-8 module the registry runs now, for a new deployment', () => {
    const config = testnetBureauConfig(accountAddressFromBase58(live.admin), ATTESTOR, CI_ATTESTOR);
    expect(toHex(config.cis8Module)).toBe(TESTNET_CIS8_MODULE_HEX);
  });
  it('rebuilds the live instance init parameter from its admin and attestors', () => {
    expect(toHex(encodeInitParams(liveInitConfig()))).toBe(live.config.initParameterHex);
  });
  it('records the instance, the transactions and the init bytes', () => {
    const config = liveInitConfig();
    const record = deploymentRecord({
      index: 20000n,
      subindex: 0n,
      moduleRef: 'ab'.repeat(32),
      deployModuleTx: null,
      initTx: 'cd'.repeat(32),
      admin: live.admin,
      config,
      attestorHex: ATTESTOR,
      ciAttestorHex: CI_ATTESTOR,
      deployedAt: '2026-11-29T12:00:00.000Z',
    });
    expect(record).toMatchObject({
      network: 'testnet',
      contract: 'tab_bureau',
      instance: { index: '20000', subindex: '0' },
      verifiableBuild: false,
      deployModuleTx: null,
      admin: live.admin,
      config: { attestors: [ATTESTOR], ciAttestors: [CI_ATTESTOR], initParameterHex: live.config.initParameterHex, maxLanes: 16, settleWindowMs: '600000' },
    });
  });
});

describe('the script', () => {
  it('refuses to replace the committed record before it reads a key or connects', () => {
    // The dry run checks the record first, as --execute does (same code path, before either mode).
    const script = join(REPO, 'scripts', 'testnet', 'deploy-bureau.ts');
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, 'missing.wasm.v1', ATTESTOR, CI_ATTESTOR, '--admin', live.admin], {
      cwd: REPO,
      encoding: 'utf8',
      // A keys directory that does not exist: reading a key would fail differently.
      env: { ...process.env, OPENTAB_KEYS_DIR: join(REPO, 'no-such-keys-dir') },
      timeout: 60_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/already names instance <13064,0>/);
  }, 90_000);
});
