/**
 * LIVE=1 only (read-only, the public testnet node over gRPC-web): the page's node checks on the
 * real extended run record, e2e/runs/2026-11-20-golden-path-extended-082242Z.json. The four
 * entries the CLI checks against a node (two settlements of the cap line, the openLine rejected
 * with -7316 Flagged, the DRP-1 anchor) must pass, as `opentab verify demo` passes them.
 *
 *   LIVE=1 rtk proxy pnpm --dir apps/web exec vitest run test/nodeChecks.live.test.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { createNodeChain } from '../src/api/node.js';
import { needsNode, parseBundle } from '../src/lib/bundle.js';
import { checkGenesis, checkOnNode, memoChain } from '../src/lib/nodeChecks.js';
import { DEFAULT_NODE_URL } from '../server/config.js';

/** ANCHOR in docs/provenance.md: the account the verifier publishes as its anchor account. */
const ANCHOR = '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo';
const RECORD = join(import.meta.dirname, '..', '..', '..', 'e2e', 'runs', '2026-11-20-golden-path-extended-082242Z.json');

describe.skipIf(process.env['LIVE'] !== '1')('LIVE: the extended record’s node checks over gRPC-web', () => {
  it('passes the rejection, both cap-step expectations and the DRP-1 anchor', async () => {
    const bureau = contractAddress(13064n, 0n);
    const chain = memoChain(createNodeChain(DEFAULT_NODE_URL, bureau));
    expect(await checkGenesis(chain, DEFAULT_NODE_URL)).toBeNull();
    const items = parseBundle(readFileSync(RECORD, 'utf8')).transactions.filter(needsNode);
    expect(items).toHaveLength(4);
    const results = [];
    for (const item of items) {
      const r = await checkOnNode({ chain, bureau, anchorAccount: { ok: true, value: ANCHOR } }, item);
      results.push(r);
      if (r.status === 'checked') console.log(item.hash.slice(0, 8), r.verdict.text);
      else console.log(item.hash.slice(0, 8), 'unchecked:', r.reason);
    }
    expect(results.map((r) => (r.status === 'checked' ? r.verdict.kind : r.reason))).toEqual(['ok', 'ok', 'ok', 'ok']);
    const [unacked, acked, rejected, drp] = results;
    expect(unacked?.status === 'checked' && unacked.acked).toBe(false);
    expect(acked?.status === 'checked' && acked.acked).toBe(true);
    expect(rejected?.status === 'checked' && rejected.report.facts['reject code']).toBe('-7316 (Flagged)');
    expect(drp?.status === 'checked' && drp.drp?.payload).toBe(`4f5444525031${'18331bee068449bc702137766f59caa718a5ae9d58fa6c8657447209d6d1259a'}`);
  }, 180_000);
});
