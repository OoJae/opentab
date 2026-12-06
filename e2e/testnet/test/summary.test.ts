import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { originText, runOrigin, type TxMeasure } from '../src/evidence.js';
import { readCiRecord } from '../src/record.js';
import { NOT_RECHECKED, summaryMarkdown } from '../src/run.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHA = '7783a19cc5fdc24b7db914f963c40be7cc7a5927';

const CI_ENV = {
  GITHUB_ACTIONS: 'true',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'example/opentab',
  GITHUB_RUN_ID: '45823431404',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SHA: SHA,
  GITHUB_WORKFLOW: 'nightly-testnet',
  GITHUB_EVENT_NAME: 'schedule',
};

describe('what produced a golden-path record', () => {
  it('names the GitHub Actions run and its commit in CI', () => {
    const o = runOrigin(CI_ENV, () => {
      throw new Error('git is not asked in CI');
    });
    expect(o).toEqual({ kind: 'github', runUrl: 'https://github.com/example/opentab/actions/runs/45823431404', runId: '45823431404', attempt: 1, commit: SHA, workflow: 'nightly-testnet', event: 'schedule' });
    expect(originText(o)).toBe(
      `GitHub Actions run [https://github.com/example/opentab/actions/runs/45823431404](https://github.com/example/opentab/actions/runs/45823431404) (nightly-testnet, schedule) at commit \`${SHA}\``,
    );
    expect(runOrigin({ ...CI_ENV, GITHUB_RUN_ATTEMPT: '2' }, () => null)).toMatchObject({ runUrl: 'https://github.com/example/opentab/actions/runs/45823431404/attempts/2', attempt: 2 });
    // A malformed attempt counts as the first.
    expect(runOrigin({ ...CI_ENV, GITHUB_RUN_ATTEMPT: 'x' }, () => null)).toMatchObject({ runUrl: 'https://github.com/example/opentab/actions/runs/45823431404', attempt: 1 });
  });

  it('says "local run at <sha>" otherwise, and when the commit or the CI variables are missing', () => {
    expect(originText(runOrigin({}, () => ({ commit: SHA, dirty: false })))).toBe(`a local run at commit \`${SHA}\``);
    expect(originText(runOrigin({}, () => ({ commit: SHA, dirty: true })))).toBe(`a local run at commit \`${SHA}\`, with uncommitted changes to tracked files`);
    expect(originText(runOrigin({}, () => null))).toBe('a local run (its commit could not be read)');
    expect(runOrigin({}, () => ({ commit: 'not a sha', dirty: false }))).toEqual({ kind: 'local', commit: null, dirty: false });
    // GITHUB_ACTIONS alone (or a malformed variable) is not enough to name a run.
    expect(runOrigin({ ...CI_ENV, GITHUB_SHA: 'main' }, () => ({ commit: SHA, dirty: false }))).toEqual({ kind: 'local', commit: SHA, dirty: false });
    expect(runOrigin({ ...CI_ENV, GITHUB_SERVER_URL: 'http://github.com' }, () => null).kind).toBe('local');
  });
});

const record = await readCiRecord(path.join(ROOT, 'docs/deployments/testnet-ci.json'));

describe('the golden-path companion', () => {
  if (record === null) throw new Error('no CI record');
  const tx: TxMeasure = { hash: 'cd'.repeat(32), kind: 'settleTab', what: 'settleTab 120 cycle 0', energy: 3_000n, feeMicroCcd: 30_000_000n, feePayer: 'SPONSOR' };
  const md = (origin: Parameters<typeof summaryMarkdown>[0]['origin']): string =>
    summaryMarkdown({
      runId: '2026-11-29-golden-path-120000Z',
      startedAt: new Date('2026-11-29T12:00:00.000Z'),
      origin,
      lineId: 0n,
      tabA: 120n,
      tabD: 121n,
      tabB: { tabId: 122n, httpCalls: 4, mcpCalls: 4 },
      transports: '',
      sellers: record.sellers.slice(0, 2),
      txs: [tx],
      m: { calls: 400, lanes: 16, burstMs: 6_000, walletNonceBefore: 51n, walletNonceAfter: 51n, sponsorPerPaidCallMicroCcd: 250_000, timeTo403Ms: 2_100, pastDueAfterGraceMs: 1_600 },
      report: { cycle: 0, proven: 8_000n },
      refusal: { curl: "curl -sS 'http://127.0.0.1:1/x'", status: 403, response: '{"error":"owner_defaulted"}', url: 'http://127.0.0.1:1/x' },
      setupCreated: [],
      lineReused: true,
      p1: 'off',
    });

  it('names the GitHub run and commit of a CI run, and never calls a local run a CI run', () => {
    const ci = md(runOrigin(CI_ENV, () => null));
    expect(ci).toContain('# Golden path run 2026-11-29-golden-path-120000Z (CI-flagged)');
    expect(ci).toContain(`- Produced by: GitHub Actions run [https://github.com/example/opentab/actions/runs/45823431404]`);
    expect(ci).toContain(`at commit \`${SHA}\``);
    const local = md(runOrigin({}, () => ({ commit: SHA, dirty: false })));
    expect(local).toContain(`- Produced by: a local run at commit \`${SHA}\``);
    expect(local).not.toMatch(/\bCI run\b/);
    expect(local).not.toContain('GitHub Actions');
  });

  it('says which figures verify demo does not re-check, next to them', () => {
    const text = md(runOrigin({}, () => ({ commit: SHA, dirty: false })));
    expect(text).toContain(NOT_RECHECKED);
    expect(NOT_RECHECKED.startsWith('Not re-checked by `opentab verify demo`: ')).toBe(true);
    for (const figure of ['next account nonce', 'duration and rate', 'sponsor cost per paid call', '403 timings']) expect(NOT_RECHECKED).toContain(figure);
    // The note follows the Measurements table, before the transactions.
    expect(text.indexOf(NOT_RECHECKED)).toBeGreaterThan(text.indexOf('| CI_WALLET next nonce before / after the burst | 51 / 51 |'));
    expect(text.indexOf(NOT_RECHECKED)).toBeLessThan(text.indexOf('## Transactions'));
    expect(text).not.toContain('`opentab verify demo --bundle` re-checks it)');
  });
});
