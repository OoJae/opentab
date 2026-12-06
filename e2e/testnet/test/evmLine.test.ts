/**
 * The EVM line's parts (src/evmLine): its arguments and exit codes, the module check, the CIS-8
 * binding and line plans, the line's messages, the on-chain signature checks in the EVM key's
 * scheme, the local signing check with a throwaway key, EVM-CI's key file, the run state, receipt
 * logs that name the whole key id, the record, and the dry run against faked chain reads. Nothing
 * here talks to a chain or a service; the only keys are throwaway ones.
 */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  accountAddressFromBase58,
  type AgentView,
  cis8EvmCanonicalMessage,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeExternalKeyId,
  encodeOpenTabParams,
  encodeReceiptV1,
  encodeVoucherV1,
  type ExternalKeyId,
  type LineView,
  receiptHash,
  type ReceiptV1,
  type Registration,
  requestHash,
  responseHash,
  secp256k1PublicKey,
  secp256k1SignEip191,
  secp256k1VerifyEip191,
  type SellerView,
  sessionKeyHash,
  sha256,
  type Standing,
  type TabAgreementV1,
  TabAgreementV1Codec,
  TESTNET_CIS8,
  TESTNET_GENESIS_HEX,
  termsHash,
  testnetGenesis,
  toHex,
  utf8,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import { verifyReceipts } from '@useopentab/cli';
import { evidenceBundleSchema, receiptLogSchema } from '@useopentab/cli/bundle';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNTS, BUREAU, BUYER, CCD, PRICE, SELLERS } from '../src/config.js';
import { MAX_LABEL, receiptLog, runOrigin, type TxMeasure, type WireRecord } from '../src/evidence.js';
import { EvmKeyFiles } from '../src/evmLine/keys.js';
import { evmLineMain } from '../src/evmLine/main.js';
import {
  bindingOf,
  bindingStep,
  bureauParameter,
  buyerAgentProblem,
  EVM_CI,
  EVM_LINE_TERMS,
  EVM_STATE_FORMAT,
  type EvmLineState,
  evmLineMessages,
  evmLineUsable,
  evmLinesAmong,
  evmRunIdFor,
  isEvmCiKeyId,
  keyIdOfState,
  linePlan,
  moduleReadiness,
  openLineProblem,
  openTabSignatureProblems,
  ownerDefaultsProblem,
  parseEvmLineArgs,
  readEvmState,
  receiptLogEvmProblems,
  USAGE,
  voucherTimesOf,
  writeEvmState,
  evmKeyId,
} from '../src/evmLine/plan.js';
import { evmBundle, type EvmRunFacts, evmLineMarkdown, evmRunLabel } from '../src/evmLine/record.js';
import { diskFiles, dryRunEvmLine, type EvmLineFiles, type EvmLineReads, evmPaths } from '../src/evmLine/run.js';
import { localSigningCheck, type SigningCheck } from '../src/evmLine/signing.js';
import { type CiRecord } from '../src/record.js';
import { sellerPolicyFor } from '../src/setup.js';

const genesis = testnetGenesis();
const NOW = 1_796_000_000_000n;
const DAY = 86_400_000n;
const hash = (c: string): string => c.repeat(64);

/** A throwaway EVM key (TEST ONLY) and its key id. */
const EVM_SECRET = sha256(utf8('TEST ONLY evm-ci'));
const EVM_PUB = secp256k1PublicKey(EVM_SECRET);
const KEY: ExternalKeyId = evmKeyId(EVM_PUB);
const OTHER_KEY: ExternalKeyId = evmKeyId(secp256k1PublicKey(sha256(utf8('TEST ONLY other evm key'))));
const SELLER_SEED = sha256(utf8('TEST ONLY seller'));
const SELLER_PUB = ed25519PublicKey(SELLER_SEED);
const ED_KEY = ed25519KeyId(ed25519PublicKey(sha256(utf8('TEST ONLY ed25519 buyer'))));

const OLD_MODULE = hash('1');
const EVM_MODULE = hash('a');

function lineOf(sessionKey: ExternalKeyId, over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: BUYER.token,
    owner: accountAddressFromBase58(BUYER.owner),
    buyerWallet: accountAddressFromBase58(BUYER.wallet),
    sessionKey,
    tier: 0,
    standingKey: { kind: 'account', account: accountAddressFromBase58(BUYER.owner) },
    lineLimit: EVM_LINE_TERMS.lineLimit,
    perSellerMax: EVM_LINE_TERMS.perSellerMax,
    maxCycleMs: EVM_LINE_TERMS.maxCycleMs,
    validUntil: NOW + 20n * DAY,
    openTotal: 0n,
    ci: true,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: new Uint8Array(32),
    openedAt: NOW - DAY,
    ...over,
  };
}

