import { parseAgentCard } from '@opentab/agent-kit';
import { evaluateBadge, type AccountEvidence, type Cis8Registration } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import {
  type AgentFacts,
  checkA2a,
  checkBadge,
  checkCis8Binding,
  checkCredentials,
  checkPayTo,
  checkRecentChanges,
  checkUri,
  countChecks,
  runChecks,
} from '../src/checks/agent.js';
import { CHECK_IDS } from '../src/checks/types.js';
import { checkAgentUri } from '../src/checks/uri.js';
import { addr, cardFor, detailFor, type FixtureAgent, makeAgent, T0, walletHistoryFor } from './support/fixtures.js';

const OWNER = addr('owner A');
const opts = { now: T0, recentDays: 30 };

function factsFor(a: FixtureAgent, over: Partial<AgentFacts> = {}): AgentFacts {
  const card = { ok: true, uri: a.uri, status: 200, body: a.card };
  return {
    token: a.token,
    agent: a.view,
    chainUnavailable: false,
    verdict: evaluateBadge(a.token, a.view, card),
    hostedValid: true,
    cardParse: parseAgentCard(a.card),
    binding: null,
    detail: detailFor(a),
    walletHistory: walletHistoryFor(a),
    ownerKeys: null,
    credentials: {
      address: a.owner,
      accountIndex: 1n,
      accountThreshold: 1,
      isInitialAccount: false,
      credentials: [{ index: 0, type: 'normal', credId: 'aa'.repeat(48), ipIdentity: 0, policy: { createdAt: '202601', validTo: '202812' }, revocationThreshold: 1, arData: [] }],
    },
    ...over,
  };
}

describe('checkAgentUri', () => {
  it.each([
    ['https://cards.example.com/a.json', 'pass'],
    [null, 'fail'],
    ['', 'fail'],
    ['http://cards.example.com/a.json', 'fail'],
    ['https://user:pw@cards.example.com/a.json', 'fail'],
    ['https://10.0.0.5/a.json', 'fail'],
    ['https://[::1]/a.json', 'fail'],
    ['https://localhost/a.json', 'fail'],
    ['https://intranet/a.json', 'fail'],
    ['https://agent.internal/a.json', 'fail'],
    ['https://meter.opentab.example/card.json', 'fail'],
    ['javascript:alert(1)', 'fail'],
    ['file:///etc/passwd', 'fail'],
    ['https://cards.example.com/a b.json', 'fail'],
    ['https://cards.example.com/\u0000.json', 'fail'],
    [`https://cards.example.com/${'a'.repeat(2100)}`, 'fail'],
    ['not a url', 'fail'],
    ['data:application/json;base64,e30=', 'warn'],
    ['ipfs://bafy/card.json', 'warn'],
    ['https://8.8.8.8/card.json', 'warn'],
    ['https://cards.example.com:8443/a.json', 'warn'],
    ['https://xn--80ak6aa92e.com/a.json', 'warn'],
    ['https://cards.example.com/a.json?token=abc', 'warn'],
  ] as const)('%s → %s', (uri, status) => {
    expect(checkAgentUri(uri).status).toBe(status);
  });

  it('reports failures before warnings', () => {
    expect(checkAgentUri('https://192.168.1.10:8443/a.json?key=1').facts).toEqual([
      'agent_uri points at a private or reserved address',
      'agent_uri uses port 8443',
      'agent_uri carries a credential-like query parameter',
    ]);
  });
});

describe('checkBadge', () => {
  const a = makeAgent(1n, OWNER);
  it('passes when local and hosted agree it is valid', () => {
    expect(checkBadge(factsFor(a))).toMatchObject({ status: 'pass', facts: ['local recomputation: badge valid', 'hosted check-badge: valid'] });
  });
  it('fails when both say invalid, warns when they disagree', () => {
    const tampered = { ...a, view: { ...a.view, metadataHash: '00'.repeat(32) } };
    expect(checkBadge(factsFor(tampered, { verdict: evaluateBadge(a.token, tampered.view, { ok: true, uri: a.uri, body: a.card }), hostedValid: false })).status).toBe('fail');
    expect(checkBadge(factsFor(a, { hostedValid: false }))).toMatchObject({ status: 'warn', facts: expect.arrayContaining(['the two verdicts disagree']) });
  });
  it('falls back to the local verdict when the hosted check is unavailable', () => {
    expect(checkBadge(factsFor(a, { hostedValid: null }))).toMatchObject({ status: 'pass', facts: expect.arrayContaining(['hosted check-badge: unavailable']) });
  });
  it('is unknown without an on-chain record', () => {
    expect(checkBadge(factsFor(a, { verdict: null, chainUnavailable: true })).facts).toEqual(['the chain could not be read']);
    expect(checkBadge(factsFor(a, { verdict: null })).facts).toEqual(['the agent was not found on chain']);
  });
});

