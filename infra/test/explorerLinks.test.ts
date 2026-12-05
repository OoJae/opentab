import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkOnline, explorerUrls, linkProblem, scanRuns, transactionOf } from '../../scripts/ci/check-explorer-links.js';

const TX = 'a'.repeat(64);
const ACCOUNT = '3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE';
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('explorer links', () => {
  it('finds every explorer URL in a run record, once', () => {
    const text = JSON.stringify({ a: `https://ccdexplorer.io/testnet/transaction/${TX}`, b: [`https://ccdexplorer.io/testnet/transaction/${TX}`, 'https://example.com/x'], c: 'see https://ccdexplorer.io/testnet/instance/13064/0)' });
    expect(explorerUrls(text)).toEqual([`https://ccdexplorer.io/testnet/transaction/${TX}`, 'https://ccdexplorer.io/testnet/instance/13064/0']);
  });

  it.each([
    [`https://ccdexplorer.io/testnet/transaction/${TX}`, null],
    [`https://ccdexplorer.io/testnet/account/${ACCOUNT}`, null],
    ['https://ccdexplorer.io/testnet/instance/13064/0', null],
    [`https://ccdexplorer.io/testnet/module/${TX}`, null],
    [`https://ccdexplorer.io/mainnet/transaction/${TX}`, 'a mainnet link in a testnet run'],
    [`http://ccdexplorer.io/testnet/transaction/${TX}`, 'not https://ccdexplorer.io/testnet/<kind>/<id>'],
    [`https://ccdexplorer.io/testnet/transaction/${TX.toUpperCase()}`, 'transaction id must be 64 lowercase hex digits'],
    ['https://ccdexplorer.io/testnet/transaction/abc', 'transaction id must be 64 lowercase hex digits'],
    ['https://ccdexplorer.io/testnet/account/0x12', 'account id must be a base58 address'],
    ['https://ccdexplorer.io/testnet/instance/13064', 'instance id must be <index>/<subindex>'],
    ['https://ccdexplorer.io/testnet/token/1', 'not https://ccdexplorer.io/testnet/<kind>/<id>'],
  ])('%s', (url, problem) => {
    expect(linkProblem(url)).toBe(problem);
  });

  it('names the transaction of a transaction link only', () => {
    expect(transactionOf(`https://ccdexplorer.io/testnet/transaction/${TX}`)).toBe(TX);
    expect(transactionOf('https://ccdexplorer.io/testnet/instance/1/0')).toBeNull();
  });

  it('scans the run directory (none is fine), skips .tmp.json files and refuses non-JSON records', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'otruns-'));
    dirs.push(dir);
    expect(await scanRuns(path.join(dir, 'missing'))).toEqual({ links: [], problems: [] });
    await writeFile(path.join(dir, 'good.json'), JSON.stringify({ tx: `https://ccdexplorer.io/testnet/transaction/${TX}` }));
    await writeFile(path.join(dir, 'bad.json'), JSON.stringify({ tx: 'https://ccdexplorer.io/testnet/transaction/zz' }));
    await writeFile(path.join(dir, 'run.tmp.json'), 'not json');
    await writeFile(path.join(dir, 'broken.json'), '{');
    const r = await scanRuns(dir);
    expect(r.links.map((l) => path.basename(l.file))).toEqual(['bad.json', 'good.json']);
    expect(r.problems.map((p) => [path.basename(p.file), p.problem])).toEqual([
      ['bad.json', 'transaction id must be 64 lowercase hex digits'],
      ['broken.json', 'not JSON'],
    ]);
  });

  it('scans the .md companions: well-formed links, the same transactions as their record, never without one', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'otruns-'));
    dirs.push(dir);
    const tx = (h: string): string => `https://ccdexplorer.io/testnet/transaction/${h}`;
    const B = 'b'.repeat(64);
    const C = 'c'.repeat(64);
    // A record without a companion is fine; a companion that matches its record is fine.
    await writeFile(path.join(dir, '2026-11-19-golden-path-000001Z.json'), JSON.stringify({ a: tx(TX), b: tx(B) }));
    await writeFile(path.join(dir, '2026-11-19-golden-path-000002Z.json'), JSON.stringify({ a: tx(TX), b: tx(B) }));
    await writeFile(path.join(dir, '2026-11-19-golden-path-000002Z.md'), `| a | [tx](${tx(TX)}) |\n| b | [tx](${tx(B)}) |\n[bureau](https://ccdexplorer.io/testnet/instance/13064/0)\n`);
    // Edited by hand: one transaction dropped, another added, and a mainnet link.
    await writeFile(path.join(dir, '2026-11-20-golden-path-000003Z.json'), JSON.stringify({ a: tx(TX), b: tx(B) }));
    await writeFile(path.join(dir, '2026-11-20-golden-path-000003Z.md'), `[a](${tx(TX)}) [c](${tx(C)}) [m](https://ccdexplorer.io/mainnet/transaction/${TX})\n`);
    // A companion whose record is gone.
    await writeFile(path.join(dir, '2026-11-21-golden-path-000004Z.md'), `[a](${tx(TX)})\n`);
    const r = await scanRuns(dir);
    expect(r.links.filter((l) => l.file.endsWith('.md')).length).toBe(7);
    expect(r.problems.map((p) => [path.basename(p.file), p.problem])).toEqual([
      ['2026-11-20-golden-path-000003Z.md', 'a mainnet link in a testnet run'],
      ['2026-11-20-golden-path-000003Z.md', `does not link 1 transaction(s) of 2026-11-20-golden-path-000003Z.json: ${B}`],
      ['2026-11-20-golden-path-000003Z.md', `links 1 transaction(s) 2026-11-20-golden-path-000003Z.json does not: ${C}`],
      ['2026-11-21-golden-path-000004Z.md', 'links transactions but has no record 2026-11-21-golden-path-000004Z.json'],
    ]);
  });

  it('online: every transaction is finalized, asked once each, and the explorer itself is never fetched', async () => {
    const links = [
      { file: 'r.json', url: `https://ccdexplorer.io/testnet/transaction/${TX}` },
      { file: 'r.md', url: `https://ccdexplorer.io/testnet/transaction/${TX}` },
      { file: 'r.json', url: `https://ccdexplorer.io/testnet/transaction/${'b'.repeat(64)}` },
      { file: 'r.json', url: 'https://ccdexplorer.io/testnet/instance/13064/0' },
    ];
    const asked: string[] = [];
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      fetched.push(String(input));
      return new Response('ok');
    }) as typeof fetch;
    try {
      const problems = await checkOnline(links, async (h) => (asked.push(h), h === TX));
      expect(problems).toEqual([{ ...links[2], problem: 'transaction not finalized on testnet' }]);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(asked).toEqual([TX, 'b'.repeat(64)]);
    // A single-page app answers 200 for any path: a GET would catch nothing and fail when it is slow.
    expect(fetched).toEqual([]);
    // A failed read counts as not finalized.
    expect((await checkOnline(links.slice(0, 1), async () => Promise.reject(new Error('UNAVAILABLE')))).map((p) => p.problem)).toEqual(['transaction not finalized on testnet']);
  });
});
