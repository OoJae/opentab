/**
 * Who may send a DRP-1 anchor, as the verify page decides it: the pinned accounts only (the CLI's
 * TESTNET_DRP_ANCHOR_ACCOUNTS by default), as `opentab verify demo` decides it. The account the
 * verifier publishes is not taken, so a misconfigured or compromised verifier cannot widen the list.
 */
import { describe, expect, it } from 'vitest';
import { TESTNET_DRP_ANCHOR_ACCOUNTS } from '@useopentab/cli/browser';
import type { BundleTransaction } from '../src/lib/bundle.js';
import { checkOnNode, type NodeCheck, type NodeContext } from '../src/lib/nodeChecks.js';
import { BUREAU, DRP_ANCHOR, DRP_ROOT, drpAnchor, extendedNode } from './extended.js';
import { addressFrom, ANCHOR, fakeServices } from './fakes.js';

const ITEM: BundleTransaction = {
  hash: DRP_ANCHOR,
  kind: 'anchorDRP',
  label: 'DRP-1 anchor',
  expectEvents: [],
  expect: { drpRoot: DRP_ROOT },
};

async function check(sender: string, ctx: Omit<NodeContext, 'chain' | 'bureau'> = {}): Promise<NodeCheck> {
  const s = fakeServices();
  extendedNode(s.node);
  s.node.setTx(drpAnchor(DRP_ROOT, sender));
  return checkOnNode({ chain: s.node, bureau: BUREAU, ...ctx }, ITEM);
}

function verdictText(r: NodeCheck): string {
  return r.status === 'checked' ? r.verdict.text : `unchecked: ${r.reason}`;
}

describe('DRP-1 anchor senders on the verify page', () => {
  it('pins ANCHOR_DRP and ANCHOR by default', () => {
    expect(TESTNET_DRP_ANCHOR_ACCOUNTS).toEqual([
      '3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49',
      '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo',
    ]);
  });

  it('accepts each pinned account', async () => {
    for (const account of TESTNET_DRP_ANCHOR_ACCOUNTS) expect(verdictText(await check(account))).toMatch(/^✓ /);
  });

  it('refuses an account outside the pinned list, even the one a verifier would publish', async () => {
    // The fake verifier publishes ANCHOR (addressFrom(5)) as its anchor account; the page no longer asks it.
    const r = await check(ANCHOR);
    expect(verdictText(r)).toMatch(/^✗ sent by a DRP-1 anchor account/);
  });

  it('refuses any other sender against a given pinned list', async () => {
    expect(verdictText(await check(addressFrom(11), { drpAnchorAccounts: [addressFrom(9)] }))).toMatch(/^✗ sent by a DRP-1 anchor account/);
    expect(verdictText(await check(addressFrom(9), { drpAnchorAccounts: [addressFrom(9)] }))).toMatch(/^✓ /);
  });
});