const registration = (externalKey: ExternalKeyId, owner: string, status: Registration['status'] = 'Active'): Registration => ({
  owner: accountAddressFromBase58(owner),
  externalKey,
  proofScheme: EVM_CI.proofScheme,
  metadata: [],
  status,
  lastUpdated: NOW,
});

describe('arguments and exit codes', () => {
  it('takes --execute only', () => {
    expect(parseEvmLineArgs([])).toEqual({ execute: false });
    expect(parseEvmLineArgs(['--execute'])).toEqual({ execute: true });
    expect(parseEvmLineArgs(['--new'])).toBeNull();
    expect(parseEvmLineArgs(['run'])).toBeNull();
    expect(parseEvmLineArgs(['--execute=yes'])).toBeNull();
  });

  const deps = (over: Partial<Parameters<typeof evmLineMain>[1]> = {}) => {
    const calls: string[] = [];
    const err: string[] = [];
    return {
      calls,
      err,
      deps: {
        env: {},
        dryRun: async () => {
          calls.push('dry');
          return { ready: false, notes: ['BLOCKER old module'] };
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
    expect(await evmLineMain(['--nope'], d.deps)).toBe(2);
    expect(d.calls).toEqual([]);
    expect(d.err.join('')).toContain(USAGE);
  });

  it('dry run without --execute: 1 when not ready, 0 when ready; never the run', async () => {
    const d = deps();
    expect(await evmLineMain([], d.deps)).toBe(1);
    expect(d.calls).toEqual(['dry']);
    const ready = deps({ dryRun: async () => ({ ready: true, notes: [] }) });
    expect(await evmLineMain([], ready.deps)).toBe(0);
    expect(ready.calls).toEqual([]);
  });

  it('--execute runs; 0 when it passes, 1 when it throws', async () => {
    const d = deps();
    expect(await evmLineMain(['--execute'], d.deps)).toBe(0);
    expect(d.calls).toEqual(['run']);
    const failing = deps({
      run: async () => {
        throw new Error('boom');
      },
    });
    expect(await evmLineMain(['--execute'], failing.deps)).toBe(1);
    expect(failing.err.join('')).toContain('evm-line run failed: Error: boom');
  });
});

describe('the module the bureau runs', () => {
  it('not ready while the bureau runs the module that refuses EVM keys', () => {
    const r = moduleReadiness({ live: OLD_MODULE, evmModule: EVM_MODULE, recorded: OLD_MODULE });
    expect(r.ready).toBe(false);
    expect(r.blocker).toBe(`the bureau <13064,0> runs 11111111…, which refuses EVM keys; run after the upgrade to aaaaaaaa… (docs/deployments/verifiable-build-v2.json)`);
  });

  it('not ready until testnet.json records the upgrade (verify demo checks each block against it)', () => {
    const r = moduleReadiness({ live: EVM_MODULE, evmModule: EVM_MODULE.toUpperCase(), recorded: OLD_MODULE });
    expect(r.ready).toBe(false);
    expect(r.blocker).toContain('docs/deployments/testnet.json records 11111111…');
    expect(moduleReadiness({ live: EVM_MODULE, evmModule: EVM_MODULE, recorded: null }).blocker).toContain('records no module');
  });

  it('ready on the EVM module, recorded', () => {
    expect(moduleReadiness({ live: EVM_MODULE, evmModule: EVM_MODULE, recorded: EVM_MODULE })).toMatchObject({ ready: true, blocker: null });
  });

  it("reads the EVM module from verifiable-build-v2.json's module.moduleRef and the record from testnet.json", async () => {
    const m = await diskFiles(evmPaths({})).modules();
    expect(m.evmModule).toMatch(/^[0-9a-f]{64}$/);
    expect(m.recorded).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('EVM-CI and its CIS-8 binding', () => {
  it('is an eip155:84532 secp256k1-compressed key id', () => {
    expect(KEY).toMatchObject({ namespace: 'eip155:84532', keyType: 'secp256k1-compressed' });
    expect(KEY.publicKey.length).toBe(33);
    expect(isEvmCiKeyId(KEY)).toBe(true);
    expect(isEvmCiKeyId(ED_KEY)).toBe(false);
    expect(evmKeyId(toHex(EVM_PUB))).toEqual(KEY);
  });

  it('binds when unbound, reuses when bound to CI_OWNER, and stops otherwise', () => {
    expect(bindingStep(bindingOf(null, KEY))).toEqual({ action: 'bind', problem: null });
    expect(bindingStep(bindingOf(registration(KEY, ACCOUNTS.CI_OWNER), KEY))).toEqual({ action: 'reuse', problem: null });
    const taken = bindingOf(registration(KEY, ACCOUNTS.CI_WALLET), KEY);
    expect(taken).toEqual({ kind: 'taken', owner: ACCOUNTS.CI_WALLET });
    expect(bindingStep(taken).problem).toContain('not CI_OWNER');
    expect(bindingStep(bindingOf(registration(KEY, ACCOUNTS.CI_OWNER, 'Revoked'), KEY)).problem).toContain('revoked');
    expect(bindingStep(bindingOf(registration(OTHER_KEY, ACCOUNTS.CI_OWNER), KEY)).problem).toContain('another form');
  });
});

describe('the EVM line', () => {
  it('reuses the newest usable line of the key', () => {
    const lines = [
      { lineId: 0n, line: lineOf(ED_KEY) },
      { lineId: 3n, line: lineOf(KEY) },
      { lineId: 5n, line: lineOf(KEY) },
      { lineId: 6n, line: lineOf(OTHER_KEY) },
    ];
    expect(evmLinesAmong(lines).map((l) => l.lineId)).toEqual([6n, 5n, 3n]);
    expect(linePlan(lines, KEY, NOW)).toEqual({ reuse: 5n, closeAfterOpen: [], problem: null });
  });

  it('is not usable when closed, not CI, near its end, under other terms, or pinning another key', () => {
    expect(evmLineUsable(lineOf(KEY), KEY, NOW)).toBe(true);
    expect(evmLineUsable(lineOf(KEY, { status: 'Closed' }), KEY, NOW)).toBe(false);
    expect(evmLineUsable(lineOf(KEY, { ci: false }), KEY, NOW)).toBe(false);
    expect(evmLineUsable(lineOf(KEY, { validUntil: NOW + 3_600_000n }), KEY, NOW)).toBe(false);
    expect(evmLineUsable(lineOf(KEY, { lineLimit: 50n * CCD }), KEY, NOW)).toBe(false);
    expect(evmLineUsable(lineOf(OTHER_KEY), KEY, NOW)).toBe(false);
    expect(evmLineUsable(lineOf(KEY, { buyerToken: BUYER.token + 1n }), KEY, NOW)).toBe(false);
  });

  it('opens a new line and closes stale ones without tabs; stops on a stale one with open tabs', () => {
    const stale = lineOf(KEY, { validUntil: NOW + 3_600_000n });
    expect(linePlan([{ lineId: 2n, line: stale }], KEY, NOW)).toEqual({ reuse: null, closeAfterOpen: [2n], problem: null });
    expect(linePlan([], KEY, NOW)).toEqual({ reuse: null, closeAfterOpen: [], problem: null });
    const busy = linePlan([{ lineId: 2n, line: { ...stale, openTabs: [9n] } }], KEY, NOW);
    expect(busy.problem).toContain('still has open tabs 9');
  });

  it("pins the key id's hash in the CI attestation and the terms", () => {
    const { terms, attestation } = evmLineMessages(KEY, NOW, 7n);
    expect(terms.lineLimit).toBe(EVM_LINE_TERMS.lineLimit);
    expect(terms.validUntil).toBe(NOW + EVM_LINE_TERMS.validForMs);
    expect(toHex(terms.sessionKeyHash)).toBe(toHex(sessionKeyHash(KEY)));
    expect(toHex(terms.sessionKeyHash)).not.toBe(toHex(sessionKeyHash(OTHER_KEY)));
    expect(toHex(attestation.termsHash)).toBe(toHex(termsHash(terms)));
    expect(toHex(attestation.owner)).toBe(toHex(accountAddressFromBase58(BUYER.owner)));
    expect(attestation.tier).toBe(0);
  });

  it("stops on CI_OWNER's open defaults outside the EVM line, even with the flag run out", () => {
    expect(ownerDefaultsProblem({ openDefaults: 0, onEvmLine: 0 })).toBeNull();
    expect(ownerDefaultsProblem({ openDefaults: 1, onEvmLine: 1 })).toBeNull();
    expect(ownerDefaultsProblem({ openDefaults: 1, onEvmLine: 0 })).toContain('owner_defaulted');
    expect(ownerDefaultsProblem({ openDefaults: 3, onEvmLine: 1 })).toContain('2 open defaults');
  });

    it('refuses openLine while flagged or when a credential ends before the line', () => {
    const validUntil = NOW + EVM_LINE_TERMS.validForMs;
    expect(openLineProblem({ flagged: false, expiries: [validUntil + DAY], validUntil })).toBeNull();
    expect(openLineProblem({ flagged: true, expiries: [validUntil + DAY], validUntil })).toContain('Flagged');
    expect(openLineProblem({ flagged: false, expiries: [], validUntil })).toContain('no credential');
    expect(openLineProblem({ flagged: false, expiries: [validUntil - DAY, validUntil + DAY], validUntil })).toContain('PolicyValidity');
  });

  it('needs agent 1307 Active, owned by CI_OWNER, paying from CI_WALLET', () => {
    const agent: AgentView = {
      tokenId: BUYER.token,
      ownerAccount: accountAddressFromBase58(ACCOUNTS.CI_OWNER),
      agentUri: null,
      metadataHash: null,
      externalReference: null,
      agentWallet: accountAddressFromBase58(ACCOUNTS.CI_WALLET),
      status: 'Active',
      registeredAt: 1n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
    expect(buyerAgentProblem(agent)).toBeNull();
    expect(buyerAgentProblem(null)).toContain('not Active');
    expect(buyerAgentProblem({ ...agent, agentWallet: accountAddressFromBase58(ACCOUNTS.SPONSOR) })).toContain('CI_WALLET');
  });
});

describe('signatures in the EVM key scheme', () => {
  const agreement: TabAgreementV1 = {
    genesis,
    bureau: BUREAU,
    lineId: 4n,
    sellerToken: 5n,
    sellerWallet: accountAddressFromBase58(ACCOUNTS.CI_SELLER1_WALLET),
    limit: CCD,
    cycleMs: 3_600_000n,
    graceMs: 360_000n,
    maxLanes: 2,
    priceScheduleHash: sha256(utf8('TEST ONLY prices')),
    termsHash: sha256(utf8('TEST ONLY terms')),
    handshakeHash: sha256(utf8('TEST ONLY handshake')),
    nonce: 1n,
    expiry: NOW + 600_000n,
  };
  const bytes = TabAgreementV1Codec.encode(agreement);
  const sellerSig = ed25519Sign(bytes, SELLER_SEED);

  it('accepts an agreement signed EIP-191 by the key and ed25519 by the seller', () => {
    const p = encodeOpenTabParams({ agreement, buyerSig: secp256k1SignEip191(bytes, EVM_SECRET), sellerSig });
    expect(openTabSignatureProblems(p, KEY, SELLER_PUB)).toEqual([]);
  });

  it('refuses a buyer signature of another key or scheme, and a seller signature of another key', () => {
    const other = encodeOpenTabParams({ agreement, buyerSig: secp256k1SignEip191(bytes, sha256(utf8('TEST ONLY other evm key'))), sellerSig });
    expect(openTabSignatureProblems(other, KEY, SELLER_PUB)).toHaveLength(1);
    const ed = encodeOpenTabParams({ agreement, buyerSig: ed25519Sign(bytes, SELLER_SEED), sellerSig });
    expect(openTabSignatureProblems(ed, KEY, SELLER_PUB)[0]).toContain('EIP-191');
    const wrongSeller = encodeOpenTabParams({ agreement, buyerSig: secp256k1SignEip191(bytes, EVM_SECRET), sellerSig: ed25519Sign(bytes, EVM_SECRET) });
    expect(openTabSignatureProblems(wrongSeller, KEY, SELLER_PUB)[0]).toContain('seller');
  });

  it("takes the bureau's call of a transaction, the last when there are several", () => {
    const call = (receiveName: string, b: number, contract = BUREAU) => ({ contract, receiveName, parameter: Uint8Array.of(b) });
    const tx = { calls: [call('tab_bureau.settleTab', 1), call('CIS-8.registerExternalKey', 2, TESTNET_CIS8), call('tab_bureau.settleTab', 3)] };
    expect(bureauParameter(tx, 'settleTab')).toEqual(Uint8Array.of(3));
    expect(bureauParameter(tx, 'openTab')).toBeNull();
  });

  it('the local signing check with a throwaway key passes, and builds a 65-byte CIS-8 proof parameter', async () => {
    const r = await localSigningCheck(Number(NOW));
    expect(r.problems).toEqual([]);
    expect(r.checked.length).toBeGreaterThanOrEqual(8);
    expect(r.cis8Parameter).not.toBeNull();
  });
});

describe("EVM-CI's key file", () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir !== null) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it('is created once as a keyd secp256k1 buyer key, then loaded; it signs only CIS-8 proofs', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'evm-line-test-'));
    const keys = new EvmKeyFiles(path.join(dir, 'keyd'));
    expect(keys.exists(EVM_CI.keyName)).toBe(false);
    const first = await keys.ensure(EVM_CI.keyName, EVM_CI.namespace);
    expect(first.created).toBe(true);
    expect(isEvmCiKeyId(first.keyId)).toBe(true);
    expect(first.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect((await stat(keys.file(EVM_CI.keyName))).mode & 0o777).toBe(0o600);
    const again = await keys.ensure(EVM_CI.keyName, EVM_CI.namespace);
    expect(again.created).toBe(false);
    expect(toHex(again.keyId.publicKey)).toBe(toHex(first.keyId.publicKey));
    await expect(keys.ensure(EVM_CI.keyName, 'eip155:1')).rejects.toThrow(/not eip155:1/);

    const canonical = cis8EvmCanonicalMessage({ account: accountAddressFromBase58(ACCOUNTS.CI_OWNER), externalKey: first.keyId, contract: TESTNET_CIS8, genesis });
    const proof = await keys.signCis8Proof(EVM_CI.keyName, canonical);
    expect(proof.length).toBe(65);
    expect(secp256k1VerifyEip191(proof.subarray(0, 64), canonical, first.keyId.publicKey)).toBe(true);
    await expect(keys.signCis8Proof(EVM_CI.keyName, utf8('a voucher, say'))).rejects.toThrow(/not a CIS-8 canonical message/);
  });
});

describe('the run state', () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir !== null) await rm(dir, { recursive: true, force: true });
    dir = null;
  });
  const state: EvmLineState = {
    format: EVM_STATE_FORMAT,
    keyName: EVM_CI.keyName,
    keyId: { namespace: KEY.namespace, keyType: EVM_CI.keyType, publicKey: toHex(KEY.publicKey) },
    address: '0x0000000000000000000000000000000000000001',
    binding: { hash: hash('b'), explorer: `https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${hash('b')}` },
    line: { lineId: '5', openLine: { hash: hash('c'), explorer: 'https://testnet.ccdscan.io/' }, validUntil: '2027-01-01T00:00:00.000Z' },
    updatedAt: '2026-12-06T00:00:00.000Z',
  };

  it('round-trips, private to the user, and names the key id', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'evm-line-state-'));
    const file = path.join(dir, 'evm-line', 'state.json');
    expect(await readEvmState(file)).toBeNull();
    await writeEvmState(file, state);
    expect(await readEvmState(file)).toEqual(state);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(keyIdOfState(state)).toEqual(KEY);
  });

  it('refuses a state that is not its format, or holds anything beyond public values', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'evm-line-state-'));
    const file = path.join(dir, 'state.json');
    await writeFile(file, JSON.stringify({ ...state, secret: 'x' }));
    await expect(readEvmState(file)).rejects.toThrow(/not a valid opentab-evm-line-state\/v1/);
    await expect(writeEvmState(file, { ...state, keyId: { ...state.keyId, publicKey: hash('d') } })).rejects.toThrow();
  });

  it('names a run by its date and time', () => {
    expect(evmRunIdFor(new Date('2026-12-06T10:20:30.456Z'))).toBe('2026-12-06-evm-line-102030Z');
  });
});

