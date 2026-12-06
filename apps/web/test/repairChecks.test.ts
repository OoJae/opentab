/**
 * The verify page's checks of a badge repair record (e2e/testnet/notary-repair.ts) with the verify
 * kit's own rules: the payment pays the seller agent's registry agentWallet at the block before
 * (`expect.payeeAgent`), setAgentURI pins the expected agent, URI and card hash, and the badge it
 * pinned is valid by the indexer's verdict, taken only when that verdict is about this very pin and
 * covers the card's agentWallet; otherwise only the badge is left unchecked.
 */
import { accountAddressFromBase58, type AgentView, contractAddress, encodeCis8004Event, fromHex, TESTNET_CIS8004, toHex } from '@opentab/codec';
import type { TxRecord } from '@useopentab/cli/browser';
import { describe, expect, it } from 'vitest';
import { type BundleTransaction, needsNode } from '../src/lib/bundle.js';
import { checkOnNode, type IndexedAgent, indexerPinnedBadge, memoChain, type NodeCheck } from '../src/lib/nodeChecks.js';
import { RegistryChangedError } from '../src/lib/moduleRefs.js';
import { addressFrom, FakeNode } from './fakes.js';

const BUREAU = contractAddress(13064n, 0n);
const CCD = 1_000_000n;
const OWNER = addressFrom(21);
const WALLET = addressFrom(22);
const NOTARY_WALLET = addressFrom(23);
const URI = 'https://app.opentab.example/ci/cards/agent-1307-2026-11-26-120000Z.json';
const HASH = 'c4'.repeat(32);
const PAY = 'a1'.repeat(32);
const PIN = 'b2'.repeat(32);
const block = (n: number): string => n.toString(16).padStart(64, '0');
const PIN_TIME = 1_795_000_095_000n;

function tx(hash: string, height: number, patch: Partial<TxRecord>): TxRecord {
  return {
    hash,
    blockHash: block(height),
    blockHeight: BigInt(height),
    parentBlock: block(height - 1),
    blockTime: 1_795_000_000_000n + BigInt(height) * 1000n,
    type: 'update',
    sender: OWNER,
    sponsor: null,
    costMicroCcd: 1000n,
    ok: true,
    rejectReason: null,
    rejectCode: null,
    calls: [],
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: null,
    ...patch,
  };
}

function agent(token: bigint, wallet: string | null): AgentView {
  return {
    tokenId: token,
    ownerAccount: accountAddressFromBase58(OWNER),
    agentUri: null,
    metadataHash: null,
    externalReference: null,
    agentWallet: wallet === null ? null : accountAddressFromBase58(wallet),
    status: 'Active',
    registeredAt: 1n,
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  };
}

function node(payTo = NOTARY_WALLET): FakeNode {
  const n = new FakeNode();
  n.setTx(tx(PAY, 90, { type: 'transfer', sender: WALLET, sponsor: addressFrom(24), accountTransfer: { to: payTo, amount: 25n * CCD } }));
  const event = encodeCis8004Event({ type: 'URIUpdated', tokenId: 1307n, agentUri: URI, metadataHash: fromHex(HASH, 32), updatedAt: 1n });
  n.setTx(tx(PIN, 95, { calls: [{ contract: TESTNET_CIS8004, receiveName: 'CIS-8004.setAgentURI', amount: 0n, parameter: new Uint8Array(), events: [event] }] }));
  n.agents.set(`1495@${block(89)}`, agent(1495n, NOTARY_WALLET));
  return n;
}

const PAYMENT: BundleTransaction = { hash: PAY, kind: 'exactPayment', label: 'repair payment', expectEvents: [], expect: { sender: WALLET, amountMicroCcd: (25n * CCD).toString(), payeeAgent: '1495' } };
const PINNED: BundleTransaction = {
  hash: PIN,
  kind: 'setAgentURI',
  label: 'setAgentURI',
  expectEvents: [],
  expect: { sender: OWNER, agentToken: '1307', agentUri: URI, metadataHash: HASH, badgeValid: true },
};


function indexed(patch: Partial<IndexedAgent> = {}): IndexedAgent {
  return {
    uri: URI,
    badge: { valid: true, source: 'local', checkedAt: new Date(Number(PIN_TIME) + 60_000).toISOString(), reasons: [] },
    history: [
      { kind: 'registered', txHash: 'aa'.repeat(32), blockHeight: '10' },
      { kind: 'uriChanged', txHash: PIN, blockHeight: '95' },
    ],
    ...patch,
  };
}

const escape = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const text = (r: NodeCheck): string => (r.status === 'checked' ? `${r.verdict.text}${r.badgeUnchecked === null ? '' : ` | badge unchecked: ${r.badgeUnchecked}`}` : `unchecked: ${r.reason}`);

describe('which repair expectations need the node', () => {
  it('marks a payee agent and every setAgentURI pin expectation', () => {
    expect(needsNode(PAYMENT)).toBe(true);
    expect(needsNode(PINNED)).toBe(true);
    expect(needsNode({ kind: 'setAgentURI', expect: { metadataHash: HASH } })).toBe(true);
    expect(needsNode({ kind: 'exactPayment', expect: { amountMicroCcd: '1' } })).toBe(false);
  });
});

