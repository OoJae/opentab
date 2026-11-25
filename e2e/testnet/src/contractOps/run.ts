/**
 * The contract-ops run on testnet (see plan.ts and e2e/testnet/README.md, "Contract operations"):
 * closeLine on a stale CI line, pruneExpired on the CI owners' expired standing records, and
 * openTab / raiseLimit / closeTab on the default CI line with CI seller 1. Every account is a team CI
 * account (docs/provenance.md) and every transaction is recorded, CI-labelled, in
 * `e2e/runs/<date>-contract-ops-<HHMMSS>Z.json` (`opentab-evidence/v1`) with a `.md` companion,
 * then re-checked with `opentab verify demo`.
 *
 * closeLine and pruneExpired cannot be repeated, so no hash may be lost with the run. Each transaction
 * is noted, and the partial record (`<id>-partial.json`, record.ts) rewritten, after it is signed and
 * before it is sent; it is rewritten again after each leg, and with the error when the run fails. A
 * run that finishes writes the complete record and removes the partial one. A run killed outright
 * leaves the partial record of its last write.
 *
 * The dry run reads the chain only: the CI record, the lines, the standing records, seller 1, the
 * senders' balances, whether each key file exists (never opened), and dry runs (InvokeInstance) of
 * closeLine and pruneExpired. It sends nothing, starts no keyd and opens no key file. openTab and
 * raiseLimit need signatures, so the dry run checks the raise against the tab openTab will create
 * (`planLimitRaise` on those facts) instead.
 *
 * Keys stay where the golden path keeps them: account exports are read by path when a transaction
 * is signed (`KeyFileOwnerSigner`), session keys only inside keyd processes this run starts.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  bytesEqual,
  encodeCloseLineParams,
  encodeCloseTabParams,
  encodeOpenTabParams,
  encodePruneExpiredParams,
  fromHex,
  type LineView,
  sha256,
  type Standing,
  type TabAgreementV1,
  testnetGenesis,
  utf8,
} from '@opentab/codec';
import type { KeyInfo } from '@opentab/keyd';
import { type ContractUpdate, GrpcOnboardChain, KeyFileOwnerSigner, type OwnerSigner, submitUpdate } from '@opentab/onboard';
import { RegistryReader } from '@opentab/registry';
import { planLimitRaise, type RaisePlan, raiseTabLimit, standingAfterPrune } from '@opentab/seller';
import { GrpcVerifyChain, renderReport, TESTNET_ANCHOR_ACCOUNT, verifyDemo } from '@useopentab/cli';
import type { EvidenceBundle } from '@useopentab/cli/bundle';
import { Chain, type TxFacts } from '../chain.js';
import type { DryRunResult } from '../cli.js';
import { type AccountName, ACCOUNTS, BUREAU, BUYER, defaultPaths, keyFileOf, type Paths } from '../config.js';
import { ccd, explorerTx, type TxMeasure } from '../evidence.js';
import { expectEqual, expectThat, log, step, stepName } from '../expect.js';
import { assertTestnetGenesis, testnetNode } from '../grpc.js';
import { findKey, type KeydDaemon, keysOf, startKeyd } from '../keyd.js';
import { type CiRecord, readCiRecord, type SellerRecord } from '../record.js';
import { bureauText } from '../setup.js';
import {
  accountName,
  type LineCandidate,
  MIN_SENDER_BALANCE,
  type OpsLeg,
  opsRunIdFor,
  pickStaleLine,
  pruneOutcomes,
  type PruneTarget,
  pruneTargets,
  RAISE_TAB,
  sameStanding,
  tabAfterOpen,
} from './plan.js';
import { kindOfEntrypoint, opsBundle, type PartialRun, recordFiles, type SentTx } from './record.js';
import { opsMarkdown, type OpsLegsDone } from './summary.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const RECORD_FILE = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet-ci.json');
const RUNS_DIR = path.join(REPO_ROOT, 'e2e', 'runs');
/** The CI seller whose tab the raise leg opens, raises and closes. */
const RAISE_SELLER = 'ci-seller-1';

const nameOf = (address: string | null): string => (address === null ? 'nobody' : (accountName(address) ?? address));