/** Receipted calls on lane 0 of `tabId`, vouchers signed EIP-191 by the throwaway EVM key. */
function evmCalls(tabId: bigint, n: number, secret: Uint8Array = EVM_SECRET): WireRecord[] {
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64');
  const out: WireRecord[] = [];
  let prev: ReceiptV1 | null = null;
  for (let seq = 1n; seq <= BigInt(n); seq++) {
    const p = `/v1/quote?i=evm-${seq}`;
    const body = utf8(`{"q":${seq}}`);
    const voucher: VoucherV1 = {
      genesis,
      bureau: BUREAU,
      tabId,
      lane: 0,
      seq,
      ackedCumulative: prev?.chargedCumulative ?? 0n,
      maxPrice: PRICE,
      requestHash: requestHash('GET', p),
      prevReceiptHash: prev === null ? zeroHash() : receiptHash(prev),
      issuedAt: NOW + seq,
    };
    const vBytes = encodeVoucherV1(voucher);
    const receipt: ReceiptV1 = {
      genesis,
      bureau: BUREAU,
      tabId,
      lane: 0,
      seq,
      voucherHash: sha256(vBytes),
      responseHash: responseHash(body),
      charged: PRICE,
      chargedCumulative: voucher.ackedCumulative + PRICE,
      issuedAt: voucher.issuedAt + 1n,
    };
    const rBytes = encodeReceiptV1(receipt);
    out.push({
      url: `http://127.0.0.1:9${p}`,
      method: 'GET',
      paymentSignature: b64({ x402Version: 2, scheme: 'batch-settlement', payload: { tabId: tabId.toString(), lane: 0, voucher: toHex(vBytes), sig: toHex(secp256k1SignEip191(vBytes, secret)) } }),
      status: 200,
      paymentResponse: b64({ commitmentId: toHex(sha256(vBytes)), charged: PRICE.toString(), receipt: toHex(rBytes), sig: toHex(ed25519Sign(rBytes, SELLER_SEED)) }),
      body,
    });
    prev = receipt;
  }
  return out;
}

