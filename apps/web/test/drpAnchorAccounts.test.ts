/**
 * Who may send a DRP-1 anchor, as the verify page decides it: the pinned accounts (the CLI's
 * TESTNET_DRP_ANCHOR_ACCOUNTS by default) and, when the verifier answers, its published account.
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

const UNREACHABLE = { ok: false as const, reason: 'the verifier could not be reached' };

async function check(sender: string, ctx: Omit<NodeContext, 'chain' | 'bureau'>): Promise<NodeCheck> {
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

  it('accepts a pinned account without the verifier', async () => {
    const r = await check(TESTNET_DRP_ANCHOR_ACCOUNTS[0] as string, { anchorAccount: UNREACHABLE });
    expect(verdictText(r)).toMatch(/^✓ /);
  });

  it('accepts the verifier’s published account as well as the pinned ones', async () => {
    const r = await check(ANCHOR, { anchorAccount: { ok: true, value: ANCHOR }, drpAnchorAccounts: [addressFrom(9)] });
    expect(verdictText(r)).toMatch(/^✓ /);
  });

  it('refuses any other sender, with or without the verifier', async () => {
    const without = await check(addressFrom(11), { anchorAccount: UNREACHABLE, drpAnchorAccounts: [addressFrom(9)] });
    expect(verdictText(without)).toMatch(/^✗ sent by a DRP-1 anchor account/);
    const withIt = await check(addressFrom(11), { anchorAccount: { ok: true, value: ANCHOR }, drpAnchorAccounts: [addressFrom(9)] });
    expect(verdictText(withIt)).toMatch(/^✗ sent by a DRP-1 anchor account/);
  });
});