describe('checkPayTo', () => {
  it('passes when the card wallet is the registry wallet and not the owner', () => {
    expect(checkPayTo(factsFor(makeAgent(1n, OWNER))).status).toBe('pass');
  });
  it('fails a wallet equal to the owner, a missing wallet and a card that names another wallet', () => {
    const same = makeAgent(2n, OWNER, { wallet: OWNER });
    expect(checkPayTo(factsFor(same)).facts).toEqual(['the agentWallet is the owner account']);
    const none = makeAgent(3n, OWNER, { wallet: null });
    expect(checkPayTo(factsFor(none)).facts).toEqual(['no agentWallet is set in the registry']);
    const a = makeAgent(4n, OWNER);
    const lying = cardFor(4n, OWNER, { wallet: addr('attacker') });
    const view = { ...a.view, metadataHash: null };
    expect(checkPayTo(factsFor(a, { agent: view, verdict: evaluateBadge(4n, view, { ok: true, uri: a.uri, body: lying }) })).facts).toContain('the card agentWallet differs from the registry agentWallet');
    const noWalletCard = cardFor(4n, OWNER, { wallet: null });
    expect(checkPayTo(factsFor(a, { verdict: evaluateBadge(4n, a.view, { ok: true, uri: a.uri, body: noWalletCard }) })).facts).toContain('the card declares no testnet agentWallet');
  });
  it('is unknown without the card or the agent', () => {
    const a = makeAgent(5n, OWNER);
    expect(checkPayTo(factsFor(a, { verdict: evaluateBadge(5n, a.view, { ok: false, uri: a.uri, error: 'HTTP 404' }) })).status).toBe('unknown');
    expect(checkPayTo(factsFor(a, { agent: null })).status).toBe('unknown');
  });
});

describe('checkCis8Binding', () => {
  const a = makeAgent(6n, OWNER, { externalKey: true });
  const ref = a.view.externalReference;
  if (ref === null) throw new Error('fixture needs a key');
  const reg = (over: Partial<Cis8Registration> = {}): Cis8Registration => ({ owner: OWNER, externalKey: ref.key, proofScheme: 'solana-ed25519', metadata: [], status: 'Active', lastUpdated: 0n, ...over });

  it('passes an Active key owned by the agent owner', () => {
    expect(checkCis8Binding(factsFor(a, { binding: { registration: reg() } })).status).toBe('pass');
  });
  it('fails revoked, foreign, other-encoding and unregistered keys', () => {
    expect(checkCis8Binding(factsFor(a, { binding: { registration: reg({ status: 'Revoked' }) } })).facts).toEqual(['the referenced key is revoked']);
    expect(checkCis8Binding(factsFor(a, { binding: { registration: reg({ owner: addr('stranger') }) } })).facts).toEqual(['the referenced key is registered to another account']);
    expect(checkCis8Binding(factsFor(a, { binding: { registration: reg({ externalKey: { ...ref.key, keyType: 'other' } }) } })).facts).toEqual(['the registration is for another encoding of the key']);
    expect(checkCis8Binding(factsFor(a, { binding: { registration: null } })).facts).toEqual(['the referenced key is not registered in CIS-8']);
  });
  it('is n/a without a reference and unknown when unreadable', () => {
    expect(checkCis8Binding(factsFor(makeAgent(7n, OWNER))).status).toBe('n/a');
    const key = { namespace: 'ccdtab:session-v1', keyType: 'ed25519', keyId: '11'.repeat(32), owner: OWNER, status: 'Active' as const, registeredAt: new Date(T0).toISOString(), txHash: 'aa'.repeat(32), revokedAt: null };
    expect(checkCis8Binding(factsFor(makeAgent(7n, OWNER), { ownerKeys: [key, { ...key, status: 'Revoked' }] })).facts).toEqual(['the agent references no CIS-8 key', 'the owner has 1 Active CIS-8 key(s)']);
    expect(checkCis8Binding(factsFor(a, { binding: 'unavailable' })).status).toBe('unknown');
    expect(checkCis8Binding(factsFor(a, { agent: null })).status).toBe('unknown');
  });
});