describe('receipt logs of the EVM line', () => {
  it('name the whole key id, pass the log format and the offline rules', async () => {
    const log = receiptLog({ wire: evmCalls(7n, 3), genesis, bureau: BUREAU, tabId: 7n, buyerKey: KEY.publicKey, buyerKeyId: KEY, sellerKey: SELLER_PUB });
    expect(log.buyerKey).toBe(toHex(KEY.publicKey));
    expect(log.buyerKeyId).toBe(toHex(encodeExternalKeyId(KEY)));
    expect(receiptLogSchema.safeParse(log).success).toBe(true);
    expect(receiptLogEvmProblems(log, KEY)).toEqual([]);
    expect(voucherTimesOf(log)).toEqual([NOW + 1n, NOW + 2n, NOW + 3n]);
    const offline = await verifyReceipts(log, null, genesis);
    expect(offline.ok).toBe(true);
  });

  it('without buyerKeyId a 33-byte key fails the log format; vouchers of another key are caught', () => {
    const bare = receiptLog({ wire: evmCalls(7n, 1), genesis, bureau: BUREAU, tabId: 7n, buyerKey: KEY.publicKey, sellerKey: SELLER_PUB });
    expect(bare.buyerKeyId).toBeUndefined();
    expect(receiptLogSchema.safeParse(bare).success).toBe(false);
    expect(receiptLogEvmProblems(bare, KEY)[0]).toContain('buyerKeyId');
    const forged = receiptLog({ wire: evmCalls(7n, 1, sha256(utf8('TEST ONLY other evm key'))), genesis, bureau: BUREAU, tabId: 7n, buyerKey: KEY.publicKey, buyerKeyId: KEY, sellerKey: SELLER_PUB });
    expect(receiptLogEvmProblems(forged, KEY)).toEqual(['call 0: the voucher is not signed EIP-191 by EVM-CI']);
  });
});