describe('the repair payment on the verify page', () => {
  it('passes a transfer to the agent’s registry agentWallet at the block before', async () => {
    const r = await checkOnNode({ chain: memoChain(node()), bureau: BUREAU }, PAYMENT);
    expect(text(r)).toBe(`✓ pays agent 1495's registry agentWallet (${NOTARY_WALLET})`);
  });

  it('fails a transfer to another account', async () => {
    const r = await checkOnNode({ chain: memoChain(node(addressFrom(30))), bureau: BUREAU }, PAYMENT);
    expect(text(r)).toMatch(/^✗ pays agent 1495's registry agentWallet/);
  });

  it('fails, not leaves unchecked, when the registry read finds a registry running another module than its pin', async () => {
    const n = node();
    const changed = new RegistryChangedError([
      { label: 'cis8004', address: '<12802,0>', expectedModule: 'aa'.repeat(32), actualModule: 'bb'.repeat(32), expectedName: 'init_CIS-8004', actualName: 'init_CIS-8004', ok: false },
    ]);
    n.registryAgent = async () => {
      throw changed;
    };
    const r = await checkOnNode({ chain: memoChain(n), bureau: BUREAU }, PAYMENT);
    expect(r.status).toBe('checked');
    expect(text(r)).toBe(`✗ the CIS-8004 and CIS-8 registries run their pinned modules: ${changed.message}`);
  });

  it('still leaves a node that did not answer unchecked', async () => {
    const n = node();
    n.registryAgent = async () => {
      throw new Error('UNAVAILABLE');
    };
    expect(text(await checkOnNode({ chain: memoChain(n), bureau: BUREAU }, PAYMENT))).toBe('unchecked: UNAVAILABLE');
  });
});

describe('the setAgentURI pin and its badge on the verify page', () => {
  const check = (agentRecord: IndexedAgent | Error, item = PINNED): Promise<NodeCheck> =>
    checkOnNode(
      {
        chain: memoChain(node()),
        bureau: BUREAU,
        badges: indexerPinnedBadge(async () => {
          if (agentRecord instanceof Error) throw agentRecord;
          return agentRecord;
        }),
      },
      item,
    );

  it('passes the pin when the indexer checked this very pin after its block and found it valid', async () => {
    expect(text(await check(indexed()))).toMatch(/^✓ pins the expected card, and its badge is valid \(valid \(the indexer's local check/);
  });

  it('fails a pin of another hash, and a badge the indexer found invalid', async () => {
    expect(text(await check(indexed(), { ...PINNED, expect: { ...PINNED.expect, metadataHash: '00'.repeat(32) } }))).toMatch(/^✗ pins the expected card hash/);
    const invalid = indexed({ badge: { valid: false, source: 'local', checkedAt: new Date(Number(PIN_TIME) + 1000).toISOString(), reasons: ['card not fetched: HTTP 404'] } });
    expect(text(await check(invalid))).toBe('✗ the pinned badge is valid: card not fetched: HTTP 404');
  });

  it('fails a badge the indexer found valid while the card’s agentWallet is not the registry’s', async () => {
    const wallet = indexed({ badge: { valid: true, source: 'local', checkedAt: new Date(Number(PIN_TIME) + 1000).toISOString(), reasons: ['card agentWallet differs from the registry wallet'] } });
    expect(text(await check(wallet))).toBe('✗ the pinned badge is valid: card agentWallet differs from the registry wallet');
  });

  it('leaves only the badge unchecked when the indexer’s verdict is not about this pin, and still checks the pin', async () => {
    const pinOnly = '✓ pins the expected agent_uri and card hash | badge unchecked: ';
    const later = indexed({ history: [...indexed().history, { kind: 'uriChanged', txHash: 'cc'.repeat(32), blockHeight: '120' }] });
    expect(text(await check(later))).toMatch(new RegExp(`^${escape(pinOnly)}agent 1307 was pinned again since`));
    const stale = indexed({ badge: { valid: true, source: 'local', checkedAt: new Date(Number(PIN_TIME) - 1000).toISOString(), reasons: [] } });
    expect(text(await check(stale))).toMatch(new RegExp(`^${escape(pinOnly)}the indexer has not checked`));
    expect(text(await check(indexed({ history: [] })))).toMatch(new RegExp(`^${escape(pinOnly)}the indexer has not seen this pin`));
    expect(text(await check(indexed({ badge: null })))).toMatch(new RegExp(`^${escape(pinOnly)}the indexer has not checked`));
    // The hosted check-badge does not compare wallets: a valid hosted verdict is not the CLI's verdict.
    const hosted = indexed({ badge: { valid: true, source: 'hosted', checkedAt: new Date(Number(PIN_TIME) + 1000).toISOString(), reasons: [] } });
    expect(text(await check(hosted))).toMatch(new RegExp(`^${escape(pinOnly)}the indexer has only the hosted check-badge's verdict`));
    expect(text(await check(new Error('HTTP 503')))).toBe(`${pinOnly}the indexer did not answer for agent 1307: HTTP 503`);
  });

  it('still fails a wrong pin when the badge is left unchecked', async () => {
    const r = await check(indexed({ history: [] }), { ...PINNED, expect: { ...PINNED.expect, metadataHash: '00'.repeat(32) } });
    expect(text(r)).toMatch(/^✗ pins the expected card hash: .* \| badge unchecked: the indexer has not seen this pin/);
  });

  it('reads the registry once per agent and block', async () => {
    const n = node();
    const chain = memoChain(n);
    await chain.registryAgent?.(1495n, block(89));
    await chain.registryAgent?.(1495n, block(89));
    expect(n.reads.filter((r) => r.startsWith('agentOf'))).toEqual([`agentOf 1495@${block(89)}`]);
    expect(toHex(accountAddressFromBase58(NOTARY_WALLET)).length).toBe(64);
  });
});
