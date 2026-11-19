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

  it('online: every link answers 200 and every transaction is finalized', async () => {
    const links = [
      { file: 'r.json', url: `https://ccdexplorer.io/testnet/transaction/${TX}` },
      { file: 'r.json', url: `https://ccdexplorer.io/testnet/transaction/${'b'.repeat(64)}` },
      { file: 'r.json', url: 'https://ccdexplorer.io/testnet/instance/13064/0' },
    ];
    const ok = (async () => new Response('ok')) as typeof fetch;
    expect(await checkOnline(links, async (h) => h === TX, ok)).toEqual([{ ...links[1], problem: 'transaction not finalized on testnet' }]);
    const down = (async () => new Response('', { status: 503 })) as typeof fetch;
    expect((await checkOnline(links.slice(2), async () => true, down)).map((p) => p.problem)).toEqual(['HTTP 503']);
  });
});