describe('the record', () => {
  const tx = (h: string, kind: TxMeasure['kind'], what: string, reused = false): TxMeasure => ({ hash: hash(h), kind, what, energy: 5_000n, feeMicroCcd: 20n * CCD, feePayer: 'SPONSOR', reused });
  const facts = (over: Partial<EvmRunFacts> = {}): EvmRunFacts => ({
    runId: '2026-12-06-evm-line-102030Z',
    startedAt: new Date('2026-12-06T10:20:30Z'),
    origin: runOrigin({}, () => ({ commit: hash('9').slice(0, 40), dirty: false })),
    keyId: KEY,
    address: '0x1234567890abcdef1234567890ABCDEF12345678',
    binding: { txHash: hash('1'), reused: false },
    line: { lineId: 12n, openTx: hash('2'), reused: false, validUntil: NOW + 30n * DAY },
    tabE: { tabId: 40n, openTx: hash('3'), settleTx: hash('4'), calls: 3, settled: 3n * PRICE, acked: true },
    tabF: { tabId: 41n, openTx: hash('5'), calls: 3, reportTx: hash('6'), reportCycle: 0, proven: 3n * PRICE, reportVouchers: 1, cureTx: hash('7'), cured: 3n * PRICE, cureAcked: false },
    txs: [
      tx('1', 'registerExternalKey', 'setup: registerExternalKey of EVM-CI'),
      tx('2', 'openLine', 'setup: openLine 12'),
      tx('3', 'openTab', 'openTab 40'),
      tx('4', 'settleTab', 'settleTab 40'),
      tx('5', 'openTab', 'openTab 41'),
      tx('6', 'reportDefault', 'reportDefault 41'),
      tx('7', 'settleTab', 'settleTab 41 | cure'),
    ],
    ...over,
  });
  const receipts = [
    receiptLog({ wire: evmCalls(40n, 3), genesis, bureau: BUREAU, tabId: 40n, buyerKey: KEY.publicKey, buyerKeyId: KEY, sellerKey: SELLER_PUB }),
    receiptLog({ wire: evmCalls(41n, 3), genesis, bureau: BUREAU, tabId: 41n, buyerKey: KEY.publicKey, buyerKeyId: KEY, sellerKey: SELLER_PUB }),
  ];

  it('is a CI-labelled opentab-evidence/v1 bundle with the line, both tabs and their logs', () => {
    const b = evmBundle(facts(), { genesis, generatedAt: '2026-12-06T10:40:00.000Z', receipts });
    const parsed = evidenceBundleSchema.safeParse(b);
    expect(parsed.success).toBe(true);
    expect((b.run.label ?? '').startsWith('CI EVM line (')).toBe(true);
    expect(b.run.label).toContain('CI-flagged');
    expect(b.run.ci).toBe(true);
    expect(b.lines).toEqual([{ lineId: '12', openTx: hash('2') }]);
    expect(b.tabs?.map((t) => t.tabId)).toEqual(['40', '41']);
    expect(b.receipts?.every((r) => r.buyerKeyId === toHex(encodeExternalKeyId(KEY)))).toBe(true);
  });

  it('leaves the line out when its openLine is not known', () => {
    const b = evmBundle(facts({ line: { lineId: 12n, openTx: null, reused: true, validUntil: NOW } }), { genesis, generatedAt: '2026-12-06T10:40:00.000Z', receipts });
    expect(evidenceBundleSchema.safeParse(b).success).toBe(true);
    expect(b.lines ?? []).toEqual([]);
  });

  it('keeps the label within its limit', () => {
    const long = facts({ tabE: { ...facts().tabE, tabId: 18_446_744_073_709_551_615n }, tabF: { ...facts().tabF, tabId: 18_446_744_073_709_551_614n, reportVouchers: 16 } });
    expect(evmRunLabel(long).length).toBeLessThanOrEqual(MAX_LABEL);
  });

  it('the companion names the key, who signed what, every transaction and the re-check command', () => {
    const md = evmLineMarkdown(facts());
    expect(md).toContain(toHex(KEY.publicKey));
    expect(md).toContain('EIP-191');
    expect(md).toContain('| registerExternalKey | setup: registerExternalKey of EVM-CI |');
    expect(md).toContain('settleTab 41 / cure');
    expect(md).toContain('opentab verify demo --bundle "$PWD/e2e/runs/2026-12-06-evm-line-102030Z.json"');
  });
});

