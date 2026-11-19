import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CliDeps, type DrpPack, runCli, withAnchor } from '../src/index.js';
import { BUREAU, KEY_1, NOW, personalStrings, txHash, world, type FakeChain } from './fixtures.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'drp-cli-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function deps(chain: FakeChain, out: string[]): CliDeps {
  return {
    chain: () => chain,
    bureau: BUREAU,
    readFile: async (p) => new Uint8Array(await readFile(p)),
    writeNewFile: async (p, data) => {
      const f = await open(p, 'wx', 0o600);
      try {
        await f.writeFile(data);
      } finally {
        await f.close();
      }
    },
    out: (line) => void out.push(line),
    now: () => NOW,
    newKey: () => KEY_1,
  };
}

async function buildIn(chain: FakeChain, caseFile: unknown, out: string[]): Promise<number> {
  await writeFile(path.join(dir, 'case.json'), JSON.stringify(caseFile));
  return runCli(['build', path.join(dir, 'case.json'), '--out', path.join(dir, 'pack.json'), '--key-out', path.join(dir, 'key.hex')], deps(chain, out));
}

describe('drp build', () => {
  it('writes the pack and an owner-only key file, and prints a summary without personal data', async () => {
    const { chain, caseFile } = world();
    const out: string[] = [];
    expect(await buildIn(chain, caseFile, out)).toBe(0);
    const summary = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(summary).toMatchObject({ format: 'DRP-1', readyForAuthority: true, defaultedTabs: 3, ownerAccounts: 2, notMet: [], toConfirm: ['authority_route', 'good_faith'] });
    for (const s of personalStrings(chain)) expect(out.join('\n')).not.toContain(s);
    const pack = JSON.parse(await readFile(path.join(dir, 'pack.json'), 'utf8')) as DrpPack;
    expect(pack.integrity.root).toBe(summary['root']);
    expect((await readFile(path.join(dir, 'key.hex'), 'utf8')).trim()).toBe(Buffer.from(KEY_1).toString('hex'));
    expect((await stat(path.join(dir, 'key.hex'))).mode & 0o077).toBe(0);
  });

  it('never overwrites an existing pack or key', async () => {
    const { chain, caseFile } = world();
    await writeFile(path.join(dir, 'key.hex'), 'keep');
    await expect(buildIn(chain, caseFile, [])).rejects.toThrow(/EEXIST/);
    expect(await readFile(path.join(dir, 'key.hex'), 'utf8')).toBe('keep');
  });

  it('prints the error code of a refused case', async () => {
    const { chain } = world();
    const out: string[] = [];
    expect(await buildIn(chain, { format: 'nope' }, out)).toBe(1);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ error: 'invalid_case' });
  });

  it('prints usage for missing arguments', async () => {
    const out: string[] = [];
    expect(await runCli(['build', 'case.json'], deps(world().chain, out))).toBe(2);
    expect(out.join('\n')).toMatch(/usage/);
    expect(await runCli(['frobnicate'], deps(world().chain, []))).toBe(2);
    expect(await runCli(['build', 'a', '--out', 'b', '--key-out', 'c', '--bogus'], deps(world().chain, []))).toBe(2);
  });
});

describe('drp verify', () => {
  it('exits 0 for a matching pack and 1 for a tampered one', async () => {
    const { chain, caseFile } = world();
    const out: string[] = [];
    await buildIn(chain, caseFile, out);
    const root = (JSON.parse(out.join('\n')) as { root: string }).root;
    const args = [root, '--pack', path.join(dir, 'pack.json'), '--key', path.join(dir, 'key.hex')];
    const vOut: string[] = [];
    expect(await runCli(['verify', ...args], deps(chain, vOut))).toBe(0);
    expect(JSON.parse(vOut.join('\n'))).toMatchObject({ ok: true, root, issues: [] });

    const pack = JSON.parse(await readFile(path.join(dir, 'pack.json'), 'utf8')) as DrpPack;
    if (pack.defaults[0]) pack.defaults[0].unpaid = '1';
    await writeFile(path.join(dir, 'pack.json'), JSON.stringify(pack));
    const tOut: string[] = [];
    expect(await runCli(['verify', ...args], deps(chain, tOut))).toBe(1);
    expect(JSON.parse(tOut.join('\n'))).toMatchObject({ ok: false });
  });

  it('checks the anchor on chain when asked', async () => {
    const { chain, caseFile } = world();
    const out: string[] = [];
    await buildIn(chain, caseFile, out);
    const { root, anchorPayload } = JSON.parse(out.join('\n')) as { root: string; anchorPayload: string };
    const pack = JSON.parse(await readFile(path.join(dir, 'pack.json'), 'utf8')) as DrpPack;
    await writeFile(path.join(dir, 'pack.json'), JSON.stringify(withAnchor(pack, txHash('a'))));
    chain.data.set(txHash('a'), { txHash: txHash('a'), sender: 'x', data: anchorPayload });
    const args = ['verify', root, '--pack', path.join(dir, 'pack.json'), '--key', path.join(dir, 'key.hex'), '--check-anchor'];
    expect(await runCli(args, deps(chain, []))).toBe(0);
    chain.data.delete(txHash('a'));
    expect(await runCli(args, deps(chain, []))).toBe(1);
  });

  it('refuses a malformed key file or root', async () => {
    const { chain } = world();
    await writeFile(path.join(dir, 'key.hex'), 'zz');
    await writeFile(path.join(dir, 'pack.json'), '{}');
    const out: string[] = [];
    expect(await runCli(['verify', 'ab'.repeat(32), '--pack', path.join(dir, 'pack.json'), '--key', path.join(dir, 'key.hex')], deps(chain, out))).toBe(1);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ error: 'invalid_key' });
    expect(await runCli(['verify', 'xyz', '--pack', 'p', '--key', 'k'], deps(chain, []))).toBe(2);
  });
});