/** The partial record's reason while the run is still going (rewritten when it ends). */
const IN_PROGRESS = 'the run had not finished when this record was written; it is rewritten when the run ends';

/** Writes `text` to `file` through a temporary file in the same directory, so a reader never sees half of it. */
async function writeAtomically(file: string, text: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, file);
}

interface Ctx {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly chain: Chain;
  readonly onboard: GrpcOnboardChain;
  readonly env: NodeJS.ProcessEnv;
  readonly paths: Paths;
  readonly txs: TxMeasure[];
  /** Every transaction signed and sent, noted before it was sent. */
  readonly sent: SentTx[];
  /** Writes the partial record (runContractOps sets it; the dry run sends nothing). */
  persist: () => Promise<void>;
  readonly closers: (() => Promise<void> | void)[];
}

function context(env: NodeJS.ProcessEnv): Ctx {
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) });
  return {
    grpc,
    chain: new Chain(grpc),
    onboard: new GrpcOnboardChain(grpc, new RegistryReader(grpc)),
    env,
    paths: defaultPaths(env),
    txs: [],
    sent: [],
    persist: async () => {},
    closers: [],
  };
}

function measure(ctx: Ctx, facts: TxFacts, kind: TxMeasure['kind'], what: string, expect: TxMeasure['expect']): TxMeasure {
  const m: TxMeasure = { hash: facts.hash, kind, what, energy: facts.energy, feeMicroCcd: facts.costMicroCcd, feePayer: nameOf(facts.sponsor ?? facts.sender), ...(expect === undefined ? {} : { expect }) };
  ctx.txs.push(m);
  log('tx', { kind, what, hash: facts.hash, explorer: explorerTx(facts.hash), energy: facts.energy, fee: ccd(facts.costMicroCcd), payer: m.feePayer });
  return m;
}

// ---------------------------------------------------------------------------------------------
// Survey: everything the run depends on, read-only

interface RaiseSurvey {
  readonly lineId: bigint;
  readonly line: LineView;
  readonly seller: SellerRecord;
  readonly plan: RaisePlan;
}

interface Survey {
  readonly record: CiRecord;
  readonly nowMs: bigint;
  readonly close: { readonly pick: LineCandidate | null; readonly problems: readonly string[] } | null;
  readonly prune: readonly PruneTarget[] | null;
  readonly raise: RaiseSurvey | { readonly problem: string } | null;
  /** The account each leg sends from. */
  readonly senders: ReadonlyMap<OpsLeg | 'open-tab', AccountName>;
}

async function readStandings(chain: Chain): Promise<Map<AccountName, Standing>> {
  const out = new Map<AccountName, Standing>();
  for (const owner of ['CI_OWNER', 'CI_OWNER2'] as const) {
    out.set(owner, await chain.standingOf({ kind: 'account', account: accountAddressFromBase58(ACCOUNTS[owner]) }));
  }
  return out;
}

/** The raise leg's checks against the tab openTab will create on the default CI line. */
async function surveyRaise(chain: Chain, record: CiRecord, nowMs: bigint): Promise<RaiseSurvey | { problem: string }> {
  if (record.line === null) return { problem: 'the CI record names no default CI line: run the golden path locally once' };
  const lineId = BigInt(record.line.lineId);
  const line = await chain.lineOf(lineId);
  if (line === null || line.status !== 'Active' || !line.ci) return { problem: `the default CI line ${lineId} is not an Active CI line` };
  const seller = record.sellers.find((s) => s.slug === RAISE_SELLER);
  if (seller === undefined) return { problem: `the CI record has no ${RAISE_SELLER}` };
  const view = await chain.sellerOf(BigInt(seller.tokenId));
  if (view === null) return { problem: `${RAISE_SELLER} (token ${seller.tokenId}) is not registered with the bureau` };
  const others = await Promise.all(line.openTabs.map((id) => chain.tabOf(id)));
  const after = tabAfterOpen(lineId, line, BigInt(seller.tokenId), { owner: view.owner, wallet: view.wallet, key: view.sessionKey.publicKey }, nowMs);
  const plan = planLimitRaise(
    {
      tabId: 0n,
      tab: after.tab,
      line: after.line,
      seller: view,
      otherTabs: others.filter((t) => t !== null),
      standings: [await chain.standingOf(line.standingKey)],
      signingKey: fromHex(seller.sessionKey.publicKey, 32),
      nowMs,
    },
    RAISE_TAB.raisedTo,
    // A fresh CI tab has no settlement yet; the leg exercises the entrypoint (see run below).
    { requireAckedSettlement: false },
  );
  return { lineId, line, seller, plan };
}

