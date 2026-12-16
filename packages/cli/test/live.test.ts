/**
 * LIVE=1 only (read-only testnet reads, no transactions):
 * - the live tab_bureau <13064,0> `config` view equals docs/deployments/testnet.json's init parameter,
 *   with the registry modules repinRegistry moved since (docs/runbooks/registry-upgrade.md);
 * - `verify tx` passes the S1/S2 spike transactions recorded in docs/deployments/testnet-spikes.json;
 * - `verify agents` passes OpenTab's agents (the testnet node, their hosted cards and the hosted
 *   Agent Registry's check-badge), as `npx @useopentab/cli verify agents` runs it;
 * - `verify attacks` gets the expected answer to every request it dry-runs on `<13064,0>`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { contractAddress, fromHex, TESTNET_CIS8_MODULE_HEX, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import { createTestnetGrpcClient } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { TESTNET_ANCHOR_ACCOUNT } from '../src/config.js';
import { processIo } from '../src/io.js';
import { liveEnv } from '../src/live.js';
import { bureauConfig, type VerifyContext } from '../src/verify/common.js';
import { GrpcVerifyChain } from '../src/verify/grpc.js';
import { verifyTx } from '../src/verify/tx.js';

const live = process.env.LIVE === '1';
const docs = (name: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../docs/deployments/${name}`, import.meta.url)), 'utf8'));

describe.skipIf(!live)('live testnet (read-only)', () => {
  const deployment = docs('testnet.json') as { instance: { index: string; subindex: string }; config: { initParameterHex: string; attestors: string[] } };
  const bureau = contractAddress(BigInt(deployment.instance.index), BigInt(deployment.instance.subindex));
  const chain = new GrpcVerifyChain(createTestnetGrpcClient({ timeoutMs: 30_000 }), bureau);
  const ctx: VerifyContext = { chain, bureau, anchorAccount: TESTNET_ANCHOR_ACCOUNT, genesis: fromHex(TESTNET_GENESIS_HEX, 32) };

  it('reads the deployed config view of <13064,0>', async () => {
    expect(await chain.genesis()).toBe(TESTNET_GENESIS_HEX);
    const raw = await chain.bureauView('config', new Uint8Array());
    // The init parameter pins the CIS-8 module of the init block, 3236c12f. repinRegistry moved the
    // live config to the module CIS-8 runs since its 16 Dec 2026 upgrade (tx 6d4e68b7…).
    const CIS8_MODULE_AT_INIT = '3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd';
    expect(deployment.config.initParameterHex).toContain(CIS8_MODULE_AT_INIT);
    expect(toHex(raw)).toBe(deployment.config.initParameterHex.replace(CIS8_MODULE_AT_INIT, TESTNET_CIS8_MODULE_HEX));
    const config = await bureauConfig(ctx);
    expect(config.attestors.map(toHex)).toEqual(deployment.config.attestors);
    expect(config.maxLanes).toBe(16);
  }, 60_000);

  it('verifies the S1/S2 spike transactions', async () => {
    const spikes = docs('testnet-spikes.json') as {
      S1: { register: { txHash: string }; setAgentWallet: { txHash: string } };
      S2: { registerExternalKey: { txHash: string } };
    };
    const cases = [
      [spikes.S1.register.txHash, 'registerAgent'],
      [spikes.S1.setAgentWallet.txHash, 'setAgentWallet'],
      [spikes.S2.registerExternalKey.txHash, 'registerExternalKey'],
    ] as const;
    for (const [hash, kind] of cases) {
      const r = await verifyTx(ctx, hash);
      expect(r.facts.kind).toBe(kind);
      expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    }
  }, 120_000);

  it('verify agents passes every agent OpenTab lists', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { ...processIo(), env: {}, stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) };
    const code = await runCli(['verify', 'agents', '--json', '--timeout', '120'], io, liveEnv);
    expect(err.join('')).toBe('');
    const report = JSON.parse(out.join('')) as { ok: boolean; children: { subject: string; ok: boolean; checks: { name: string; ok: boolean; detail: string }[] }[] };
    expect(report.children.flatMap((c) => c.checks.filter((k) => !k.ok).map((k) => `${c.subject}: ${k.name}: ${k.detail}`))).toEqual([]);
    expect(code).toBe(0);
  }, 180_000);

  it('verify attacks gets the expected answer to every dry run, within its time limit', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { ...processIo(), env: {}, stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) };
    const code = await runCli(['verify', 'attacks', '--json'], io, liveEnv);
    expect(err.join('')).toBe('');
    const report = JSON.parse(out.join('')) as { ok: boolean; checks: { name: string; ok: boolean; detail: string }[]; children: { subject: string; checks: { name: string; ok: boolean; detail: string }[]; children: { subject: string; ok: boolean; facts: Record<string, string> }[] }[] };
    const failed = report.children.flatMap((g) => [
      ...g.checks.filter((k) => !k.ok).map((k) => `${g.subject}: ${k.name}: ${k.detail}`),
      ...g.children.filter((c) => !c.ok).map((c) => `${g.subject}: ${c.subject}: expected ${c.facts.expected}, got ${c.facts.got}`),
    ]);
    expect(failed).toEqual([]);
    expect(report.checks.filter((k) => !k.ok)).toEqual([]);
    expect(code).toBe(0);
  }, 120_000);
});
