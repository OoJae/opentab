/**
 * The optional legs' pure parts: their accounts, agents, lines and seller policy, the CI record that
 * keeps them, the close-withholding fetch of the cap step, the local Bureau's environment, the DRP-1
 * case, the bundle expectations and the Markdown sections.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accountAddressFromBase58,
  bytesEqual,
  ed25519KeyId,
  fromHex,
  type LineView,
  sessionKeyHash,
  toHex,
  utf8,
} from '@opentab/codec';
import { parseCase } from '@opentab/drp';
import { priceScheduleHash } from '@opentab/onboard';
import { parseEvidenceBundle } from '@useopentab/cli/bundle';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNTS,
  CAP_LINE_TERMS,
  CAP_PRICE,
  CAP_PRICES,
  CAP_TAB,
  CCD,
  FLAGGED_REJECT_CODE,
  LINE_TERMS,
  OWNER2_LINE_TERMS,
  PROBE2,
  PROBE3,
  SELLER3,
  SELLERS,
} from '../src/config.js';
import { evidenceBundle, runIdFor } from '../src/evidence.js';
import { bureauEnv, drpCase, drpVerifyCommand } from '../src/legs.js';
import { ciRecordSchema, emptyCiRecord, type ExtraLineRecord, mergeBySlug, mergeExtraLine, type SellerRecord } from '../src/record.js';
import { legsMarkdown } from '../src/run.js';
import { isCloseRequest, withholdingFetch } from '../src/services.js';
import { capSellerPolicy, ciSellerPolicy, type LineSpec, lineMessagesFor, lineUsableFor, pricesFor, sellerPolicyFor } from '../src/setup.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const NOW = 1_795_000_000_000n;
const KEY = 'ab'.repeat(32);

describe('the optional legs’ accounts and terms', () => {
  it('are team accounts distinct from each other and from the default path’s', () => {
    const extra = [ACCOUNTS.CI_OWNER2, ACCOUNTS.CI_PROBE2_WALLET, ACCOUNTS.CI_PROBE3_WALLET, ACCOUNTS.CI_SELLER3_WALLET];
    expect(new Set(Object.values(ACCOUNTS)).size).toBe(Object.values(ACCOUNTS).length);
    for (const a of extra) expect(() => accountAddressFromBase58(a)).not.toThrow();
    expect(PROBE2).toMatchObject({ owner: 'CI_OWNER', wallet: 'CI_PROBE2_WALLET' });
    expect(PROBE3).toMatchObject({ owner: 'CI_OWNER2', wallet: 'CI_PROBE3_WALLET' });
    expect(SELLER3).toMatchObject({ owner: 'CI_SELLER_OWNER', wallet: 'CI_SELLER3_WALLET' });
    for (const def of [PROBE2, PROBE3, SELLER3]) expect(def.agentUri.startsWith('https://ci.opentab.invalid/')).toBe(true);
  });

  it('size the cap tabs to the contract’s min_step and keep CI_OWNER within the T0 base cap', () => {
    expect(CAP_TAB.limit).toBe(100n * CCD);
    expect(BigInt(CAP_TAB.calls) * CAP_PRICE).toBe(CAP_TAB.limit);
    expect(CAP_LINE_TERMS.perSellerMax).toBeGreaterThanOrEqual(CAP_TAB.limit);
    // Line 0 and the cap line are both CI_OWNER's (T0 base cap 500 CCD at k = 0).
    expect(LINE_TERMS.lineLimit + CAP_LINE_TERMS.lineLimit).toBeLessThanOrEqual(500n * CCD);
    expect(OWNER2_LINE_TERMS.lineLimit).toBeLessThanOrEqual(500n * CCD);
    expect(FLAGGED_REJECT_CODE).toBe(-7316);
  });

  it('register seller 3 with a 100 CCD policy hashing its own price table, and the others unchanged', () => {
    const p = capSellerPolicy();
    expect(p.maxTabLimit).toBe(100n * CCD);
    expect(toHex(p.priceScheduleHash)).toBe(priceScheduleHash(CAP_PRICES));
    expect(sellerPolicyFor(SELLER3)).toEqual(p);
    for (const def of SELLERS) {
      expect(sellerPolicyFor(def)).toEqual(ciSellerPolicy());
      expect(pricesFor(def)).toEqual({ 'GET /v1/*': '1000' });
    }
    expect(pricesFor(SELLER3)).toEqual(CAP_PRICES);
  });
});

describe('extra CI lines', () => {
  const spec: LineSpec = { buyerToken: 1400n, owner: 'CI_OWNER2', sessionPublicKey: KEY, terms: OWNER2_LINE_TERMS };

  function line(over: Partial<LineView> = {}): LineView {
    return {
      buyerToken: 1400n,
      owner: accountAddressFromBase58(ACCOUNTS.CI_OWNER2),
      buyerWallet: accountAddressFromBase58(ACCOUNTS.CI_PROBE3_WALLET),
      sessionKey: ed25519KeyId(fromHex(KEY, 32)),
      tier: 0,
      standingKey: { kind: 'account', account: accountAddressFromBase58(ACCOUNTS.CI_OWNER2) },
      lineLimit: OWNER2_LINE_TERMS.lineLimit,
      perSellerMax: OWNER2_LINE_TERMS.perSellerMax,
      maxCycleMs: OWNER2_LINE_TERMS.maxCycleMs,
      validUntil: NOW + 7n * 86_400_000n,
      openTotal: 0n,
      ci: true,
      status: 'Active',
      steppedBy: [],
      openTabs: [],
      termsHash: new Uint8Array(32),
      openedAt: NOW,
      ...over,
    };
  }

  it('open on terms for their own agent, owner and key', () => {
    const { terms, attestation } = lineMessagesFor(spec, NOW, 9n);
    expect(terms.buyerToken).toBe(1400n);
    expect(bytesEqual(terms.owner, accountAddressFromBase58(ACCOUNTS.CI_OWNER2))).toBe(true);
    expect(bytesEqual(terms.sessionKeyHash, sessionKeyHash(ed25519KeyId(fromHex(KEY, 32))))).toBe(true);
    expect(bytesEqual(attestation.owner, terms.owner)).toBe(true);
    expect(attestation.tier).toBe(0);
    expect(bytesEqual(attestation.vraTx, new Uint8Array(32))).toBe(true);
  });

  it('are reused only while Active, CI, on the same agent, owner, key and limits, with time to spare', () => {
    expect(lineUsableFor(line(), spec, NOW)).toBe(true);
    expect(lineUsableFor(null, spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ ci: false }), spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ status: 'Closed' }), spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ buyerToken: 1307n }), spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ owner: accountAddressFromBase58(ACCOUNTS.CI_OWNER) }), spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ sessionKey: ed25519KeyId(new Uint8Array(32).fill(1)) }), spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ lineLimit: CAP_LINE_TERMS.lineLimit }), spec, NOW)).toBe(false);
    expect(lineUsableFor(line({ validUntil: NOW + spec.terms.minRemainingMs }), spec, NOW)).toBe(false);
  });
});

describe('the CI record of the optional legs', () => {
  const seller = (slug: string): SellerRecord => ({ slug } as unknown as SellerRecord);

  it('keeps every record a run does not manage', () => {
    expect(mergeBySlug([seller('ci-seller-1'), seller('ci-seller-2'), seller('ci-seller-3')], [seller('ci-seller-1')]).map((x) => x.slug)).toEqual(['ci-seller-1', 'ci-seller-2', 'ci-seller-3']);
    expect(mergeBySlug([seller('ci-seller-1')], [seller('ci-seller-3')]).map((x) => x.slug)).toEqual(['ci-seller-1', 'ci-seller-3']);
    const a = { purpose: 'cap-step', lineId: '5' } as ExtraLineRecord;
    const b = { purpose: 'drp-owner2', lineId: '6' } as ExtraLineRecord;
    expect(mergeExtraLine([a, b], { ...a, lineId: '7' }).map((l) => [l.purpose, l.lineId])).toEqual([
      ['drp-owner2', '6'],
      ['cap-step', '7'],
    ]);
  });

  it('still reads the committed record, and records without the optional sections', async () => {
    const committed = JSON.parse(await readFile(path.join(REPO, 'docs', 'deployments', 'testnet-ci.json'), 'utf8')) as unknown;
    expect(ciRecordSchema.safeParse(committed).success).toBe(true);
    expect(ciRecordSchema.safeParse(emptyCiRecord('<13064,0>', 'x')).success).toBe(true);
    expect(ciRecordSchema.safeParse({ ...emptyCiRecord('<13064,0>', 'x'), extraLines: [{ purpose: 'other' }] }).success).toBe(false);
  });
});

describe('the cap step’s unacked settlement', () => {
  it('withholds only a buyer’s POST /tab/:id/close, and only while asked', async () => {
    expect(isCloseRequest(new Request('http://127.0.0.1:1/tab/12/close', { method: 'POST' }))).toBe(true);
    expect(isCloseRequest(new Request('http://127.0.0.1:1/tab/12/close', { method: 'GET' }))).toBe(false);
    expect(isCloseRequest(new Request('http://127.0.0.1:1/tab/12', { method: 'POST' }))).toBe(false);
    expect(isCloseRequest(new Request('http://127.0.0.1:1/v1/tab/12/close', { method: 'POST' }))).toBe(false);
    const seen: string[] = [];
    let withhold = true;
    const f = withholdingFetch((async (input: string | URL | Request) => {
      seen.push(new Request(input).url);
      return new Response('ok');
    }) as typeof fetch, () => withhold);
    await expect(f('http://127.0.0.1:1/tab/12/close', { method: 'POST', body: '{}' })).rejects.toThrow(/withheld/);
    expect(await (await f('http://127.0.0.1:1/v1/quote')).text()).toBe('ok');
    withhold = false;
    expect((await f('http://127.0.0.1:1/tab/12/close', { method: 'POST', body: '{}' })).status).toBe(200);
    expect(seen).toEqual(['http://127.0.0.1:1/v1/quote', 'http://127.0.0.1:1/tab/12/close']);
  });
});

describe('the DRP leg', () => {
  it('starts the Bureau with only what it needs: no model, no inherited secrets', () => {
    const env = bureauEnv({ port: 4100, nonceDb: '/s/drp-nonces.sqlite', anchorKeyFile: '/k/ANCHOR.export', home: '/h', path: '/bin' });
    expect(Object.keys(env).sort()).toEqual(
      ['BUREAU', 'DRP_ANCHOR_ACCOUNT', 'DRP_ANCHOR_KEY_FILE', 'DRP_NONCE_DB', 'HOME', 'INDEXER_URL', 'LLM_DRAFTS', 'LOG_LEVEL', 'PATH', 'PORT', 'PUBLIC_BASE_URL'].sort(),
    );
    expect(env).toMatchObject({ PUBLIC_BASE_URL: 'http://127.0.0.1:4100', LLM_DRAFTS: 'off', DRP_ANCHOR_ACCOUNT: ACCOUNTS.ANCHOR, BUREAU: '<13064,0>', DRP_NONCE_DB: '/s/drp-nonces.sqlite' });
  });

  it('builds the case the route takes, and shows drp verify without local paths', () => {
    const c = drpCase('1311', [
      { tabId: 20n, reportTx: 'aa'.repeat(32) },
      { tabId: 21n, reportTx: 'bb'.repeat(32) },
    ]);
    expect(parseCase(c).claimantSellerToken).toBe(1311n);
    expect(c.defaults).toEqual([
      { tabId: '20', reportTx: 'aa'.repeat(32) },
      { tabId: '21', reportTx: 'bb'.repeat(32) },
    ]);
    const cmd = drpVerifyCommand('cd'.repeat(32), ACCOUNTS.ANCHOR);
    expect(cmd).toContain('--check-anchor');
    expect(cmd).not.toMatch(/\/Users\/|\/home\/|\.opentab/);
  });
});

describe('the evidence of the optional legs', () => {
  it('names extended runs apart and carries the expectations the verify kit checks', () => {
    expect(runIdFor(new Date('2026-11-20T09:05:09.123Z'), true)).toBe('2026-11-20-golden-path-extended-090509Z');
    expect(runIdFor(new Date('2026-11-20T09:05:09.123Z'))).toBe('2026-11-20-golden-path-090509Z');
    const tx = (hash: string, expect: object, kind: 'openLine' | 'settleTab' | 'anchorDRP') => ({ hash, kind, what: kind, energy: 1n, feeMicroCcd: 1n, feePayer: 'X', expect });
    const b = evidenceBundle({
      runId: 'r',
      label: 'l',
      genesis: fromHex('4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796', 32),
      bureau: { index: 13064n, subindex: 0n },
      generatedAt: '2026-11-20T00:00:00Z',
      transactions: [
        tx('11'.repeat(32), { sender: ACCOUNTS.CI_OWNER, rejectCode: FLAGGED_REJECT_CODE }, 'openLine'),
        tx('22'.repeat(32), { capStepped: true, amountMicroCcd: '100000000' }, 'settleTab'),
        tx('33'.repeat(32), { sender: ACCOUNTS.ANCHOR, drpRoot: 'cd'.repeat(32) }, 'anchorDRP'),
      ],
      lines: [],
      tabs: [],
      receipts: [],
    });
    const parsed = parseEvidenceBundle(utf8(JSON.stringify(b)));
    expect(parsed.transactions.map((t) => t.expect)).toEqual([
      { sender: ACCOUNTS.CI_OWNER, rejectCode: -7316 },
      { capStepped: true, amountMicroCcd: '100000000' },
      { sender: ACCOUNTS.ANCHOR, drpRoot: 'cd'.repeat(32) },
    ]);
  });

  it('says what each leg did, labels the DRP pack CI, and without the drp leg says why DRP-1 did not run', () => {
    const none = legsMarkdown({ names: [], capStep: null, refusedLine: null, drp: null });
    expect(none).toContain('## DRP-1');
    expect(none).toContain('--legs drp');
    expect(none).not.toContain('signDrpRequest');
    const all = legsMarkdown({
      names: ['rejected-open-line', 'cap-step', 'drp'],
      capStep: {
        lineId: 3n,
        probeToken: '1400',
        sellerToken: '1401',
        tabs: [
          { tabId: 30n, settlement: '44'.repeat(32), acked: false, stepK: null },
          { tabId: 31n, settlement: '55'.repeat(32), acked: true, stepK: 1 },
        ],
      },
      refusedLine: { hash: '66'.repeat(32), feeMicroCcd: 20_000_000n, energy: 3_000n, probeToken: '1400' },
      drp: {
        root: '77'.repeat(32),
        anchorTx: '88'.repeat(32),
        pattern: { defaultedTabs: 2, ownerAccounts: 2, unpaidMicroCcd: '16000' },
        readyForAuthority: true,
        checklist: [{ id: 'no_ci_lines', status: 'not_met', required: false }],
        verifyCommand: drpVerifyCommand('77'.repeat(32), ACCOUNTS.ANCHOR),
        tabD2: 32n,
        reportD2: '99'.repeat(32),
        probeToken: '1402',
      },
    });
    expect(all).toContain('Flagged');
    expect(all).toContain('CapStepped, k = 1');
    expect(all).toContain('ci: true');
    expect(all).toContain('CI exercise');
    expect(all).toContain('https://ccdexplorer.io/testnet/transaction/' + '88'.repeat(32));
    for (const banned of [/compliant/i, /trustless/i, /guaranteed payment/i, /sybil-proof/i, /credit score/i]) expect(all).not.toMatch(banned);
  });
});
