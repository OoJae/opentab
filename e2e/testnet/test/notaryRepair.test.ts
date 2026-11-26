/**
 * The badge repair run's pure parts (src/notaryRepair): its arguments and endpoints, the hosting
 * URL and file of a repaired card, the checks of Notary's offer and answer, the facilitator's
 * answer to a placeholder-signed payment, the lost-payment rule, what a resumed run does (it never
 * pays twice for one repair), the indexer's count, the state between phases, and the record.
 * Nothing here talks to a chain or a service.
 */
import { contractAddress, testnetGenesis } from '@opentab/codec';
import { buildAgentCard, localBadge } from '@opentab/onboard';
import type { AgentView } from '@opentab/registry';
import { parseEvidenceBundle } from '@useopentab/cli/bundle';
import { describe, expect, it } from 'vitest';
import { ACCOUNTS } from '../src/config.js';
import {
  archivedStateName,
  cardFileFor,
  cardNameFor,
  checkRepair,
  draftCard,
  type ExactAccept,
  hostingUrl,
  type IndexedAgent,
  indexerMissing,
  lostPaymentNext,
  newRepairState,
  offerProblems,
  parseRepairArgs,
  paymentNonceAndExpiry,
  phaseOf,
  placeholderVerdict,
  REPAIR,
  type RepairAnswer,
  repairCounts,
  repairEndpoints,
  repairNext,
  repairRunIdFor,
  repairStateSchema,
  setAgentUriParameter,
  settledTransaction,
  sha256Hex,
  TESTNET_NETWORK,
} from '../src/notaryRepair/plan.js';
import { REPAIR_LABEL, repairBundle, repairMarkdown } from '../src/notaryRepair/record.js';
import { ciRecordSchema } from '../src/record.js';

const RUN = '2026-11-26-notary-repair-120000Z';
const HOST = 'https://app.useopentab.com/ci/cards/agent-1307-2026-11-26-120000Z.json';
const NOTARY_WALLET = '3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1';
const hash = (c: string): string => c.repeat(64);

const AGENT: AgentView = {
  tokenId: REPAIR.token,
  ownerAccount: ACCOUNTS.CI_OWNER,
  agentUri: 'https://ci.opentab.invalid/cards/probe.json',
  metadataHash: null,
  externalReference: null,
  agentWallet: ACCOUNTS.CI_WALLET,
  status: 'Active',
  registeredAt: 1n,
  revokedAt: null,
  revocationReason: null,
  onChainMetadata: [],
};

/** A card as Notary returns it: the draft with the badge block for 1307. */
function repaired(wallet: string = ACCOUNTS.CI_WALLET) {
  return buildAgentCard({
    name: 'opentab-ci-probe',
    description: 'OpenTab CI probe agent on testnet (CI ONLY).',
    publicBaseUrl: 'https://ci.opentab.invalid',
    agentWallet: wallet,
    skills: [],
    badge: localBadge({ tokenId: REPAIR.token, owner: ACCOUNTS.CI_OWNER, agentWallet: wallet }),
  });
}

function answer(patch: { card?: ReturnType<typeof repaired>; hostAt?: string; parameterHex?: string; sender?: string } = {}): RepairAnswer {
  const card = patch.card ?? repaired();
  return {
    token: '1307',
    before: { pass: false, failed: ['badge.present'], warnings: [] },
    after: { pass: true, failed: [], warnings: ['a2a.skills'] },
    changes: { notes: ['Concordium badge block set'], unfixable: [] },
    prose: 'edited',
    explanationsBy: 'llm',
    badgeSource: 'mcp',
    card: { sha256: card.sha256, size: card.bytes.length, utf8: new TextDecoder().decode(card.bytes), base64: Buffer.from(card.bytes).toString('base64') },
    hosting: { agentUri: patch.hostAt ?? HOST },
    setAgentUri: {
      contract: '<12802,0>',
      receiveName: 'CIS-8004.setAgentURI',
      sender: patch.sender ?? ACCOUNTS.CI_OWNER,
      amountMicroCcd: '0',
      parameterHex: patch.parameterHex ?? setAgentUriParameter(HOST, card.sha256),
      source: 'mcp',
    },
  };
}