async function survey(ctx: Ctx, legs: readonly OpsLeg[], named: bigint | null): Promise<Survey> {
  const record = await readCiRecord(RECORD_FILE);
  expectThat(record !== null, 'docs/deployments/testnet-ci.json is missing: run the golden path locally once');
  const nowMs = BigInt(Date.now());
  const senders = new Map<OpsLeg | 'open-tab', AccountName>();
  let close: Survey['close'] = null;
  if (legs.includes('close-line')) {
    const ids = new Map<bigint, string | null>((record.extraLines ?? []).map((l) => [BigInt(l.lineId), l.purpose]));
    if (named !== null && !ids.has(named)) ids.set(named, null);
    const candidates: LineCandidate[] = [];
    for (const [lineId, purpose] of ids) candidates.push({ lineId, purpose, line: await ctx.chain.lineOf(lineId) });
    close = pickStaleLine(candidates, record, named);
    const picked = close.pick?.line ?? null;
    const owner = picked === null ? null : accountName(accountAddressToBase58(picked.owner));
    if (owner !== null) senders.set('close-line', owner);
  }
  let prune: Survey['prune'] = null;
  if (legs.includes('prune')) {
    prune = pruneTargets(await readStandings(ctx.chain), close?.pick ?? null, nowMs);
    const first = prune.find((t) => t.effect !== 'skip');
    if (first !== undefined) senders.set('prune', first.owner);
  }
  let raise: Survey['raise'] = null;
  if (legs.includes('raise-limit')) {
    raise = await surveyRaise(ctx.chain, record, nowMs);
    senders.set('open-tab', 'CI_WALLET');
    senders.set('raise-limit', 'CI_SELLER1_WALLET');
  }
  return { record, nowMs, close, prune, raise, senders };
}

/** What would stop an `--execute` run, and what it would do. */
async function readiness(ctx: Ctx, s: Survey): Promise<{ blockers: string[]; notes: string[] }> {
  const blockers: string[] = [];
  const notes: string[] = [];
  if (s.close !== null) {
    const pick = s.close.pick;
    if (pick === null || pick.line === null) blockers.push(`close-line: no stale CI line to close (${s.close.problems.join('; ') || 'the record names no extra line'})`);
    else {
      const owner = accountAddressToBase58(pick.line.owner);
      const dry = await ctx.onboard.dryRun(closeLineUpdate(owner, pick.lineId));
      if (!dry.ok) blockers.push(`close-line: the dry run of closeLine ${pick.lineId} was rejected: ${dry.reason} ${dry.rejectCode ?? ''}`);
      else notes.push(`close-line: closeLine ${pick.lineId} (${pick.purpose ?? 'named'} CI line) from ${nameOf(owner)} releases ${ccd(pick.line.lineLimit - pick.line.openTotal)} CCD (dry run ${dry.usedEnergy} NRG)`);
    }
  }
  if (s.prune !== null) {
    const due = s.prune.filter((t) => t.effect !== 'skip');
    for (const t of s.prune) notes.push(`prune: ${t.owner} open limits ${ccd(t.atPrune.openLimits)} CCD, open defaults ${t.atPrune.openDefaults}, flag until ${new Date(Number(t.atPrune.flagUntil)).toISOString()}: ${t.effect}`);
    if (due.length === 0) blockers.push('prune: no CI standing record would be expired; pruneExpired would change nothing');
    else {
      const sender = ACCOUNTS[due[0]!.owner];
      const dry = await ctx.onboard.dryRun({ sender, contract: BUREAU, receiveName: 'tab_bureau.pruneExpired', parameter: encodePruneExpiredParams(due.map((t) => t.key)), amount: 0n });
      if (!dry.ok) blockers.push(`prune: the dry run of pruneExpired was rejected: ${dry.reason}`);
      else notes.push(`prune: pruneExpired of ${due.map((t) => t.owner).join(', ')} from ${due[0]!.owner} (dry run on today's state ${dry.usedEnergy} NRG)`);
    }
  }
  if (s.raise !== null) {
    if ('problem' in s.raise) blockers.push(`raise-limit: ${s.raise.problem}`);
    else if (!s.raise.plan.ok) blockers.push(`raise-limit: ${s.raise.plan.refusal}: ${s.raise.plan.message}`);
    else {
      const b = s.raise.plan.bounds;
      notes.push(
        `raise-limit: openTab on line ${s.raise.lineId} with ${RAISE_SELLER} at ${ccd(RAISE_TAB.limit)} CCD, raiseLimit to ${ccd(RAISE_TAB.raisedTo)} CCD (ceiling ${ccd(b.ceiling)}: policy ${ccd(b.policyMax)}, line headroom ${ccd(b.lineHeadroom)}, per-seller room ${ccd(b.perSellerRoom)}), closeTab by its wallet`,
      );
    }
  }
  // Each sending account once, with the legs it sends for.
  const byAccount = new Map<AccountName, string[]>();
  for (const [leg, name] of s.senders) byAccount.set(name, [...(byAccount.get(name) ?? []), leg]);
  for (const [name, forLegs] of byAccount) {
    const balance = await ctx.chain.balance(ACCOUNTS[name]);
    if (balance < MIN_SENDER_BALANCE) blockers.push(`${forLegs.join(', ')}: ${name} holds ${ccd(balance)} CCD, under ${ccd(MIN_SENDER_BALANCE)} CCD`);
    else notes.push(`${forLegs.join(', ')}: ${name} holds ${ccd(balance)} CCD`);
    const file = keyFileOf(name, ctx.env, ctx.paths.keysDir);
    if (!existsSync(file)) blockers.push(`${forLegs.join(', ')}: no key file for ${name} at ${file}`);
  }
  if (s.raise !== null && !('problem' in s.raise)) {
    for (const dir of [ctx.paths.buyerKeyDir, ctx.paths.sellerKeyDir]) if (!existsSync(dir)) blockers.push(`raise-limit: no keyd key directory ${dir}`);
  }
  return { blockers, notes };
}

