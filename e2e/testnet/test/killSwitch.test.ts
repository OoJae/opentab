/**
 * The kill switch's parts (src/killSwitch): its arguments and exit codes, the lines a run never
 * closes and the check on the line it closes, the refusal derived from `check_spend`, the nightly
 * check, the lines of `opentab watch` that belong to the run, the readiness report, the run state,
 * the record, the key-file wallet's refusals, and the dry run against faked chain reads. Nothing
 * here talks to a chain or a service, and no key file is opened.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  accountAddressFromBase58,
  type AgentView,
  ed25519KeyId,
  ed25519PublicKey,
  encodeVoucherV1,
  fromHex,
  type LineView,
  noGo,
  type Registration,
  requestHash,
  type SellerView,
  sha256,
  type Standing,
  TESTNET_GENESIS_HEX,
  testnetGenesis,
  toHex,
  utf8,
  zeroHash,
} from '@opentab/codec';
import { evidenceBundleSchema } from '@useopentab/cli/bundle';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNTS, BUREAU, BUYER, CCD, PRICE, SELLERS } from '../src/config.js';
import { MAX_LABEL, runOrigin, type TxMeasure } from '../src/evidence.js';
import { killSwitchMain } from '../src/killSwitch/main.js';
import {
  activeNightlies,
  checkCounts,
  closeLineProblem,
  expectedRefusal,
  KS_LINE_TERMS,
  KS_STATE_FORMAT,
  type KillSwitchState,
  type KillSwitchSurvey,
  killSwitchReadiness,
  killSwitchRunIdFor,
  killSwitchStateSchema,
  noGoCode,
  ownerProblem,
  parseKillSwitchArgs,
  probeKeyProblem,
  PROTECTED_LINES,
  protectedLines,
  refusalProblems,
  USAGE,
  voucherIssuedAtOf,
  watchEventsOf,
  watchLineClosed,
  writeKillSwitchState,
} from '../src/killSwitch/plan.js';
import { errorCodeOf, type KillSwitchFacts, killSwitchBundle, killSwitchLabel, killSwitchMarkdown } from '../src/killSwitch/record.js';
import { dryRunKillSwitch, type KillSwitchReads } from '../src/killSwitch/run.js';
import { keyFileSponsoredWallet } from '../src/killSwitch/wallet.js';
import { type CiRecord } from '../src/record.js';
import { sellerPolicyFor } from '../src/setup.js';

const genesis = testnetGenesis();
const NOW = 1_796_576_000_000n;
const HOUR = 3_600_000n;
const DAY = 24n * HOUR;
const hash = (c: string): string => c.repeat(64);

const PROBE_KEY = ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32));
const SELLER_PUB = ed25519PublicKey(sha256(utf8('TEST ONLY seller')));

function lineOf(over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: BUYER.token,
    owner: accountAddressFromBase58(BUYER.owner),
    buyerWallet: accountAddressFromBase58(BUYER.wallet),
    sessionKey: PROBE_KEY,
    tier: 0,
    standingKey: { kind: 'account', account: accountAddressFromBase58(BUYER.owner) },
    lineLimit: KS_LINE_TERMS.lineLimit,
    perSellerMax: KS_LINE_TERMS.perSellerMax,
    maxCycleMs: KS_LINE_TERMS.maxCycleMs,
    validUntil: NOW + 3n * HOUR,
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

const registration = (owner: string, status: Registration['status'] = 'Active', externalKey = PROBE_KEY): Registration => ({
  owner: accountAddressFromBase58(owner),
  externalKey,
  proofScheme: 'ed25519',
  metadata: [],
  status,
  lastUpdated: NOW,
});

const agent = (owner: string, wallet: string | null, status: AgentView['status'] = 'Active'): AgentView => ({
  tokenId: BUYER.token,
  ownerAccount: accountAddressFromBase58(owner),
  agentUri: null,
  metadataHash: null,
  externalReference: null,
  agentWallet: wallet === null ? null : accountAddressFromBase58(wallet),
  status,
  registeredAt: 1n,
  revokedAt: null,
  revocationReason: null,
  onChainMetadata: [],
});

describe('arguments and exit codes', () => {
  it('takes --execute only', () => {
    expect(parseKillSwitchArgs([])).toEqual({ execute: false });
    expect(parseKillSwitchArgs(['--execute'])).toEqual({ execute: true });
    expect(parseKillSwitchArgs(['--line', '0'])).toBeNull();
    expect(parseKillSwitchArgs(['close'])).toBeNull();
    expect(parseKillSwitchArgs(['--execute=yes'])).toBeNull();
  });

  const deps = (over: Partial<Parameters<typeof killSwitchMain>[1]> = {}) => {
    const calls: string[] = [];
    const err: string[] = [];
    return {
      calls,
      err,
      deps: {
        env: {},
        dryRun: async () => {
          calls.push('dry');
          return { ready: false, notes: ['BLOCKER a nightly-testnet run is going'] };
        },
        run: async () => {
          calls.push('run');
          return { runId: 'r', bundleFile: 'b', summaryFile: 's' };
        },
        stderr: (t: string) => err.push(t),
        ...over,
      },
    };
  };

  it('2 with the usage for bad arguments, and runs nothing', async () => {
    const d = deps();
    expect(await killSwitchMain(['--nope'], d.deps)).toBe(2);
    expect(d.calls).toEqual([]);
    expect(d.err.join('')).toContain(USAGE);
  });

  it('dry run without --execute: 1 when not ready, 0 when ready; never the run', async () => {
    const d = deps();
    expect(await killSwitchMain([], d.deps)).toBe(1);
    expect(d.calls).toEqual(['dry']);
    const ready = deps({ dryRun: async () => ({ ready: true, notes: [] }) });
    expect(await killSwitchMain([], ready.deps)).toBe(0);
    expect(ready.calls).toEqual([]);
  });

  it('--execute runs; 0 when it passes, 1 when it throws', async () => {
    const d = deps();
    expect(await killSwitchMain(['--execute'], d.deps)).toBe(0);
    expect(d.calls).toEqual(['run']);
    const failing = deps({
      run: async () => {
        throw new Error('boom');
      },
    });
    expect(await killSwitchMain(['--execute'], failing.deps)).toBe(1);
    expect(failing.err.join('')).toContain('kill-switch run failed: Error: boom');
  });
});

describe('the line a run closes', () => {
  const ciRecord = (lineId: string | null, extra: string[] = []): CiRecord =>
    ({ line: lineId === null ? null : { lineId }, extraLines: extra.map((id) => ({ lineId: id })) }) as unknown as CiRecord;

  it('protects lines 0, 3, 4 and 5, and every line the CI record names', () => {
    expect(PROTECTED_LINES).toEqual([0n, 3n, 4n, 5n]);
    expect(protectedLines(null)).toEqual([0n, 3n, 4n, 5n]);
    expect(protectedLines(ciRecord('0'))).toEqual([0n, 3n, 4n, 5n]);
    expect(protectedLines(ciRecord('9', ['6', '12']))).toEqual([0n, 3n, 4n, 5n, 6n, 9n, 12n]);
  });

  const problem = (o: Partial<Parameters<typeof closeLineProblem>[0]> = {}) =>
    closeLineProblem({ lineId: 7n, openedByRun: 7n, protectedIds: [0n, 3n, 4n, 5n], line: lineOf(), ...o });

  it('closes only the Active CI line of agent 1307 this run opened, with its terms', () => {
    expect(problem()).toBeNull();
  });

  it('never a line the run did not open', () => {
    expect(problem({ openedByRun: null })).toBe('line 7 is not the line this run opened');
    expect(problem({ openedByRun: 8n })).toBe('line 7 is not the line this run opened (8)');
  });

  it('never a protected line, even one the run claims', () => {
    for (const id of [0n, 3n, 4n, 5n]) expect(problem({ lineId: id, openedByRun: id })).toContain('is protected');
  });

  it('never a line that is gone, closed, not CI, of another agent or owner, another key, or other terms', () => {
    expect(problem({ line: null })).toBe('line 7 does not exist');
    expect(problem({ line: lineOf({ status: 'Closed' }) })).toBe('line 7 is Closed');
    expect(problem({ line: lineOf({ ci: false }) })).toBe('line 7 is not a CI line');
    expect(problem({ line: lineOf({ buyerToken: 1308n }) })).toContain('is not agent');
    expect(problem({ line: lineOf({ owner: accountAddressFromBase58(ACCOUNTS.CI_WALLET) }) })).toContain('is not agent');
    expect(problem({ line: lineOf({ sessionKey: ed25519KeyId(SELLER_PUB) }) })).toBe('line 7 does not pin the ci-probe key');
    expect(problem({ line: lineOf({ lineLimit: 5n * CCD }) })).toBe("line 7 does not have the run's terms");
  });
});

describe('the refusal', () => {
  it('names the reason as the seller SDK does', () => {
    expect(noGoCode('TabNotActive')).toBe('tab_not_active');
    expect(noGoCode('LineNotActive')).toBe('line_not_active');
    expect(noGoCode('KeyRevokedOrDisplaced')).toBe('key_revoked_or_displaced');
  });

  it('follows check_spend: TabNotActive (1) for an open tab of a closed line; nothing when it answers Go', () => {
    expect(expectedRefusal(noGo('TabNotActive'))).toEqual({ status: 403, error: 'tab_not_active', reason: 'TabNotActive', reasonCode: 1 });
    expect(expectedRefusal(noGo('LineNotActive'))).toEqual({ status: 403, error: 'line_not_active', reason: 'LineNotActive', reasonCode: 2 });
    expect(expectedRefusal({ go: true })).toBeNull();
  });

  const expected = expectedRefusal(noGo('TabNotActive'));
  const gateBody = { error: 'tab_not_active', message: 'check_spend refused this tab: TabNotActive', reason: 'TabNotActive', reasonCode: 1 };

  it("matches the gate's answer field by field", () => {
    expect(refusalProblems({ status: 403, body: gateBody }, expected)).toEqual([]);
    expect(refusalProblems({ status: 200, body: { ok: true } }, expected)).toEqual([
      'status 200, expected 403',
      'error undefined, expected "tab_not_active"',
      'reason undefined, expected "TabNotActive"',
      'reasonCode undefined, expected 1',
    ]);
    expect(refusalProblems({ status: 403, body: { ...gateBody, error: 'line_not_active', reason: 'LineNotActive', reasonCode: 2 } }, expected)).toHaveLength(3);
    expect(refusalProblems({ status: 402, body: null }, expected)).toEqual(['status 402, expected 403', 'the answer is not a JSON body']);
  });

  it('is a problem in itself when check_spend still answers Go', () => {
    expect(refusalProblems({ status: 403, body: gateBody }, null)).toEqual(['check_spend answers Go on chain: the close stopped nothing']);
  });

  it("reads the voucher's issued_at from a PAYMENT-SIGNATURE header", () => {
    const voucher = encodeVoucherV1({
      genesis,
      bureau: BUREAU,
      tabId: 64n,
      lane: 0,
      seq: 4n,
      ackedCumulative: 3n * PRICE,
      maxPrice: PRICE,
      requestHash: requestHash('GET', '/v1/quote?i=4'),
      prevReceiptHash: zeroHash(),
      issuedAt: NOW + 47n,
    });
    const header = Buffer.from(JSON.stringify({ x402Version: 2, payload: { voucher: toHex(voucher) } }), 'utf8').toString('base64');
    expect(voucherIssuedAtOf(header)).toBe(NOW + 47n);
    expect(voucherIssuedAtOf(null)).toBeNull();
    expect(voucherIssuedAtOf('not base64 json')).toBeNull();
    expect(voucherIssuedAtOf(Buffer.from(JSON.stringify({ payload: { voucher: 'xyz' } })).toString('base64'))).toBeNull();
  });

  it("reads the error code of a body", () => {
    expect(errorCodeOf(JSON.stringify(gateBody))).toBe('tab_not_active');
    expect(errorCodeOf('{"message":"no code"}')).toBeNull();
    expect(errorCodeOf('<html>')).toBeNull();
  });
});

describe('verify reports', () => {
  it('counts checks over a report and every nested report', () => {
    const report = {
      checks: [{ ok: true }, { ok: true }],
      children: [
        { checks: [{ ok: true }, { ok: false }], children: [] },
        { checks: [], children: [{ checks: [{ ok: true }], children: [] }] },
      ],
    };
    expect(checkCounts(report)).toEqual({ passed: 4, failed: 1 });
    expect(checkCounts({ checks: [], children: [] })).toEqual({ passed: 0, failed: 0 });
  });
});

describe('the nightly', () => {
  it('lists the runs that have not completed', () => {
    const gh = JSON.stringify([
      { databaseId: 3, status: 'in_progress', createdAt: '2026-12-06T12:11:30Z', event: 'schedule' },
      { databaseId: 2, status: 'queued', createdAt: '2026-12-06T12:11:00Z', event: 'workflow_dispatch' },
      { databaseId: 1, status: 'completed', createdAt: '2026-12-05T12:14:05Z', event: 'schedule' },
    ]);
    expect(activeNightlies(gh)).toEqual([
      { id: 3, status: 'in_progress' },
      { id: 2, status: 'queued' },
    ]);
    expect(activeNightlies('[]')).toEqual([]);
  });

  it('throws on anything that is not gh run list JSON', () => {
    expect(() => activeNightlies('no workflow runs')).toThrow();
    expect(() => activeNightlies('[{"status":"completed"}]')).toThrow();
  });
});

describe('opentab watch', () => {
  const link = (c: string): string => `https://ccdexplorer.io/testnet/transaction/${hash(c)}`;
  const lines = [
    'watching the lines of 3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP (Ctrl-C to stop)',
    `2026-12-06T16:53:37Z  line 7 opened for agent #1307: limit 2 CCD  ${link('1')}`,
    `2026-12-06T16:53:49Z  tab 64 (line 7) opened with seller #1311: limit 1 CCD  ${link('2')}`,
    `2026-12-06T16:50:00Z  line 17 opened for agent #1307: limit 2 CCD  ${link('9')}`,
    `2026-12-06T16:50:00Z  tab 640 (line 17) opened with seller #1311: limit 1 CCD  ${link('8')}`,
    `2026-12-06T16:54:03Z  line 7 closed: no new spending on it; its open tabs still settle what was used  ${link('3')}`,
    `2026-12-06T16:54:15Z  tab 64 (line 7) settled cycle 0 on time: 0.003 CCD to the seller, 3 calls  ${link('4')}`,
    `2026-12-06T16:54:25Z  tab 64 (line 7) closed  ${link('5')}`,
    'line 7 closed: a note without a time or link',
  ];

  it("keeps only the event lines of the run's line and tab", () => {
    expect(watchEventsOf(lines, 7n, 64n)).toEqual([lines[1], lines[2], lines[5], lines[6], lines[7]]);
    // The watch names a tab's line next to it; a tab line without it is kept by the tab's id.
    expect(watchEventsOf(lines, 7n, null)).toEqual([lines[1], lines[2], lines[5], lines[6], lines[7]]);
    const bare = `2026-12-06T16:54:25Z  tab 64 closed  ${link('5')}`;
    expect(watchEventsOf([bare], 7n, 64n)).toEqual([bare]);
    expect(watchEventsOf([bare], 7n, null)).toEqual([]);
  });

  it("finds the LineClosed line with the closeLine's link", () => {
    expect(watchLineClosed(lines, 7n, hash('3'))).toBe(lines[5]);
    expect(watchLineClosed(lines, 7n, hash('4'))).toBeNull();
    expect(watchLineClosed(lines, 17n, hash('3'))).toBeNull();
  });
});

describe('readiness', () => {
  const survey = (over: Partial<KillSwitchSurvey> = {}): KillSwitchSurvey => ({
    ci: false,
    nightly: { active: [] },
    buyerProblem: null,
    keyProblem: null,
    sellerProblem: null,
    ownerProblem: null,
    nextLineId: 7n,
    protectedIds: [0n, 3n, 4n, 5n],
    files: [{ what: 'CI_OWNER export (openLine, closeLine)', file: '/keys/CI_OWNER.export', exists: true }],
    balances: [{ name: 'SPONSOR', balance: 1_000n * CCD, min: 200n * CCD, forWhat: 'four sponsored transactions' }],
    ...over,
  });

  it('ready with every check met; the notes say what --execute would do', () => {
    const r = killSwitchReadiness(survey());
    expect(r.blockers).toEqual([]);
    expect(r.notes).toContain('no nightly-testnet run is going (gh run list)');
    expect(r.notes.some((n) => n.startsWith('--execute would open line 7'))).toBe(true);
    expect(r.notes).toContain("lines a run never closes: 0, 3, 4, 5; it closes only the line its own openLine logged");
    expect(r.notes).toContain('CI_OWNER export (openLine, closeLine): /keys/CI_OWNER.export exists (not opened)');
  });

  it('blocks while a nightly is going, when gh cannot tell, and in CI', () => {
    expect(killSwitchReadiness(survey({ nightly: { active: [{ id: 47, status: 'in_progress' }] } })).blockers).toEqual([
      'a nightly-testnet run is going (47 in_progress); wait until it ends',
    ]);
    expect(killSwitchReadiness(survey({ nightly: { error: 'gh: not logged in' } })).blockers[0]).toContain('cannot tell whether a nightly-testnet run is going');
    expect(killSwitchReadiness(survey({ ci: true })).blockers[0]).toContain('locally only');
  });

  it('blocks on each problem, a missing file, a low balance, and a protected next line id', () => {
    const r = killSwitchReadiness(
      survey({
        buyerProblem: 'agent 1307 is not Active',
        keyProblem: 'the ci-probe session key is revoked in CIS-8',
        ownerProblem: 'CI_OWNER is flagged',
        sellerProblem: 'seller 1311 is not registered with the bureau',
        nextLineId: 3n,
        files: [{ what: 'SPONSOR export', file: '/keys/SPONSOR.export', exists: false }],
        balances: [{ name: 'SPONSOR', balance: CCD, min: 200n * CCD, forWhat: 'fees' }],
      }),
    );
    expect(r.blockers).toEqual([
      'agent 1307 is not Active',
      'the ci-probe session key is revoked in CIS-8',
      'CI_OWNER is flagged',
      'ci-seller-1: seller 1311 is not registered with the bureau',
      "the next line id 3 is a protected line id; the chain is not what the run expects",
      'SPONSOR export: /keys/SPONSOR.export is missing',
      'SPONSOR holds 1.000000 CCD (fees; at least 200.000000 CCD)',
    ]);
  });

  it("checks the owner's standing and credentials against the new line", () => {
    const base = { flagged: false, openDefaults: 0, expiries: [NOW + 365n * DAY], validUntil: NOW + 3n * HOUR };
    expect(ownerProblem(base)).toBeNull();
    expect(ownerProblem({ ...base, openDefaults: 1 })).toContain('1 open default(s)');
    expect(ownerProblem({ ...base, flagged: true })).toContain('is flagged');
    expect(ownerProblem({ ...base, expiries: [] })).toContain('no credential');
    expect(ownerProblem({ ...base, expiries: [NOW + HOUR, NOW + 365n * DAY] })).toContain('PolicyValidity');
  });

  it('checks the ci-probe key in CIS-8', () => {
    expect(probeKeyProblem(registration(ACCOUNTS.CI_OWNER), PROBE_KEY)).toBeNull();
    expect(probeKeyProblem(null, PROBE_KEY)).toContain('not registered');
    expect(probeKeyProblem(registration(ACCOUNTS.CI_OWNER, 'Revoked'), PROBE_KEY)).toContain('revoked');
    expect(probeKeyProblem(registration(ACCOUNTS.CI_WALLET), PROBE_KEY)).toContain('another account');
  });
});

describe('the run state', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('names a run by its date and time', () => {
    expect(killSwitchRunIdFor(new Date('2026-12-06T16:53:16.789Z'))).toBe('2026-12-06-kill-switch-165316Z');
  });

  const state: KillSwitchState = {
    format: KS_STATE_FORMAT,
    runId: '2026-12-06-kill-switch-165316Z',
    lineId: '7',
    tabId: '64',
    txs: [
      { kind: 'openLine', hash: hash('1') },
      { kind: 'closeLine', hash: hash('3') },
    ],
    failed: null,
    updatedAt: '2026-12-06T16:54:07.000Z',
  };

  it('writes the state 0600 and reads it back; refuses anything else', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ks-state-'));
    dirs.push(dir);
    const file = path.join(dir, 'kill-switch', `${state.runId}.json`);
    await writeKillSwitchState(file, state);
    expect(killSwitchStateSchema.parse(JSON.parse(await readFile(file, 'utf8')))).toEqual(state);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await expect(writeKillSwitchState(file, { ...state, txs: [{ kind: 'closeLine', hash: 'not a hash' }] })).rejects.toThrow();
    await expect(writeKillSwitchState(file, { ...state, key: 'secret' } as unknown as KillSwitchState)).rejects.toThrow();
  });
});

describe('the record', () => {
  const tx = (h: string, kind: TxMeasure['kind'], what: string, feePayer = 'SPONSOR'): TxMeasure => ({ hash: hash(h), kind, what, energy: 5_000n, feeMicroCcd: 20n * CCD, feePayer });
  const facts = (over: Partial<KillSwitchFacts> = {}): KillSwitchFacts => ({
    runId: '2026-12-06-kill-switch-165316Z',
    startedAt: new Date('2026-12-06T16:53:16Z'),
    origin: runOrigin({}, () => ({ commit: hash('9').slice(0, 40), dirty: false })),
    line: { lineId: 7n, openTx: hash('1'), validUntil: NOW + 3n * HOUR },
    tab: { tabId: 64n, openTx: hash('2'), calls: 3, receipted: 3n * PRICE },
    close: {
      txHash: hash('3'),
      sponsor: ACCOUNTS.SPONSOR,
      blockHeight: 1_234_567n,
      blockTime: NOW + 43_033n,
      build: { nonce: 12n, expiry: 1_796_576_300, executionEnergy: 3_000n },
      closeRequestedAt: NOW + 43_033n,
      released: KS_LINE_TERMS.lineLimit - CCD,
    },
    spend: { before: { go: true }, after: noGo('TabNotActive') },
    refusal: {
      status: 403,
      body: '{"error":"tab_not_active","message":"check_spend refused this tab: TabNotActive","reason":"TabNotActive","reasonCode":1}',
      at: '2026-12-06T16:54:09.166Z',
      afterBlockMs: 6_133,
      gateLagMs: 1_008,
      issuedAt: NOW + 47_623n,
      upstreamReached: false,
    },
    newTab: { sdkCode: 'line_not_active', gateStatus: 403, gateBody: '{"error":"line_not_active"}' },
    settle: { txHash: hash('4'), amount: 3n * PRICE, cycle: 0, onTime: true, acked: true },
    closeTab: { txHash: hash('5') },
    openLimits: { before: 0n, afterClose: CCD, after: 0n },
    watch: { events: [`2026-12-06T16:54:07Z  line 7 closed: no new spending on it; its open tabs still settle what was used  https://ccdexplorer.io/testnet/transaction/${hash('3')}`], lineClosed: 'x', note: null },
    verify: [
      { command: `opentab verify tx ${hash('3')}`, exitCode: 0, passed: 9, failed: 0 },
      { command: 'opentab verify demo --bundle e2e/runs/2026-12-06-kill-switch-165316Z.json --timeout 180', exitCode: 0, passed: 40, failed: 0 },
    ],
    txs: [
      tx('1', 'openLine', 'openLine 7', 'CI_OWNER'),
      tx('2', 'openTab', 'openTab 64'),
      tx('3', 'closeLine', 'closeLine 7 | sponsored'),
      tx('4', 'settleTab', 'settleTab 64'),
      tx('5', 'closeTab', 'closeTab 64'),
    ],
    ...over,
  });

  it('a CI-labelled opentab-evidence/v1 bundle with the line, the tab and its settlement after the close', () => {
    const b = killSwitchBundle(facts(), { genesis, generatedAt: '2026-12-06T16:56:00.000Z', receipts: [] });
    expect(evidenceBundleSchema.safeParse(b).success).toBe(true);
    expect(b.run.ci).toBe(true);
    expect(b.run.label).toBe(
      'CI kill switch (local run at 9999999; CI-flagged): line 7, tab 64 with seller 1: 3 paid calls; sponsored closeLine; next call 403 tab_not_active; tab settled after the close (0.003000 CCD, on time, acked)',
    );
    expect(b.lines).toEqual([{ lineId: '7', openTx: hash('1') }]);
    expect(b.tabs).toEqual([{ tabId: '64', openTx: hash('2'), settlements: [hash('4')] }]);
    expect(b.transactions.map((t) => t.kind)).toEqual(['openLine', 'openTab', 'closeLine', 'settleTab', 'closeTab']);
  });

  it('keeps the label within its limit', () => {
    const long = facts({
      line: { ...facts().line, lineId: 18_446_744_073_709_551_615n },
      tab: { ...facts().tab, tabId: 18_446_744_073_709_551_614n },
      refusal: { ...facts().refusal, body: JSON.stringify({ error: 'x'.repeat(300) }) },
    });
    expect(killSwitchLabel(long).length).toBeLessThanOrEqual(MAX_LABEL);
  });

  it('the companion gives the exact refusal, why that code, the watch lines, the verify table and the re-check commands', () => {
    const f = facts();
    const md = killSwitchMarkdown(f);
    expect(md).toContain(`   HTTP 403\n   ${f.refusal.body}`);
    expect(md).toContain('## Why `tab_not_active`');
    expect(md).toContain('TabNotActive (1)');
    expect(md).toContain('`check_spend` for the tab: NoGo TabNotActive (1).');
    expect(md).toContain('The upstream API never saw it, and nothing was receipted.');
    expect(md).toContain('HTTP 403 `{"error":"line_not_active"}`');
    expect(md).toContain(f.watch.events[0]);
    expect(md).toContain(`| \`opentab verify tx ${hash('3')}\` | 0 | 9 | 0 |`);
    expect(md).toContain('| closeLine | closeLine 7 / sponsored |');
    expect(md).toContain('opentab verify demo --bundle "$PWD/e2e/runs/2026-12-06-kill-switch-165316Z.json"');
    expect(md).toContain(`opentab verify settlement ${hash('4')}`);
  });

  it('says so when the watch printed no LineClosed, and explains another code only by check_spend', () => {
    const md = killSwitchMarkdown(
      facts({
        watch: { events: [], lineClosed: null, note: 'the indexer had not caught up within 240 s' },
        refusal: { ...facts().refusal, body: '{"error":"line_not_active"}' },
      }),
    );
    expect(md).toContain('printed no LineClosed line for line 7 (the indexer had not caught up within 240 s).');
    expect(md).toContain('## Why `line_not_active`');
    expect(md).not.toContain('TabNotActive (1), and');
  });
});

describe("the key-file wallet behind the web app's closeLine", () => {
  const wallet = keyFileSponsoredWallet({
    grpc: {
      sendTransaction: async () => {
        throw new Error('must not send');
      },
    },
    keyFile: '/nonexistent/CI_OWNER.export',
    account: ACCOUNTS.CI_OWNER,
  });

  it('connects as its one account and refuses every other wallet request', async () => {
    expect(await wallet.connect()).toEqual([ACCOUNTS.CI_OWNER]);
    expect(() => wallet.selectedChain()).toThrow(/does not report a chain/);
    expect(() => wallet.sendUpdate(ACCOUNTS.CI_OWNER, {} as never)).toThrow(/does not send unsponsored updates/);
    expect(() => wallet.requestPresentation({} as never)).toThrow(/does not make presentations/);
  });

  it('signs only as its own account, before it reads any key file', async () => {
    await expect(wallet.sendSponsored(ACCOUNTS.CI_WALLET, {} as never)).rejects.toThrow(`holds ${ACCOUNTS.CI_OWNER}, not ${ACCOUNTS.CI_WALLET}`);
  });
});

describe('the dry run against faked chain reads', () => {
  const SELLER_TOKEN = 1311n;
  const SELLER_OWNER = ACCOUNTS[SELLERS[0].owner];
  const record = {
    sellers: [{ slug: 'ci-seller-1', tokenId: SELLER_TOKEN.toString(), sessionKey: { keyName: 'ci-seller-1', publicKey: toHex(SELLER_PUB) }, agentWallet: ACCOUNTS.CI_SELLER1_WALLET }],
    line: { lineId: '0' },
  } as unknown as CiRecord;
  const standing = (over: Partial<Standing> = {}): Standing => ({ k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0, ...over });

  interface World {
    lines: number;
    buyer: AgentView | null;
    probe: Registration | null;
    standing: Standing;
    missing: string[];
    balance: bigint;
    nightly: string | Error;
  }
  const world = (over: Partial<World> = {}): World => ({
    lines: 7,
    buyer: agent(ACCOUNTS.CI_OWNER, ACCOUNTS.CI_WALLET),
    probe: registration(ACCOUNTS.CI_OWNER),
    standing: standing(),
    missing: [],
    balance: 1_000n * CCD,
    nightly: JSON.stringify([{ databaseId: 1, status: 'completed' }]),
    ...over,
  });
  const reads = (w: World): KillSwitchReads => ({
    genesisHex: async () => TESTNET_GENESIS_HEX,
    agentOf: async (token) =>
      token === BUYER.token ? w.buyer : token === SELLER_TOKEN ? { ...agent(SELLER_OWNER, ACCOUNTS.CI_SELLER1_WALLET), tokenId: SELLER_TOKEN } : null,
    ownerOfKey: async (key) => (toHex(key.publicKey) === toHex(SELLER_PUB) ? registration(SELLER_OWNER, 'Active', ed25519KeyId(SELLER_PUB)) : w.probe),
    lineOf: async (id) => (id < BigInt(w.lines) ? lineOf() : null),
    sellerOf: async (token): Promise<SellerView | null> =>
      token === SELLER_TOKEN
        ? { owner: accountAddressFromBase58(SELLER_OWNER), wallet: accountAddressFromBase58(ACCOUNTS.CI_SELLER1_WALLET), idp: 0, createdAt: 0n, sessionKey: ed25519KeyId(SELLER_PUB), policy: sellerPolicyFor(SELLERS[0]), registeredAt: 1n, day: 0n, tabsToday: 0 }
        : null,
    standingOf: async () => w.standing,
    credentialExpiries: async () => [NOW + 365n * DAY],
    balance: async () => w.balance,
  });
  const dry = (w: World, env: NodeJS.ProcessEnv = {}) =>
    dryRunKillSwitch(
      { GP_STATE_DIR: '/nonexistent/state', OPENTAB_KEYS_DIR: '/nonexistent/keys', ...env },
      {
        reads: reads(w),
        ciRecord: async () => record,
        exists: (file) => !w.missing.some((m) => file.endsWith(m)),
        nightly: async () => {
          if (w.nightly instanceof Error) throw w.nightly;
          return w.nightly;
        },
        now: () => NOW,
      },
    );
  const blockers = async (w: World, env: NodeJS.ProcessEnv = {}) => (await dry(w, env)).notes.filter((n) => n.startsWith('BLOCKER'));

  it('ready when nothing stands in the way; names the next line and the lines it never closes', async () => {
    const r = await dry(world());
    expect(r.notes.filter((n) => n.startsWith('BLOCKER'))).toEqual([]);
    expect(r.ready).toBe(true);
    expect(r.notes.some((n) => n.startsWith('--execute would open line 7 '))).toBe(true);
    expect(r.notes).toContain('lines a run never closes: 0, 3, 4, 5; it closes only the line its own openLine logged');
    expect(r.notes).toContain('ci-seller-1 is registered with the bureau as recorded');
  });

  it('blocks on a nightly, gh failing, CI, a missing key file, a low balance, a revoked key, a flagged owner, and a buyer that is not usable', async () => {
    expect((await blockers(world({ nightly: JSON.stringify([{ databaseId: 9, status: 'in_progress' }]) })))[0]).toContain('a nightly-testnet run is going (9 in_progress)');
    expect((await blockers(world({ nightly: new Error('gh: command not found\nmore') })))[0]).toContain('(gh run list: gh: command not found)');
    expect((await blockers(world(), { GITHUB_ACTIONS: 'true' }))[0]).toContain('locally only');
    expect((await blockers(world({ missing: ['CI_OWNER.export'] })))[0]).toContain('CI_OWNER export (openLine, closeLine)');
    expect((await blockers(world({ missing: ['ci-probe.key.json'] })))[0]).toContain("keyd key ci-probe (the line's session key)");
    expect((await blockers(world({ balance: CCD / 2n }))).some((b) => b.includes('CI_WALLET holds 0.500000 CCD'))).toBe(true);
    expect(await blockers(world({ probe: registration(ACCOUNTS.CI_OWNER, 'Revoked') }))).toEqual(['BLOCKER the ci-probe session key is revoked in CIS-8']);
    expect((await blockers(world({ standing: standing({ openDefaults: 1, flagUntil: NOW + DAY }) })))[0]).toContain('CI_OWNER is flagged');
    expect(await blockers(world({ buyer: agent(ACCOUNTS.CI_OWNER, null) }))).toEqual([`BLOCKER agent ${BUYER.token}'s agentWallet is not CI_WALLET`]);
  });

  it('blocks when the next line id is a protected one', async () => {
    expect(await blockers(world({ lines: 3 }))).toEqual(['BLOCKER the next line id 3 is a protected line id; the chain is not what the run expects']);
  });

  it('refuses a node that is not testnet', async () => {
    await expect(dryRunKillSwitch({}, { reads: { ...reads(world()), genesisHex: async () => hash('0') }, ciRecord: async () => record, exists: () => true, nightly: async () => '[]', now: () => NOW })).rejects.toThrow(
      /not testnet/,
    );
  });
});