describe('arguments and endpoints', () => {
  it('reads --execute, --new and --indexer-wait', () => {
    expect(parseRepairArgs([])).toEqual({ execute: false, fresh: false, indexerWaitMin: 45 });
    expect(parseRepairArgs(['--execute', '--new', '--indexer-wait', '90'])).toEqual({ execute: true, fresh: true, indexerWaitMin: 90 });
    for (const bad of [['--indexer-wait', '0'], ['--indexer-wait', '999'], ['--legs', 'x'], ['extra']]) expect(parseRepairArgs(bad), bad.join(' ')).toBeNull();
  });

  it('defaults to the hosted services and takes https overrides only', () => {
    expect(repairEndpoints({})).toEqual({ notary: 'https://notary.useopentab.com', cardBase: 'https://app.useopentab.com/ci/cards', indexer: 'https://index.useopentab.com', facilitator: 'https://pay.useopentab.com' });
    expect(repairEndpoints({ CI_CARD_BASE_URL: 'https://web.example/ci/cards/', NOTARY_URL: ' ' }).cardBase).toBe('https://web.example/ci/cards');
    expect(() => repairEndpoints({ NOTARY_URL: 'http://notary.example' })).toThrow(/NOTARY_URL/);
    expect(() => repairEndpoints({ INDEXER_URL: 'https://u:p@index.example' })).toThrow(/INDEXER_URL/);
  });
});

describe('where a repaired card lives', () => {
  it('names one file and one URL per run, as the web app serves them', () => {
    expect(repairRunIdFor(new Date('2026-11-26T12:00:00.123Z'))).toBe(RUN);
    expect(cardNameFor(1307n, RUN)).toBe('agent-1307-2026-11-26-120000Z');
    expect(hostingUrl({ cardBase: 'https://app.useopentab.com/ci/cards' }, 1307n, RUN)).toBe(HOST);
    expect(cardFileFor(1307n, RUN)).toBe('e2e/testnet/cards/agent-1307-2026-11-26-120000Z.json');
    // apps/web/server/ciCards.ts CI_CARD_NAME
    expect(/^agent-(0|[1-9][0-9]{0,19})-(\d{4}-\d{2}-\d{2})-(\d{6})Z$/.test(cardNameFor(1307n, RUN))).toBe(true);
    expect(() => cardNameFor(1307n, '2026-11-26-golden-path-120000Z')).toThrow(/not a repair run id/);
  });

  it('sends the owner’s draft: the onboarding card of a buyer, without a badge', () => {
    const d = draftCard();
    expect(d.sha256).toBe(draftCard().sha256);
    const exts = (d.card.capabilities.extensions ?? []).map((e) => e.uri);
    expect(exts).toContain('urn:ccd-tab:v1');
    expect(exts.some((u) => u.includes('concordium'))).toBe(false);
    expect(d.card.description).toMatch(/CI ONLY/);
  });
});

describe('Notary’s offer', () => {
  const accept: ExactAccept = {
    scheme: 'exact',
    network: TESTNET_NETWORK,
    asset: 'CCD',
    amount: '25000000',
    payTo: NOTARY_WALLET,
    extra: { sellerToken: '1495', feePayer: ACCOUNTS.SPONSOR },
  };
  const facts = { notaryWallet: NOTARY_WALLET, sponsors: [ACCOUNTS.SPONSOR] };

  it('accepts 25 CCD exact to Notary’s registry agentWallet, sponsored by a team sponsor', () => {
    expect(offerProblems(accept, facts)).toEqual([]);
  });

  it.each([
    ['another payee', { payTo: ACCOUNTS.CI_OWNER }, /payTo/],
    ['another price', { amount: '20000000' }, /amount/],
    ['another asset', { asset: 'EURR' }, /asset/],
    ['another network', { network: 'ccd:00' }, /network/],
    ['another seller token', { extra: { sellerToken: '1494', feePayer: ACCOUNTS.SPONSOR } }, /sellerToken/],
    ['a fee payer that is not ours', { extra: { sellerToken: '1495', feePayer: ACCOUNTS.CI_OWNER } }, /feePayer/],
  ])('refuses %s', (_name, patch, problem) => {
    expect(offerProblems({ ...accept, ...patch }, facts).join('; ')).toMatch(problem);
  });

  it('refuses when Notary has no registry wallet', () => {
    expect(offerProblems(accept, { ...facts, notaryWallet: null })).toEqual(['agent 1495 has no registry agentWallet']);
  });
});