export async function dryRunContractOps(env: NodeJS.ProcessEnv, legs: readonly OpsLeg[], named: bigint | null): Promise<DryRunResult> {
  const ctx = context(env);
  log('contract-ops dry run (sends nothing)', { bureau: bureauText, legs, labelled: 'CI' });
  step('dry run');
  if (env.GITHUB_ACTIONS === 'true') return { ready: false, notes: ['contract-ops runs locally only: CI holds none of its keys'] };
  await assertTestnetGenesis(ctx.grpc);
  const s = await survey(ctx, legs, named);
  const { blockers, notes } = await readiness(ctx, s);
  return { ready: blockers.length === 0, notes: [...blockers.map((b) => `BLOCKER ${b}`), ...notes] };
}

// ---------------------------------------------------------------------------------------------
// Execute

const closeLineUpdate = (owner: string, lineId: bigint): ContractUpdate => ({
  sender: owner,
  contract: BUREAU,
  receiveName: 'tab_bureau.closeLine',
  parameter: encodeCloseLineParams(lineId),
  amount: 0n,
});

/**
 * `signer`, running `beforeSend` with each transaction it signs before the transaction is returned
 * to be sent: a hash that cannot be recorded is never sent.
 */
function noting(signer: OwnerSigner, beforeSend: (txHash: string) => Promise<void>): OwnerSigner {
  return {
    address: signer.address,
    signUpdate: async (update, opts) => {
      const signed = await signer.signUpdate(update, opts);
      await beforeSend(signed.txHash);
      return signed;
    },
  };
}

/**
 * Signs `update` with `name`'s key file, notes it in the partial record (`what` says what it is),
 * sends it and returns the finalized facts.
 */