describe('checkRecentChanges', () => {
  const a = makeAgent(8n, OWNER);
  it('passes quiet agents and warns on recent wallet changes or transfers', () => {
    expect(checkRecentChanges(factsFor(a), opts).status).toBe('pass');
    expect(checkRecentChanges(factsFor(a, { detail: detailFor(a, { recentWalletChange: true }) }), opts)).toMatchObject({ status: 'warn', facts: ['0 transfer(s) of the agent token in the last 30 days', '1 agentWallet change(s) in the last 30 days'] });
    const transferred = detailFor(a);
    transferred.history.push({ kind: 'transferred', txHash: 'ee'.repeat(32), blockHeight: '300', at: new Date(T0 - 86_400_000).toISOString(), data: {} });
    expect(checkRecentChanges(factsFor(a, { detail: transferred, walletHistory: null }), opts).facts[0]).toBe('1 transfer(s) of the agent token in the last 30 days');
  });
  it('counts wallet history changes in the window and is unknown when nothing was bought', () => {
    const wh = { items: [{ wallet: a.wallet, txHash: 'ff'.repeat(32), at: new Date(T0 - 5 * 86_400_000).toISOString() }] };
    expect(checkRecentChanges(factsFor(a, { detail: null, walletHistory: wh }), opts).status).toBe('warn');
    expect(checkRecentChanges(factsFor(a, { detail: null, walletHistory: null }), opts).status).toBe('unknown');
  });

  /**
   * An agent registered 5 days ago, as the indexer records it (token 976 on testnet): its
   * registration transaction emits `registered` and `walletChanged` with the first wallet, at the
   * same block time, and its wallet history starts with that transaction.
   */
  function newlyRegistered(token: bigint) {
    const at = T0 - 5 * 86_400_000;
    const regTx = 'ab'.repeat(32);
    const fresh = makeAgent(token, OWNER);
    const view = { ...fresh.view, registeredAt: BigInt(at) };
    const detail = {
      ...fresh.summary,
      registeredAt: new Date(at).toISOString(),
      history: [
        { kind: 'registered' as const, txHash: regTx, blockHeight: '900', at: new Date(at).toISOString(), data: { owner: OWNER } },
        { kind: 'walletChanged' as const, txHash: regTx, blockHeight: '900', at: new Date(at).toISOString(), data: { wallet: fresh.wallet } },
      ],
      keys: [],
    };
    const walletHistory = { items: [{ wallet: fresh.wallet, txHash: regTx, at: new Date(at).toISOString() }] };
    return { fresh, view, detail, walletHistory, at };
  }

  it('does not count the wallet set by the registration transaction as a change', () => {
    const { fresh, view, detail, walletHistory } = newlyRegistered(976n);
    expect(checkRecentChanges(factsFor(fresh, { agent: view, detail, walletHistory }), opts)).toMatchObject({ status: 'pass', facts: ['no transfers or wallet changes in the last 30 days'] });
    // With the wallet history alone, the registration's block time (from the chain record) identifies it.
    expect(checkRecentChanges(factsFor(fresh, { agent: view, detail: null, walletHistory }), opts).status).toBe('pass');
  });

  it('still counts a wallet change after the registration', () => {
    const { fresh, view, detail, walletHistory, at } = newlyRegistered(977n);
    const later = { wallet: addr('new wallet'), txHash: 'cd'.repeat(32), at: new Date(at + 86_400_000).toISOString() };
    const changed = { ...detail, history: [...detail.history, { kind: 'walletChanged' as const, txHash: later.txHash, blockHeight: '950', at: later.at, data: { wallet: later.wallet } }] };
    expect(checkRecentChanges(factsFor(fresh, { agent: view, detail: changed, walletHistory: { items: [...walletHistory.items, later] } }), opts)).toMatchObject({
      status: 'warn',
      facts: ['0 transfer(s) of the agent token in the last 30 days', '1 agentWallet change(s) in the last 30 days'],
    });
  });
});