describe('the facilitator’s answer to the placeholder-signed payment', () => {
  it('is ready only when the signature is all that failed', () => {
    expect(placeholderVerdict({ isValid: false, invalidReason: 'invalid_sender_signature' }).ready).toBe(true);
    expect(placeholderVerdict({ isValid: false, invalidReason: 'payto_not_agent_wallet', invalidMessage: 'payTo is not …' })).toEqual({ ready: false, note: 'the facilitator refused the payment: payto_not_agent_wallet (payTo is not …)' });
    expect(placeholderVerdict({ isValid: false, invalidReason: 'owner_budget_exceeded' }).ready).toBe(false);
    expect(placeholderVerdict({ isValid: true }).ready).toBe(false);
  });
});

describe('Notary’s answer, re-checked', () => {
  it('passes the exact bytes, hosting URL and setAgentURI parameter of a valid badge', () => {
    const card = repaired();
    const c = checkRepair(answer(), { hostAt: HOST, agent: AGENT });
    expect(c.sha256).toBe(card.sha256);
    expect(sha256Hex(c.bytes)).toBe(card.sha256);
    expect(c.parameterHex).toBe(setAgentUriParameter(HOST, card.sha256));
  });

  it.each([
    ['bytes that do not hash to the stated SHA-256', () => ({ ...answer(), card: { ...answer().card, sha256: hash('a') } }), /hash to/],
    ['another hosting URL', () => answer({ hostAt: 'https://elsewhere.example/c.json' }), /hosted at/],
    ['a parameter for another URL', () => answer({ parameterHex: setAgentUriParameter('https://elsewhere.example/c.json', repaired().sha256) }), /parameter/],
    ['another sender', () => answer({ sender: ACCOUNTS.CI_WALLET }), /sent by/],
    ['a badge for another wallet', () => answer({ card: repaired(ACCOUNTS.CI_PROBE2_WALLET), parameterHex: setAgentUriParameter(HOST, repaired(ACCOUNTS.CI_PROBE2_WALLET).sha256) }), /does not recompute valid/],
    ['another agent', () => ({ ...answer(), token: '1308' }), /agent 1308/],
  ])('refuses %s', (_name, make, problem) => {
    expect(() => checkRepair(make(), { hostAt: HOST, agent: AGENT })).toThrow(problem);
  });
});