async function send(ctx: Ctx, name: AccountName, what: string, update: Omit<ContractUpdate, 'sender'>, signer?: KeyFileOwnerSigner): Promise<TxFacts> {
  const own = signer ?? (await KeyFileOwnerSigner.fromFile(keyFileOf(name, ctx.env, ctx.paths.keysDir)));
  try {
    expectEqual(own.address, ACCOUNTS[name], `the key file of ${name}`);
    const recorded = noting(own, async (hash) => {
      ctx.sent.push({ hash, kind: kindOfEntrypoint(update.receiveName), sender: name, what });
      await ctx.persist();
    });
    const sent = await submitUpdate({ ...update, sender: ACCOUNTS[name] }, { chain: ctx.onboard, signer: recorded, finalizationTimeoutMs: 180_000 });
    expectThat(sent.kind === 'sent', `${update.receiveName} was not sent`);
    const facts = await ctx.chain.tx(sent.outcome.txHash);
    expectThat(facts.ok, `${update.receiveName} ${facts.hash} failed`);
    return facts;
  } finally {
    if (signer === undefined) own.destroy();
  }
}

async function requireKey(daemon: KeydDaemon, publicKey: string, what: string): Promise<KeyInfo> {
  const key = findKey(await keysOf(daemon), publicKey);
  expectThat(key !== null, `no keyd key with public key ${publicKey} (${what}) in keyd "${daemon.label}"`);
  return key;
}

export interface OpsRunResult {
  readonly runId: string;
  readonly bundleFile: string;
  readonly summaryFile: string;
}

