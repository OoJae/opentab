/**
 * The expectations of a paid badge repair's record (e2e/testnet/notary-repair.ts): the exact payment
 * pays the seller agent's registry agentWallet (`expect.payeeAgent`), setAgentURI pins the expected
 * agent, URI and card hash (`agentToken`, `agentUri`, `metadataHash`), and the badge it pinned
 * recomputes valid (`badgeValid`) from the agent at the block and the card its host serves.
 */
import { accountAddressFromBase58, type AgentView, encodeCis8004Event, fromHex, TESTNET_CIS8004, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { buildAgentCard, type CardFetcher, localBadge } from '@opentab/onboard';
import { describe, expect, it } from 'vitest';
import { parseEvidenceBundle } from '../src/bundle.js';
import { runCli } from '../src/cli.js';
import type { CommandEnv } from '../src/commands/env.js';
import type { cliConfig } from '../src/config.js';
import type { CliIo } from '../src/io.js';
import type { Report } from '../src/report.js';
import { DEADLINE_GRACE_MS } from '../src/verify/deadline.js';
import type { TxRecord, VerifyChain } from '../src/verify/chain.js';
import type { VerifyContext } from '../src/verify/common.js';
import { verifyTxWith } from '../src/verify/expectRules.js';
import { nodePinnedBadge, type PinnedCardFetch } from '../src/verify/pinnedBadge.js';
import { verifyTx } from '../src/verify/tx.js';
import { account, blockHash, makeWorld, txHash } from './world.js';

const CCD = 1_000_000n;
const AGENT = 1307n;
const AGENT_OWNER = account('ci owner');
const AGENT_WALLET = account('ci wallet');
const NOTARY = 1495n;
const NOTARY_WALLET = account('notary wallet');
const URI = 'https://app.example/ci/cards/agent-1307.json';
const CARD = buildAgentCard({
  name: 'opentab-ci-probe',
  description: 'A CI probe agent.',
  publicBaseUrl: 'https://ci.example',
  agentWallet: AGENT_WALLET,
  skills: [],
  badge: localBadge({ tokenId: AGENT, owner: AGENT_OWNER, agentWallet: AGENT_WALLET }),
});
const PAY = txHash('repair payment');
const PIN = txHash('setAgentURI');

function failed(r: Report): string[] {
  return [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...r.children.flatMap(failed)];
}

function tx(hash: string, height: number, patch: Partial<TxRecord>): TxRecord {
  return {
    hash,
    blockHash: blockHash(height),
    blockHeight: BigInt(height),
    parentBlock: blockHash(height - 1),
    blockTime: 1_795_000_000_000n + BigInt(height) * 1000n,
    type: 'update',
    sender: AGENT_OWNER,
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

function agentView(token: bigint, owner: string, wallet: string | null, uri: string | null, hash: string | null): AgentView {
  return {
    tokenId: token,
    ownerAccount: accountAddressFromBase58(owner),
    agentUri: uri,
    metadataHash: hash === null ? null : fromHex(hash, 32),
    externalReference: null,
    agentWallet: wallet === null ? null : accountAddressFromBase58(wallet),
    status: 'Active',
    registeredAt: 1n,
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  };
}

/** The world's chain with the repair payment (block 90) and the setAgentURI (block 95). */
function repairWorld(o: { pinHash?: string; pinToken?: bigint; payTo?: string } = {}) {
  const w = makeWorld();
  w.chain.setTx(tx(PAY, 90, { type: 'transfer', sender: AGENT_WALLET, sponsor: account('sponsor'), accountTransfer: { to: o.payTo ?? NOTARY_WALLET, amount: 25n * CCD } }));
  const event = encodeCis8004Event({ type: 'URIUpdated', tokenId: o.pinToken ?? AGENT, agentUri: URI, metadataHash: fromHex(o.pinHash ?? CARD.sha256, 32), updatedAt: 1n });
  w.chain.setTx(tx(PIN, 95, { calls: [{ contract: TESTNET_CIS8004, receiveName: 'CIS-8004.setAgentURI', amount: 0n, parameter: new Uint8Array(), events: [event] }] }));
  w.chain.agents.set(`${NOTARY}:${blockHash(89)}`, agentView(NOTARY, account('notary owner'), NOTARY_WALLET, 'https://notary.example/card.json', null));
  w.chain.agents.set(`${AGENT}:${blockHash(95)}`, agentView(AGENT, AGENT_OWNER, AGENT_WALLET, URI, o.pinHash ?? CARD.sha256));
  return w;
}

const serving =
  (body: Uint8Array): PinnedCardFetch =>
  async () => ({ ok: true, body });

const PIN_EXPECT = { sender: AGENT_OWNER, agentToken: AGENT.toString(), agentUri: URI, metadataHash: CARD.sha256 };

describe('the repair payment pays the seller agent’s registry agentWallet', () => {
  it('passes a transfer to the agentWallet of the agent at the block before', async () => {
    const w = repairWorld();
    const r = await verifyTx(w.ctx, PAY, { kind: 'exactPayment', expect: { sender: AGENT_WALLET, amountMicroCcd: (25n * CCD).toString(), payeeAgent: NOTARY.toString() } });
    expect(failed(r)).toEqual([]);
    expect(r.facts['payee agent']).toBe('1495');
    expect(r.facts['its registry agentWallet at the block before']).toBe(NOTARY_WALLET);
  });

  it('fails a transfer to another account', async () => {
    const w = repairWorld({ payTo: account('someone else') });
    const r = await verifyTx(w.ctx, PAY, { kind: 'exactPayment', expect: { payeeAgent: NOTARY.toString() } });
    expect(failed(r)).toEqual(["pays agent 1495's registry agentWallet"]);
  });

  it('fails when the agent has no wallet or does not exist at the block before', async () => {
    const w = repairWorld();
    w.chain.agents.set(`${NOTARY}:${blockHash(89)}`, null);
    expect(failed(await verifyTx(w.ctx, PAY, { kind: 'exactPayment', expect: { payeeAgent: NOTARY.toString() } }))).toEqual(["pays agent 1495's registry agentWallet"]);
    w.chain.agents.set(`${NOTARY}:${blockHash(89)}`, agentView(NOTARY, account('notary owner'), null, null, null));
    expect(failed(await verifyTx(w.ctx, PAY, { kind: 'exactPayment', expect: { payeeAgent: NOTARY.toString() } }))).toEqual(["pays agent 1495's registry agentWallet"]);
  });

  it('fails a transaction that is not a transfer, and a chain that reads no registry', async () => {
    const w = repairWorld();
    expect(failed(await verifyTx(w.ctx, PIN, { kind: 'setAgentURI', expect: { payeeAgent: NOTARY.toString() } }))).toEqual(['is a CCD transfer to an account']);
    // The same chain without `registryAgent`.
    const blind: VerifyChain = { genesis: () => w.chain.genesis(), transaction: (h) => w.chain.transaction(h), instanceBalance: (c, b) => w.chain.instanceBalance(c, b), bureauView: (e, p, b) => w.chain.bureauView(e, p, b) };
    const r = await verifyTx({ ...w.ctx, chain: blind }, PAY, { kind: 'exactPayment', expect: { payeeAgent: NOTARY.toString() } });
    expect(failed(r)).toEqual(["agent 1495's registry wallet can be read"]);
  });
});

describe('setAgentURI pins the expected agent, URI and card hash', () => {
  it('passes the pin the record names', async () => {
    const w = repairWorld();
    const r = await verifyTx(w.ctx, PIN, { kind: 'setAgentURI', expect: PIN_EXPECT });
    expect(failed(r)).toEqual([]);
    expect(r.facts['agent_uri']).toBe(URI);
  });

  it.each([
    ['another hash', { metadataHash: 'ab'.repeat(32) }, ['pins the expected card hash']],
    ['another URI', { agentUri: 'https://elsewhere.example/card.json' }, ['pins the expected agent_uri']],
    ['another agent', { agentToken: '1308' }, ['pins the expected agent']],
  ])('fails a record that names %s', async (_name, patch, checks) => {
    const w = repairWorld();
    expect(failed(await verifyTx(w.ctx, PIN, { kind: 'setAgentURI', expect: { ...PIN_EXPECT, ...patch } }))).toEqual(checks);
  });
});

describe('the badge setAgentURI pinned', () => {
  const ctxWith = (w: ReturnType<typeof repairWorld>, fetchCard: PinnedCardFetch): VerifyContext => ({ ...w.ctx, badges: nodePinnedBadge(w.chain, fetchCard) });

  it('passes when the host serves the pinned bytes and their badge names the agent’s owner and wallet', async () => {
    const w = repairWorld();
    const r = await verifyTx(ctxWith(w, serving(CARD.bytes)), PIN, { kind: 'setAgentURI', expect: { ...PIN_EXPECT, badgeValid: true } });
    expect(failed(r)).toEqual([]);
    expect(r.facts['badge verdict']).toMatch(/^valid \(recomputed locally/);
  });

  it('fails when the host serves other bytes, nothing, or a card for another wallet', async () => {
    const w = repairWorld();
    const other = buildAgentCard({
      name: 'opentab-ci-probe',
      description: 'A CI probe agent.',
      publicBaseUrl: 'https://ci.example',
      agentWallet: account('another wallet'),
      skills: [],
      badge: localBadge({ tokenId: AGENT, owner: AGENT_OWNER, agentWallet: account('another wallet') }),
    });
    for (const fetchCard of [serving(other.bytes), (async () => ({ ok: false, error: 'HTTP 404' })) satisfies PinnedCardFetch]) {
      const r = await verifyTx(ctxWith(w, fetchCard), PIN, { kind: 'setAgentURI', expect: { badgeValid: true } });
      expect(failed(r)).toEqual(['the pinned badge is valid']);
    }
    // The right bytes under a hash the chain does not hold.
    const w2 = repairWorld({ pinHash: other.sha256 });
    const r2 = await verifyTx(ctxWith(w2, serving(other.bytes)), PIN, { kind: 'setAgentURI', expect: { badgeValid: true } });
    expect(failed(r2)).toEqual(['the pinned badge is valid']);
    expect(r2.checks.find((c) => c.name === 'the pinned badge is valid')?.detail).toMatch(/agentWallet differs/);
  });

  it('fails when the agent at the end of the block names another pin', async () => {
    const w = repairWorld();
    w.chain.agents.set(`${AGENT}:${blockHash(95)}`, agentView(AGENT, AGENT_OWNER, AGENT_WALLET, 'https://later.example/card.json', CARD.sha256));
    const r = await verifyTx(ctxWith(w, serving(CARD.bytes)), PIN, { kind: 'setAgentURI', expect: { badgeValid: true } });
    expect(failed(r)).toEqual(['the pinned badge is valid']);
  });

  it('is unchecked, and so fails, in a verifier without a badge check', async () => {
    const w = repairWorld();
    const r = await verifyTxWith(w.ctx, PIN, { kind: 'setAgentURI', expect: { badgeValid: true } }, async () => {}, () => 'setAgentURI');
    expect(failed(r)).toEqual(['the pinned badge is valid']);
    expect(r.checks.find((c) => !c.ok)?.detail).toMatch(/not checked/);
  });
});

describe('the bundle schema', () => {
  const bundle = (expect: Record<string, unknown>): Uint8Array =>
    new TextEncoder().encode(
      JSON.stringify({
        format: 'opentab-evidence/v1',
        network: 'testnet',
        genesis: TESTNET_GENESIS_HEX,
        bureau: '<13064,0>',
        generatedAt: '2026-11-26T00:00:00.000Z',
        run: { id: 'r', ci: true },
        transactions: [{ hash: PIN, kind: 'setAgentURI', expect }],
        lines: [],
        tabs: [],
        receipts: [],
      }),
    );

  it('reads the repair expectations', () => {
    const b = parseEvidenceBundle(bundle({ ...PIN_EXPECT, badgeValid: true, payeeAgent: '1495' }));
    expect(b.transactions[0]?.expect).toMatchObject({ agentToken: '1307', metadataHash: CARD.sha256, badgeValid: true, payeeAgent: '1495' });
  });

  it('refuses a malformed hash or token', () => {
    expect(() => parseEvidenceBundle(bundle({ metadataHash: 'XY' }))).toThrow(/metadataHash/);
    expect(() => parseEvidenceBundle(bundle({ payeeAgent: '-1' }))).toThrow(/payeeAgent/);
  });
});

describe('verify demo: the pinned badge’s card is fetched within the command’s deadline', () => {
  const bundleText = JSON.stringify({
    format: 'opentab-evidence/v1',
    network: 'testnet',
    genesis: TESTNET_GENESIS_HEX,
    bureau: '<13064,0>',
    generatedAt: '2026-11-26T00:00:00.000Z',
    run: { id: 'r', ci: true },
    transactions: [{ hash: PIN, kind: 'setAgentURI', expect: { ...PIN_EXPECT, badgeValid: true } }],
    lines: [],
    tabs: [],
    receipts: [],
  });

  /** runCli over the repair world's chain with `cards` as the card host; records the deadline each card fetcher got. */
  function run(cards: CardFetcher['fetch'], timeoutS: string) {
    const w = repairWorld();
    const out: string[] = [];
    const deadlines: (number | undefined)[] = [];
    let startedAt: number | undefined;
    const io: CliIo = {
      stdout: (t) => void out.push(t),
      stderr: (t) => void out.push(t),
      env: {},
      readFile: async () => new TextEncoder().encode(bundleText),
      writeFile: async () => undefined,
      fetch: (async () => new Response('', { status: 599 })) as typeof fetch,
      now: () => {
        const t = Date.now();
        startedAt ??= t;
        return t;
      },
      prompt: async () => '',
    };
    const makeEnv = (cio: CliIo, config: ReturnType<typeof cliConfig>): CommandEnv => ({
      io: cio,
      config: { ...config, anchorAccount: w.ctx.anchorAccount, drpAnchorAccounts: [w.ctx.anchorAccount] },
      verifyChain: async () => w.chain,
      agentRegistry: async () => {
        throw new Error('not used');
      },
      indexer: () => null,
      onboardChain: async () => {
        throw new Error('not used');
      },
      mcp: async () => null,
      settler: () => ({ settle: async () => null }),
      cardFetcher: (o) => {
        deadlines.push(o?.deadlineAt);
        return { fetch: cards };
      },
      close: async () => undefined,
    });
    const code = runCli(['verify', 'demo', '--bundle', 'bundle.json', '--json', '--timeout', timeoutS], io, makeEnv);
    return { code, out, deadlines, startedAt: () => startedAt ?? 0 };
  }

  it('hands the deadline to the card fetch', async () => {
    const r = run(async () => ({ ok: true, body: CARD.bytes }), '60');
    expect(await r.code).toBe(0);
    expect(r.deadlines).toEqual([r.startedAt() + 60_000]);
  });

  it('reports the item not checked by the deadline plus the grace when the card host never answers', async () => {
    const r = run(() => new Promise(() => undefined), '1');
    expect(await r.code).toBe(1);
    expect(Date.now() - r.startedAt()).toBeLessThan(1_000 + DEADLINE_GRACE_MS + 500);
    const report = JSON.parse(r.out.join('')) as Report;
    expect(report.children.map((c) => c.checks[0]?.detail)).toEqual(['not checked: still running at the 1 s limit, abandoned']);
    expect(report.facts['not checked in time']).toBe('1 of 1');
  });

  it('reports the item not checked, not an invalid badge, when the deadline cut the card fetch', async () => {
    let asked: string | undefined;
    const r = run(async (uri) => ((asked = uri), { ok: false, error: 'no answer within 0.9 s; out of time after 1 attempt in 1.0 s', outOfTime: true }), '60');
    expect(await r.code).toBe(1);
    const report = JSON.parse(r.out.join('')) as Report;
    expect(report.children.map((c) => c.checks.find((k) => !k.ok)?.detail)).toEqual([`not checked: card at ${asked}: no answer within 0.9 s; out of time after 1 attempt in 1.0 s`]);
    expect(report.facts['not checked in time']).toBe('1 of 1');
    // An answer from the host (a 404) still decides the badge: invalid, a failed check.
    const gone = run(async () => ({ ok: false, error: 'HTTP 404' }), '60');
    expect(await gone.code).toBe(1);
    const goneReport = JSON.parse(gone.out.join('')) as Report;
    expect(goneReport.facts['not checked in time']).toBeUndefined();
    expect(goneReport.children[0]?.checks.find((k) => k.name === 'the pinned badge is valid')).toMatchObject({ ok: false });
  });
});