describe('a payment whose answer was lost', () => {
  it('reads the nonce and expiry the signed transaction carries', () => {
    expect(paymentNonceAndExpiry({ payload: { signedTransaction: { header: { nonce: 41, expiry: '1795000000' } } } })).toEqual({ nonce: 41n, expiry: 1_795_000_000n });
    expect(paymentNonceAndExpiry({ payload: { signedTransaction: { header: { nonce: -1, expiry: 1 } } } })).toBeNull();
    expect(paymentNonceAndExpiry({})).toBeNull();
  });

  it('reads the settled transaction from PAYMENT-RESPONSE, and nothing else', () => {
    const header = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64');
    expect(settledTransaction(header({ success: true, transaction: hash('a'), network: TESTNET_NETWORK }))).toBe(hash('a'));
    expect(settledTransaction(header({ success: false, transaction: hash('a'), errorReason: 'settlement_unavailable' }))).toBeNull();
    expect(settledTransaction(header({ success: true, transaction: 'A'.repeat(64) }))).toBeNull();
    expect(settledTransaction(header({ success: true }))).toBeNull();
    expect(settledTransaction('not base64 json')).toBeNull();
    expect(settledTransaction('A'.repeat(16_385))).toBeNull();
    expect(settledTransaction(null)).toBeNull();
  });

  const sent = { nonce: 41n, expiry: 1_795_000_000n };
  const unknown = { recovered: null, answerKept: false, sent, nextNonce: 41n, nowSec: 1_795_000_001n };

  it('keeps a payment the facilitator names as settled, and never pays it again', () => {
    expect(lostPaymentNext({ ...unknown, recovered: hash('a') })).toEqual({ kind: 'settled', txHash: hash('a') });
    expect(lostPaymentNext({ ...unknown, recovered: hash('a'), answerKept: true })).toEqual({ kind: 'settled', txHash: hash('a') });
  });

  it('pays again only when no answer was kept and the transaction can never execute', () => {
    expect(lostPaymentNext(unknown)).toEqual({ kind: 'repay' });
    const stops: [string, Parameters<typeof lostPaymentNext>[0], RegExp][] = [
      ['Notary answered it', { ...unknown, answerKept: true }, /Notary answered the earlier payment.*will not pay again/],
      ['its nonce and expiry cannot be read', { ...unknown, sent: null }, /no readable nonce/],
      ['its nonce was used', { ...unknown, nextNonce: 42n }, /nonce 41 was used/],
      ['it can still execute', { ...unknown, nowSec: sent.expiry }, /can execute until 2026-/],
    ];
    for (const [name, o, reason] of stops) {
      const next = lostPaymentNext(o);
      expect(next.kind, name).toBe('stop');
      expect(next.kind === 'stop' ? next.reason : '', name).toMatch(reason);
    }
  });
});

describe('what a resumed run does in the repair phase', () => {
  const fresh = newRepairState({ runId: RUN, startedAt: new Date('2026-11-26T12:00:00Z'), hostAt: HOST, countsBefore: { paid: 0n, done: 0n } });
  const signed = { paymentId: 'pay_0123456789abcdef', payload: {}, requirements: {} };
  const settled = { ...fresh, payment: { ...signed, txHash: hash('a') } };

  it('pays only when nothing was paid', () => {
    expect(repairNext(fresh)).toEqual({ kind: 'pay' });
    expect(repairNext({ ...fresh, payment: { ...signed, txHash: null } })).toEqual({ kind: 'settle' });
  });

  it('resumes a settled payment from Notary’s kept answer without paying again', () => {
    // A check or node read failed after the answer was read (measurePayment, the schema, checkRepair, the card write).
    expect(repairNext({ ...settled, answer: '{"token":"1307"}' })).toEqual({ kind: 'keep', txHash: hash('a'), answer: '{"token":"1307"}' });
  });

  it('stops, without paying, on a settled payment whose answer was not kept', () => {
    // The hash came from the catch path's recovery, from a resumed run's settlement, from
    // PAYMENT-RESPONSE before the body was read, or the process was killed in between: all the same state.
    const next = repairNext(settled);
    expect(next.kind).toBe('stop');
    expect(next.kind === 'stop' ? next.reason : '').toMatch(new RegExp(`payment ${hash('a')} settled.*will not pay again; --new buys another repair \\(another 25 CCD\\)`));
    // It stays stopped on every later --execute: nothing in the state changes.
    expect(repairNext(settled)).toEqual(next);
    expect(repairNext({ ...fresh, answer: '{}' }).kind).toBe('stop');
  });

  it('is done with the repair phase once the repair is kept', () => {
    const c = repaired();
    const r = { sha256: c.sha256, size: c.bytes.length, parameterHex: setAgentUriParameter(HOST, c.sha256), before: answer().before, after: answer().after, notes: [], unfixable: [], prose: 'edited', explanationsBy: 'llm', badgeSource: 'mcp', paramSource: 'mcp', sender: ACCOUNTS.CI_OWNER };
    expect(repairNext({ ...settled, answer: '{}', repair: r })).toEqual({ kind: 'repaired' });
  });

  it('reads a state written before answers were kept, and bounds the answer', () => {
    const { answer: _kept, ...older } = JSON.parse(JSON.stringify(settled)) as Record<string, unknown>;
    expect(repairStateSchema.parse(older).answer).toBeNull();
    expect(() => repairStateSchema.parse({ ...settled, answer: 'x'.repeat(1_048_577) })).toThrow();
  });

  it('moves a replaced state aside under its run id', () => {
    expect(archivedStateName(1307n, RUN)).toBe(`agent-1307-${RUN}.json`);
  });
});