describe('the dry run against faked chain reads', () => {
  const SELLER_TOKEN = 5n;
  const SELLER_OWNER = ACCOUNTS[SELLERS[0].owner];
  const record = { sellers: [{ slug: 'ci-seller-1', tokenId: SELLER_TOKEN.toString(), sessionKey: { keyName: 'ci-seller-1', publicKey: toHex(SELLER_PUB) }, agentWallet: ACCOUNTS.CI_SELLER1_WALLET }] } as unknown as CiRecord;
  const standing = (over: Partial<Standing> = {}): Standing => ({ k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0, ...over });
  const state: EvmLineState = {
    format: EVM_STATE_FORMAT,
    keyName: EVM_CI.keyName,
    keyId: { namespace: KEY.namespace, keyType: EVM_CI.keyType, publicKey: toHex(KEY.publicKey) },
    address: '0x0000000000000000000000000000000000000001',
    binding: null,
    line: null,
    updatedAt: '2026-12-06T00:00:00.000Z',
  };

  interface World {
    module: string;
    recorded: string;
    lines: LineView[];
    bound: Registration | null;
    state: EvmLineState | null;
    standing: Standing;
    missing: string[];
    balance: bigint;
    signing: SigningCheck;
  }
  const world = (over: Partial<World> = {}): World => ({
    module: EVM_MODULE,
    recorded: EVM_MODULE,
    lines: [lineOf(ED_KEY), lineOf(KEY)],
    bound: registration(KEY, ACCOUNTS.CI_OWNER),
    state,
    standing: standing(),
    missing: [],
    balance: 1_000n * CCD,
    signing: { checked: ['all of it'], problems: [], cis8Parameter: Uint8Array.of(1) },
    ...over,
  });
  const sent: string[] = [];
  function fakes(w: World): { reads: EvmLineReads; files: EvmLineFiles } {
    const reads: EvmLineReads = {
      genesisHex: async () => TESTNET_GENESIS_HEX,
      bureauModule: async () => w.module,
      agentOf: async (token) =>
        token === BUYER.token
          ? { tokenId: token, ownerAccount: accountAddressFromBase58(ACCOUNTS.CI_OWNER), agentUri: null, metadataHash: null, externalReference: null, agentWallet: accountAddressFromBase58(ACCOUNTS.CI_WALLET), status: 'Active', registeredAt: 1n, revokedAt: null, revocationReason: null, onChainMetadata: [] }
          : token === SELLER_TOKEN
            ? { tokenId: token, ownerAccount: accountAddressFromBase58(SELLER_OWNER), agentUri: null, metadataHash: null, externalReference: null, agentWallet: accountAddressFromBase58(ACCOUNTS.CI_SELLER1_WALLET), status: 'Active', registeredAt: 1n, revokedAt: null, revocationReason: null, onChainMetadata: [] }
            : null,
      ownerOfKey: async (key) => (key.publicKey.length === 32 ? registration(key, SELLER_OWNER) : w.bound),
      lineOf: async (id) => w.lines[Number(id)] ?? null,
      sellerOf: async (token): Promise<SellerView | null> =>
        token === SELLER_TOKEN
          ? { owner: accountAddressFromBase58(SELLER_OWNER), wallet: accountAddressFromBase58(ACCOUNTS.CI_SELLER1_WALLET), idp: 0, createdAt: 0n, sessionKey: ed25519KeyId(SELLER_PUB), policy: sellerPolicyFor(SELLERS[0]), registeredAt: 1n, day: 0n, tabsToday: 0 }
          : null,
      tabStatus: async (tabId) => (tabId === 77n ? 'Defaulted' : 'Active'),
      standingOf: async () => w.standing,
      credentialExpiries: async () => [NOW + 365n * DAY],
      balance: async () => w.balance,
      dryRun: async (u) => {
        sent.push(`dry-run ${u.receiveName}`);
        return { ok: true, usedEnergy: 3_000n };
      },
    };
    const files: EvmLineFiles = {
      ciRecord: async () => record,
      modules: async () => ({ evmModule: EVM_MODULE, recorded: w.recorded }),
      state: async () => w.state,
      exists: (file) => !w.missing.some((m) => file.endsWith(m)),
    };
    return { reads, files };
  }
  const dry = (w: World, env: NodeJS.ProcessEnv = {}) => {
    const { reads, files } = fakes(w);
    return dryRunEvmLine({ GP_STATE_DIR: '/nonexistent/state', GP_EVM_KEY_DIR: '/nonexistent/evm', OPENTAB_KEYS_DIR: '/nonexistent/keys', ...env }, { reads, files, signing: async () => w.signing, now: () => NOW });
  };

  it('not ready while the bureau runs the old module, saying which module a run needs', async () => {
    const r = await dry(world({ module: OLD_MODULE, recorded: OLD_MODULE }));
    expect(r.ready).toBe(false);
    expect(r.notes).toContain('BLOCKER the bureau <13064,0> runs 11111111…, which refuses EVM keys; run after the upgrade to aaaaaaaa… (docs/deployments/verifiable-build-v2.json)');
    expect(r.notes.filter((n) => n.startsWith('BLOCKER'))).toHaveLength(1);
  });

  it('ready on the EVM module with the key bound and its line usable; only dry runs reach the node', async () => {
    sent.length = 0;
    const r = await dry(world());
    expect(r.notes.filter((n) => n.startsWith('BLOCKER'))).toEqual([]);
    expect(r.ready).toBe(true);
    expect(r.notes).toContain('CIS-8: EVM-CI is bound Active to CI_OWNER; a run reuses the binding');
    expect(r.notes).toContain('EVM line 1 would be reused');
    expect(sent).toEqual(['dry-run CIS-8.registerExternalKey']);
  });

  it('a first run: no key yet, so it would create, bind and open', async () => {
    const r = await dry(world({ state: null, lines: [lineOf(ED_KEY)], bound: null, missing: ['evm-ci.key.json'] }));
    expect(r.ready).toBe(true);
    expect(r.notes.some((n) => n.includes('--execute would create it'))).toBe(true);
    expect(r.notes.some((n) => n.includes('--execute would bind the new key'))).toBe(true);
    expect(r.notes.some((n) => n.includes('EVM line: --execute would open one'))).toBe(true);
  });

  it('finds the key from its line on chain when no run state is kept', async () => {
    const r = await dry(world({ state: null }));
    expect(r.ready).toBe(true);
    expect(r.notes.some((n) => n.includes('from its line on chain'))).toBe(true);
  });

  it('blocks on a lost key file, a key bound elsewhere, a flagged owner, a missing export, a low balance, failed signing, and in CI', async () => {
    const blockers = async (w: World, env: NodeJS.ProcessEnv = {}) => (await dry(w, env)).notes.filter((n) => n.startsWith('BLOCKER'));
    expect((await blockers(world({ missing: ['evm-ci.key.json'] })))[0]).toContain('is missing');
    expect((await blockers(world({ bound: registration(KEY, ACCOUNTS.CI_WALLET) })))[0]).toContain('not CI_OWNER');
    const flagged = await blockers(world({ lines: [lineOf(ED_KEY)], standing: standing({ openDefaults: 1, flagUntil: NOW + DAY }) }));
    expect(flagged.some((b) => b.includes('Flagged'))).toBe(true);
    expect((await blockers(world({ standing: standing({ openDefaults: 1, flagUntil: NOW + DAY }) })))[0]).toContain('owner_defaulted');
    expect((await blockers(world({ missing: ['CI_WALLET.export'] })))[0]).toContain('CI_WALLET export');
    expect((await blockers(world({ balance: CCD }))).some((b) => b.includes('SPONSOR holds 1.000000 CCD'))).toBe(true);
    expect((await blockers(world({ signing: { checked: [], problems: ['the voucher'], cis8Parameter: null } }))).some((b) => b.includes('local signing: the voucher'))).toBe(true);
    expect((await blockers(world(), { GITHUB_ACTIONS: 'true' }))[0]).toContain('locally only');
  });

  it("counts a Defaulted tab of the reused EVM line as the run's own to cure, and any other open default as a blocker", async () => {
    const leftByEvmRun = world({ lines: [lineOf(ED_KEY), lineOf(KEY, { openTabs: [77n, 78n] })], standing: standing({ openDefaults: 1, flagUntil: NOW + DAY }) });
    expect((await dry(leftByEvmRun)).ready).toBe(true);
    const both = world({ lines: [lineOf(ED_KEY), lineOf(KEY, { openTabs: [77n] })], standing: standing({ openDefaults: 2, flagUntil: NOW - DAY }) });
    const r = await dry(both);
    expect(r.ready).toBe(false);
    expect(r.notes.filter((n) => n.startsWith('BLOCKER'))).toEqual([expect.stringContaining('CI_OWNER has 1 open default outside the EVM line')]);
  });

  it('refuses a node that is not testnet', async () => {
    const { reads, files } = fakes(world());
    await expect(dryRunEvmLine({}, { reads: { ...reads, genesisHex: async () => hash('0') }, files, signing: async () => world().signing, now: () => NOW })).rejects.toThrow(/not testnet/);
  });
});