describe('checkA2a and checkUri', () => {
  const a = makeAgent(9n, OWNER);
  it('passes a v1.0 card and fails a v0.3 card', () => {
    expect(checkA2a(factsFor(a))).toMatchObject({ status: 'pass', facts: ['A2A v1.0 card with 1 1.x interface(s)', 'JSON-RPC interface declared'] });
    const legacy = new TextEncoder().encode(JSON.stringify({ name: 'x', url: 'https://cards.example.com', protocolVersion: '0.3.0', skills: [] }));
    const r = checkA2a(factsFor(a, { cardParse: parseAgentCard(legacy) }));
    expect(r.status).toBe('fail');
    expect(r.facts[0]).toBe('the card is not an A2A v1.0 Agent Card');
  });
  it('warns when no 1.x interface is declared, and notes a missing JSON-RPC interface', () => {
    const v2 = cardFor(9n, OWNER, { interfaces: [{ url: 'https://agents.example.com/x', protocolBinding: 'JSONRPC', protocolVersion: '2.0' }] });
    expect(checkA2a(factsFor(a, { cardParse: parseAgentCard(v2) })).status).toBe('warn');
    const grpc = cardFor(9n, OWNER, { interfaces: [{ url: 'agents.example.com:443', protocolBinding: 'GRPC', protocolVersion: '1.0' }] });
    expect(checkA2a(factsFor(a, { cardParse: parseAgentCard(grpc) })).facts).toContain('no JSON-RPC interface');
    expect(checkA2a(factsFor(a, { cardParse: null })).status).toBe('unknown');
  });
  it('classifies the registered agent_uri', () => {
    expect(checkUri(factsFor(a)).status).toBe('pass');
    expect(checkUri(factsFor(a, { agent: null })).status).toBe('unknown');
  });
});

describe('checkCredentials', () => {
  const a = makeAgent(10n, OWNER);
  const ev = (validTo: string): AccountEvidence => ({
    address: OWNER,
    accountIndex: 1n,
    accountThreshold: 1,
    isInitialAccount: false,
    credentials: [
      { index: 0, type: 'normal', credId: 'aa'.repeat(48), ipIdentity: 0, policy: { createdAt: '202501', validTo: '203001' }, revocationThreshold: 1, arData: [] },
      { index: 1, type: 'normal', credId: 'bb'.repeat(48), ipIdentity: 0, policy: { createdAt: '202501', validTo }, revocationThreshold: 1, arData: [] },
    ],
  });
  it('uses the earliest validTo', () => {
    expect(checkCredentials(factsFor(a, { credentials: ev('202812') }), opts)).toMatchObject({ status: 'pass', facts: ['owner credentials are valid through 2028-12 at least'] });
    expect(checkCredentials(factsFor(a, { credentials: ev('202611') }), opts)).toMatchObject({ status: 'warn', facts: ['an owner credential expires at the end of 2026-11'] });
    expect(checkCredentials(factsFor(a, { credentials: ev('202610') }), opts)).toMatchObject({ status: 'fail', facts: ['an owner credential expired at the end of 2026-10'] });
  });
  it('is unknown when unreadable or empty', () => {
    expect(checkCredentials(factsFor(a, { credentials: 'unavailable' }), opts).status).toBe('unknown');
    expect(checkCredentials(factsFor(a, { credentials: { ...ev('202812'), credentials: [] } }), opts).status).toBe('unknown');
  });
});

describe('runChecks and countChecks', () => {
  it('returns every check in order and counts statuses', () => {
    const a = makeAgent(11n, OWNER);
    const all = runChecks(factsFor(a), opts);
    expect(all.map((r) => r.id)).toEqual([...CHECK_IDS]);
    expect(all.map((r) => r.status)).toEqual(['pass', 'pass', 'n/a', 'pass', 'pass', 'pass', 'pass']);
    const counts = countChecks([all, runChecks(factsFor(a, { agent: null, verdict: null }), opts)]);
    expect(counts.badge_valid).toEqual({ pass: 1, warn: 0, fail: 0, unknown: 1, 'n/a': 0 });
    expect(counts.cis8_binding['n/a']).toBe(1);
  });
  it('keeps facts short', () => {
    const a = makeAgent(12n, OWNER);
    const long = { ...a.view, metadataHash: null };
    const r = checkBadge(factsFor(a, { verdict: evaluateBadge(12n, long, { ok: false, uri: a.uri, error: 'x'.repeat(500) }), hostedValid: false }));
    expect(r.facts.every((f) => f.length <= 160)).toBe(true);
  });
});