describe('the indexer’s count', () => {
  const agent = (patch: Partial<IndexedAgent> = {}): IndexedAgent => ({
    uri: HOST,
    badge: { valid: true, source: 'local', checkedAt: '2026-11-26T13:00:00.000Z', reasons: [] },
    history: [
      { kind: 'registered', txHash: hash('1'), blockHeight: '10' },
      { kind: 'uriChanged', txHash: hash('2'), blockHeight: '99' },
    ],
    ...patch,
  });
  const base = { counts: { paid: 1n, done: 1n }, before: { paid: 0n, done: 0n }, pinTx: hash('2'), pinTimeMs: Date.parse('2026-11-26T12:30:00Z'), hostAt: HOST };

  it('is counted once the badge was checked valid after the pin and both counts rose', () => {
    expect(repairCounts({ ours: { notaryPaidRepairs: '1', notaryRepairs: '1' } })).toEqual({ paid: 1n, done: 1n });
    expect(indexerMissing({ ...base, agent: agent() })).toEqual([]);
  });

  it('says what is still missing', () => {
    expect(indexerMissing({ ...base, agent: agent({ history: [] }) })).toContain('the indexer has not seen the setAgentURI yet');
    expect(indexerMissing({ ...base, agent: agent({ badge: { valid: true, source: 'local', checkedAt: '2026-11-26T12:00:00.000Z', reasons: [] } }) })).toContain('the indexer has not checked the badge since the pin');
    expect(indexerMissing({ ...base, agent: agent({ badge: { valid: false, source: 'local', checkedAt: '2026-11-26T13:00:00.000Z', reasons: ['card not fetched'] } }) })).toContain("the indexer's local badge check says not valid: card not fetched");
    expect(indexerMissing({ ...base, agent: agent(), counts: { paid: 1n, done: 0n } })).toEqual(['notaryRepairs is 0 (was 0)']);
  });
});