export async function runContractOps(env: NodeJS.ProcessEnv, legs: readonly OpsLeg[], named: bigint | null): Promise<OpsRunResult> {
  const startedAt = new Date();
  const runId = opsRunIdFor(startedAt);
  const ctx = context(env);
  const genesis = testnetGenesis();
  log('contract-ops', { runId, bureau: bureauText, legs, labelled: 'CI' });
  const done: OpsLegsDone = { close: null, prune: null, raise: null };
  const tabs: { tabId: bigint; openTx: string; settlements: string[] }[] = [];
  const label = `CI contract operations on testnet: ${legs.join(', ')} (CI accounts and lines only)`;
  /** Writes the record's two files (each atomically): the complete record, or the partial one. */
  const writeRecord = async (partial: PartialRun | null): Promise<{ bundle: EvidenceBundle; bundleFile: string; summaryFile: string }> => {
    const names = recordFiles(runId, partial !== null);
    const bundle = opsBundle({ runId, label, genesis, bureau: BUREAU, generatedAt: new Date().toISOString(), txs: ctx.txs, sent: ctx.sent, tabs, partial });
    const summary = opsMarkdown({ runId, startedAt, txs: ctx.txs, legs: done, ...(partial === null ? {} : { partial: { ...partial, sent: ctx.sent } }) });
    await fsp.mkdir(RUNS_DIR, { recursive: true });
    const bundleFile = path.join(RUNS_DIR, names.json);
    const summaryFile = path.join(RUNS_DIR, names.md);
    await writeAtomically(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`);
    await writeAtomically(summaryFile, summary);
    return { bundle, bundleFile, summaryFile };
  };
  ctx.persist = async () => {
    await writeRecord({ stoppedIn: stepName(), reason: IN_PROGRESS });
  };
  let complete = false;
  try {
    step('preflight');
    expectThat(env.GITHUB_ACTIONS !== 'true', 'contract-ops runs locally only: CI holds none of its keys');
    await assertTestnetGenesis(ctx.grpc);
    const s = await survey(ctx, legs, named);
    const { blockers, notes } = await readiness(ctx, s);
    for (const n of notes) log('plan', { note: n });
    expectThat(blockers.length === 0, `not ready: ${blockers.join('; ')}`);

    const pick = s.close?.pick ?? null;
    if (pick !== null && pick.line !== null) {
      step('close-line');
      const { lineId, purpose } = pick;
      const line = pick.line;
      const owner = accountName(accountAddressToBase58(line.owner));
      expectThat(owner !== null, `line ${lineId}'s owner is not a team account`);
      const key = { kind: 'account', account: line.owner } as const;
      const before = await ctx.chain.standingOf(key);
      const facts = await send(ctx, owner, `closeLine ${lineId}: stale ${purpose ?? 'named'} CI line of ${owner}`, { contract: BUREAU, receiveName: 'tab_bureau.closeLine', parameter: encodeCloseLineParams(lineId), amount: 0n });
      expectThat(facts.bureauEvents.some((e) => e.type === 'LineClosed' && e.lineId === lineId), `closeLine ${lineId} logged no LineClosed`);
      const after = await ctx.chain.standingOf(key);
      const released = line.lineLimit - line.openTotal;
      expectEqual(before.openLimits - after.openLimits, released, `${owner}'s open limits released by closeLine ${lineId}`);
      expectEqual((await ctx.chain.lineOf(lineId))?.status, 'Closed', `line ${lineId} status`);
      measure(ctx, facts, 'closeLine', `closeLine ${lineId}: stale ${purpose ?? 'named'} CI line of ${owner}, ${ccd(released)} CCD released`, { sender: ACCOUNTS[owner], lineId: lineId.toString() });
      done.close = { lineId, purpose, owner, released, txHash: facts.hash };
      await ctx.persist();
    }

    if (s.prune !== null) {
      step('prune');
      // Read again: the closeLine above changed the owner's record.
      const nowMs = BigInt(Date.now());
      const targets = pruneTargets(await readStandings(ctx.chain), null, nowMs).filter((t) => t.effect !== 'skip');
      expectThat(targets.length > 0, 'no CI standing record is expired; pruneExpired would change nothing');
      const sender = targets[0]!.owner;
      const facts = await send(ctx, sender, `pruneExpired: ${targets.map((t) => t.owner).join(', ')}`, { contract: BUREAU, receiveName: 'tab_bureau.pruneExpired', parameter: encodePruneExpiredParams(targets.map((t) => t.key)), amount: 0n });
      expectEqual(facts.bureauEvents.length, 0, 'bureau events of pruneExpired');
      for (const t of targets) {
        const after = await ctx.chain.standingOf(t.key);
        const want = standingAfterPrune(t.before, facts.blockTime);
        expectThat(sameStanding(after, want), `${t.owner}'s record after pruneExpired is not what the rule makes of it`);
      }
      // The contract applies the rule at the block's time, so the record states the effects at that
      // time: a key the local clock took for expired may have been skipped.
      const results = pruneOutcomes(targets, facts.blockTime);
      const skipped = results.filter((r) => r.effect === 'skip').map((r) => r.owner);
      if (skipped.length > 0) log('pruneExpired skipped keys that were not expired at the block time', { skipped, blockTime: new Date(Number(facts.blockTime)).toISOString() });
      measure(ctx, facts, 'pruneExpired', `pruneExpired: ${results.map((r) => `${r.owner} ${r.effect}`).join(', ')}`, { sender: ACCOUNTS[sender] });
      done.prune = { sender, results, txHash: facts.hash };
      await ctx.persist();
    }

    if (s.raise !== null) {
      step('raise-limit');
      expectThat(!('problem' in s.raise), 'raise-limit is not ready');
      const r = s.raise as RaiseSurvey;
      const run = path.join(ctx.paths.stateDir, 'run');
      // keyd state of its own: this run signs agreements and a LimitV1, no voucher, so it shares no lane state.
      const state = path.join(ctx.paths.stateDir, 'contract-ops');
      const buyerKeyd = await startKeyd({ label: 'ops-buyer', keyDir: ctx.paths.buyerKeyDir, stateDir: path.join(state, 'keyd-buyer'), socketPath: path.join(run, 'ob.sock') });
      ctx.closers.push(() => buyerKeyd.stop());
      const sellerKeyd = await startKeyd({ label: 'ops-sellers', keyDir: ctx.paths.sellerKeyDir, stateDir: path.join(state, 'keyd-sellers'), socketPath: path.join(run, 'os.sock') });
      ctx.closers.push(() => sellerKeyd.stop());
      const buyerKey = await requireKey(buyerKeyd, BUYER.sessionPublicKey, 'the CI probe session key');
      const sellerKey = await requireKey(sellerKeyd, r.seller.sessionKey.publicKey, `${RAISE_SELLER} session key`);
      const sellerView = await ctx.chain.sellerOf(BigInt(r.seller.tokenId));
      expectThat(sellerView !== null, `${RAISE_SELLER} is not registered`);

      const nowMs = BigInt(Date.now());
      const agreement: TabAgreementV1 = {
        genesis,
        bureau: BUREAU,
        lineId: r.lineId,
        sellerToken: BigInt(r.seller.tokenId),
        // The seller's snapshot wallet; openTab also checks it is the agent's current wallet.
        sellerWallet: sellerView.wallet,
        limit: RAISE_TAB.limit,
        cycleMs: RAISE_TAB.cycleMs,
        graceMs: RAISE_TAB.graceMs,
        maxLanes: RAISE_TAB.maxLanes,
        priceScheduleHash: sellerView.policy.priceScheduleHash,
        // Commitments only (the contract checks neither): this CI tab was agreed by the run, not through a handshake.
        termsHash: sha256(utf8('opentab CI contract-ops: no seller terms document')),
        handshakeHash: sha256(utf8(`opentab CI contract-ops ${runId}: agreement signed in keyd without a handshake`)),
        nonce: randomBytes(8).readBigUInt64LE(0) >> 1n,
        expiry: nowMs + 10n * 60_000n,
      };
      // Opened before openTab: once the tab exists, the seller wallet can always close it again.
      const sellerWallet = await KeyFileOwnerSigner.fromFile(keyFileOf('CI_SELLER1_WALLET', ctx.env, ctx.paths.keysDir));
      ctx.closers.push(() => sellerWallet.destroy());
      expectEqual(sellerWallet.address, ACCOUNTS.CI_SELLER1_WALLET, 'the key file of CI_SELLER1_WALLET');
      const buyerSig = await buyerKeyd.client.buyer(buyerKey.name).signAgreement(agreement);
      const sellerSig = await sellerKeyd.client.seller(sellerKey.name).signAgreement(agreement);
      const openFacts = await send(ctx, 'CI_WALLET', `openTab on CI line ${r.lineId} with ${RAISE_SELLER} at ${ccd(RAISE_TAB.limit)} CCD`, { contract: BUREAU, receiveName: 'tab_bureau.openTab', parameter: encodeOpenTabParams({ agreement, buyerSig, sellerSig }), amount: 0n });
      const opened = openFacts.bureauEvents.find((e) => e.type === 'TabOpened');
      expectThat(opened?.type === 'TabOpened' && opened.lineId === r.lineId, 'openTab logged no TabOpened for the default CI line');
      const tabId = opened.tabId;
      measure(ctx, openFacts, 'openTab', `openTab ${tabId} on CI line ${r.lineId} with ${RAISE_SELLER} at ${ccd(RAISE_TAB.limit)} CCD, sent by CI_WALLET (agreement signed in keyd, no handshake)`, { sender: ACCOUNTS.CI_WALLET, tabId: tabId.toString() });
      tabs.push({ tabId, openTx: openFacts.hash, settlements: [] });

      let closed = false;
      try {
        const lineBefore = await ctx.chain.lineOf(r.lineId);
        const raised = await raiseTabLimit({
          reads: ctx.chain,
          signer: sellerKeyd.client.seller(sellerKey.name),
          submit: async (parameter) => ({
            txHash: (await send(ctx, 'CI_SELLER1_WALLET', `raiseLimit tab ${tabId} to ${ccd(RAISE_TAB.raisedTo)} CCD`, { contract: BUREAU, receiveName: 'tab_bureau.raiseLimit', parameter, amount: 0n }, sellerWallet)).hash,
          }),
          genesis,
          bureau: BUREAU,
          tabId,
          newLimit: RAISE_TAB.raisedTo,
          // The seller SDK raises only a tab with an on-time, acked settlement by default. This CI tab
          // is fresh: the leg exercises the entrypoint, and says so in its record.
          policy: { requireAckedSettlement: false },
        });
        const raiseFacts = await ctx.chain.tx(raised.txHash);
        expectEqual(raiseFacts.bureauEvents.length, 0, 'bureau events of raiseLimit');
        const tabAfter = await ctx.chain.tabOf(tabId);
        expectEqual(tabAfter?.limit, RAISE_TAB.raisedTo, `tab ${tabId} limit after raiseLimit`);
        const lineAfter = await ctx.chain.lineOf(r.lineId);
        expectEqual((lineAfter?.openTotal ?? 0n) - (lineBefore?.openTotal ?? 0n), RAISE_TAB.raisedTo - RAISE_TAB.limit, `line ${r.lineId} open total moved by the raise`);
        expectThat(bytesEqual(raised.signed.limit.genesis, genesis), 'the LimitV1 names testnet');
        measure(ctx, raiseFacts, 'raiseLimit', `raiseLimit tab ${tabId}: ${ccd(RAISE_TAB.limit)} -> ${ccd(RAISE_TAB.raisedTo)} CCD, LimitV1 signed by ${RAISE_SELLER}'s key in keyd, sent by CI_SELLER1_WALLET`, { sender: ACCOUNTS.CI_SELLER1_WALLET });

        const closeFacts = await send(ctx, 'CI_SELLER1_WALLET', `closeTab ${tabId}`, { contract: BUREAU, receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(tabId), amount: 0n }, sellerWallet);
        expectThat(closeFacts.bureauEvents.some((e) => e.type === 'TabClosed' && e.tabId === tabId), `closeTab ${tabId} logged no TabClosed`);
        closed = true;
        measure(ctx, closeFacts, 'closeTab', `closeTab ${tabId} by ${RAISE_SELLER}'s wallet: the raise leg's tab, ${ccd(RAISE_TAB.raisedTo)} CCD released`, { sender: ACCOUNTS.CI_SELLER1_WALLET, tabId: tabId.toString() });
        done.raise = {
          tabId,
          lineId: r.lineId,
          sellerToken: r.seller.tokenId,
          from: RAISE_TAB.limit,
          to: RAISE_TAB.raisedTo,
          bounds: raised.plan.bounds,
          nonce: raised.signed.limit.nonce,
          expiry: raised.signed.limit.expiry,
          sellerKey: r.seller.sessionKey.publicKey,
        };
        await ctx.persist();
      } finally {
        if (!closed) {
          // Leave the line as it was: the seller side may close an Active tab at once.
          try {
            const left = await ctx.chain.tabOf(tabId);
            if (left?.status === 'Active') {
              const what = `closeTab ${tabId} by ${RAISE_SELLER}'s wallet after the raise leg stopped`;
              const facts = await send(ctx, 'CI_SELLER1_WALLET', what, { contract: BUREAU, receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(tabId), amount: 0n }, sellerWallet);
              measure(ctx, facts, 'closeTab', what, { sender: ACCOUNTS.CI_SELLER1_WALLET, tabId: tabId.toString() });
            }
          } catch (e) {
            log('closing the raise leg tab failed; the golden path closes tabs left open on the line', { tabId, error: e instanceof Error ? e.message : String(e) });
          }
        }
      }
    }

    step('evidence');
    const { bundle, bundleFile, summaryFile } = await writeRecord(null);
    complete = true;
    const stale = recordFiles(runId, true);
    for (const name of [stale.json, stale.md]) await fsp.rm(path.join(RUNS_DIR, name), { force: true });
    log('evidence written', { bundle: path.relative(REPO_ROOT, bundleFile), summary: path.relative(REPO_ROOT, summaryFile) });

    step('verify demo');
    const report = await verifyDemo({ chain: new GrpcVerifyChain(ctx.grpc, BUREAU), bureau: BUREAU, anchorAccount: TESTNET_ANCHOR_ACCOUNT, genesis }, bundle, { deadlineMs: 180_000 });
    if (!report.ok) process.stdout.write(`${renderReport(report)}\n`);
    expectThat(report.ok, 'opentab verify demo did not pass on the run record');
    log('verify demo passed', { bundle: path.relative(REPO_ROOT, bundleFile) });
    return { runId, bundleFile, summaryFile };
  } catch (e) {
    // Every hash that went out is kept: the partial record now says where and why the run stopped.
    if (!complete && ctx.sent.length > 0) {
      const stoppedIn = stepName();
      try {
        const partial = await writeRecord({ stoppedIn, reason: e instanceof Error ? e.message : String(e) });
        log('partial record written', { stoppedIn, sent: ctx.sent.length, bundle: path.relative(REPO_ROOT, partial.bundleFile), summary: path.relative(REPO_ROOT, partial.summaryFile) });
      } catch (writeError) {
        log('the partial record could not be written; the transactions sent are', { sent: ctx.sent.map((t) => t.hash), error: writeError instanceof Error ? writeError.message : String(writeError) });
      }
    }
    throw e;
  } finally {
    for (const close of ctx.closers.reverse()) {
      try {
        await close();
      } catch (e) {
        log('close failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