describe('the state between phases', () => {
  it('starts in the repair phase and moves through hosting and pinning to done', () => {
    const s = newRepairState({ runId: RUN, startedAt: new Date('2026-11-26T12:00:00Z'), hostAt: HOST, countsBefore: { paid: 0n, done: 0n } });
    expect(repairStateSchema.parse(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(phaseOf(s)).toBe('repair');
    const c = repaired();
    const r = { sha256: c.sha256, size: c.bytes.length, parameterHex: setAgentUriParameter(HOST, c.sha256), before: answer().before, after: answer().after, notes: [], unfixable: [], prose: 'edited', explanationsBy: 'llm', badgeSource: 'mcp', paramSource: 'mcp', sender: ACCOUNTS.CI_OWNER };
    expect(phaseOf({ ...s, repair: r })).toBe('host');
    expect(phaseOf({ ...s, repair: r, setAgentUri: { txHash: hash('b') } })).toBe('pin');
    expect(phaseOf({ ...s, repair: r, setAgentUri: { txHash: hash('b') }, done: true })).toBe('done');
    expect(() => repairStateSchema.parse({ ...s, extra: 1 })).toThrow();
  });
});

describe('the record', () => {
  const state = { ...newRepairState({ runId: RUN, startedAt: new Date('2026-11-26T12:00:00Z'), hostAt: HOST, countsBefore: { paid: 0n, done: 0n } }), payment: { paymentId: 'pay_0123456789abcdef', payload: {}, requirements: {}, txHash: hash('a') } };
  const txs = [
    { hash: hash('a'), kind: 'exactPayment' as const, what: 'payment', energy: 600n, feeMicroCcd: 4_600_000n, feePayer: 'SPONSOR', expect: { sender: ACCOUNTS.CI_WALLET, amountMicroCcd: '25000000', payeeAgent: '1495' } },
    { hash: hash('b'), kind: 'setAgentURI' as const, what: 'pin', energy: 1500n, feeMicroCcd: 3_000_000n, feePayer: 'CI_OWNER', expect: { sender: ACCOUNTS.CI_OWNER, agentToken: '1307', agentUri: HOST, metadataHash: hash('c'), badgeValid: true } },
  ];

  it('is a CI-labelled opentab-evidence/v1 bundle the verify kit reads, with the repair expectations', () => {
    const b = repairBundle({ runId: RUN, genesis: testnetGenesis(), bureau: contractAddress(13064n, 0n), generatedAt: '2026-11-26T12:30:00.000Z', txs, sent: [], partial: null });
    const parsed = parseEvidenceBundle(new TextEncoder().encode(JSON.stringify(b)));
    expect(parsed.run).toMatchObject({ id: RUN, ci: true, label: REPAIR_LABEL });
    expect(parsed.transactions.map((t) => [t.kind, t.expect])).toEqual(txs.map((t) => [t.kind, t.expect]));
  });

  it('keeps every hash of a run that paused or stopped, marked partial', () => {
    const sent = [{ hash: hash('a'), kind: 'exactPayment' as const, sender: 'CI_WALLET' as const, what: 'payment' }];
    const b = repairBundle({ runId: RUN, genesis: testnetGenesis(), bureau: contractAddress(13064n, 0n), generatedAt: 'now', txs: [], sent, partial: { stoppedIn: 'hosting', reason: 'waiting for the card to be hosted' } });
    expect(b.run.partial).toEqual({ stoppedIn: 'hosting', reason: 'waiting for the card to be hosted' });
    expect(b.run.label).toMatch(/^PARTIAL \(stopped in hosting\)/);
    expect(b.transactions.map((t) => t.hash)).toEqual([hash('a')]);
    const md = repairMarkdown({ runId: RUN, state, notaryWallet: NOTARY_WALLET, txs: [], checks: { served: null, localBadge: null, hostedBadge: null, indexer: null }, partial: { stoppedIn: 'hosting', reason: 'waiting', sent } });
    expect(md).toMatch(/^# 2026-11-26-notary-repair-120000Z: CI badge repair on testnet \(PARTIAL RECORD\)/);
    expect(md).toContain('### Sent, outcome not recorded');
    expect(md).toContain('never pays for this repair again');
    expect(md).toContain(`verify demo --bundle "$PWD/e2e/runs/${RUN}-partial.json"`);
  });

  it('says what the run checked', () => {
    const md = repairMarkdown({
      runId: RUN,
      state: { ...state, setAgentUri: { txHash: hash('b') } },
      notaryWallet: NOTARY_WALLET,
      txs,
      checks: { served: 'served', localBadge: 'valid', hostedBadge: 'badge_valid true', indexer: { paid: ['0', '1'], done: ['0', '1'], badge: 'valid' } },
    });
    expect(md).toContain('CI-labelled');
    expect(md).toContain('notaryPaidRepairs 0 → 1, notaryRepairs 0 → 1');
    expect(md).not.toMatch(/PARTIAL/);
  });
});

describe('the CI record keeps the buyer’s card', () => {
  it('accepts a buyerCard and refuses a file outside e2e/testnet/cards', () => {
    const base = { format: 'opentab-ci-deployment/v1', network: 'testnet', bureau: '<13064,0>', updatedAt: 'x', script: 's', note: 'n', sellers: [], line: null };
    const card = { tokenId: '1307', file: cardFileFor(1307n, RUN), agentUri: HOST, sha256: hash('c'), repairRun: RUN, payment: { hash: hash('a'), explorer: 'https://ccdexplorer.io/testnet/transaction/x' }, setAgentUri: null };
    expect(ciRecordSchema.parse({ ...base, buyerCard: card }).buyerCard?.file).toBe(card.file);
    expect(() => ciRecordSchema.parse({ ...base, buyerCard: { ...card, file: 'infra/cards/x.json' } })).toThrow();
  });
});
