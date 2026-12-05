/**
 * The P0 golden path on Concordium testnet, against the live tab_bureau <13064,0>. CI-flagged
 * throughout: the buyer is the CI probe agent 1307, the sellers are CI agents under
 * ci.opentab.invalid, and the line is attested by the flagged CI attestor.
 *
 *  1. preflight: the node's genesis is testnet; agent 1307 and its session key are as recorded;
 *  2. setup (idempotent): the two CI sellers and the CI line, reused when they exist;
 *  3. services: facilitator, upstream, two tab-gates, the buyer client, all local;
 *  4. tab A with seller 1: handshake, sponsored openTab from CI_WALLET, 400 calls on 16 lanes with
 *     the wallet nonce unchanged, settleTab (OnTime, acked) forwarding exactly the amount due;
 *  5. one x402 exact CCD payment to seller 2, payTo = its registry agentWallet;
 *  6. tab D with seller 1 on a one-minute cycle: calls, no payment, 403 past_due after grace, the
 *     gate's reporter relays reportDefault once the window opens, check_spend NoGo, seller 2 refuses
 *     a fresh handshake with 403 owner_defaulted (timed, recorded as curl). While tab D waits for its
 *     report window, tab B: seller 1 through its local agent front (TEST ONLY card), the handshake
 *     over A2A, calls over HTTP through the agent's edge and over MCP (@opentab/mcp's buyer proxy in
 *     process), settled (OnTime, acked) and closed;
 *  7. cure: settleTab of the defaulted amount, DefaultCured, check_spend Go;
 *  8. both tabs closed by seller 1's wallet, so the line starts the next run clean;
 *  9. the evidence bundle (e2e/runs/<id>.json) and its Markdown companion, then `verify demo`.
 *
 * A run that stops after tab D's report and before its cure cures the default in its `finally`,
 * while its services still run (cure.ts): in CI nothing else could cure it later.
 *
 * Optional legs (cli.ts; local runs only, never in CI):
 *
 * - cap-step (after the exact payment, while CI_OWNER is clean and k = 0): with CI seller 3, two
 *   100 CCD tabs on PROBE2's cap line, the first settled without a CloseAck (no CapStepped), the
 *   second with one (CapStepped, k = 1);
 * - drp (with the default leg): CI_OWNER2's agent PROBE3 defaults on a tab with seller 1 too; once
 *   both reports are final, seller 1 asks a local Bureau for a DRP-1 pack with a DrpRequestV1 signed
 *   in keyd, the Bureau anchors its root from ANCHOR, and `drp verify` recomputes it; both defaults
 *   are cured afterwards;
 * - rejected-open-line (while CI_OWNER is flagged): openLine for CI_OWNER's second agent PROBE2,
 *   which the bureau must reject with Flagged (-7316).
 *
 * Every expectation fails closed at the first miss (ExpectationError names the step).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import type { Tab } from '@opentab/client';
import type { LineView } from '@opentab/codec';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  acceptSigningBytes,
  agreementHash,
  bytesEqual,
  closeAckFor,
  CloseAckV1Codec,
  decodeVoucherV1,
  ed25519Verify,
  encodeCloseTabParams,
  formatContractAddress,
  fromHex,
  helloSigningBytes,
  isFlagged,
  sha256,
  TabAgreementV1Codec,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { type ClaimantPack, DrpClaimantError, requestDrpPack } from '@opentab/drp';
import { type BadgeVerifier, HandshakeError, type HandshakeOutcome, registryAdapters } from '@opentab/handshake';
import { DEFAULT_HANDSHAKE, type HandshakeChecks, type HandshakeLimits, handshakeLimits } from '@opentab/tab-gate';
import { KeyFileAccountSigner, type KeyInfo } from '@opentab/keyd';
import { GrpcVerifyChain, renderReport, TESTNET_ANCHOR_ACCOUNT, type TxKind, verifyDemo, verifyReceipts } from '@useopentab/cli';
import { createTestnetGrpcClient } from '@opentab/registry';
import { Chain, type TxFacts } from './chain.js';
import type { Leg, RunOptions } from './cli.js';
import { cureEarlierDefault, cureLeftDefaults, type LeftDefault } from './cure.js';
import {
  type AccountName,
  ACCOUNTS,
  BUREAU,
  BUYER,
  type BuyerAgentDef,
  CAP_LINE_TERMS,
  CAP_PRICE,
  CAP_PRICES,
  CAP_TAB,
  CCD,
  CI_ATTESTOR,
  DEFAULT_TAB,
  defaultPaths,
  EXACT_PRICE,
  FLAGGED_REJECT_CODE,
  HAPPY_TAB,
  keyFileOf,
  LINE_TERMS,
  OWNER2_LINE_TERMS,
  type Paths,
  PRICE,
  PROBE2,
  PROBE3,
  QUOTE_TOOL,
  type SellerDef,
  SELLER3,
  SELLERS,
  TAB_B,
} from './config.js';
import {
  ccd,
  curlOf,
  evidenceBundle,
  explorerAccount,
  explorerInstance,
  explorerTx,
  mcpCallsOf,
  originText,
  receiptLog,
  runIdFor,
  runLabel,
  type RunOrigin,
  runOrigin,
  runPrefix,
  type RunMeasurements,
  type TxMeasure,
  type WireRecord,
} from './evidence.js';
import type { DryRunResult } from './cli.js';
import { expectEqual, expectThat, log, sleep, step, until } from './expect.js';
import { assertTestnetGenesis, testnetNode } from './grpc.js';
import { autoTargetOf, startFront } from './front.js';
import { againWhileKeydUnavailable, existingKeyd, findKey, type KeydDaemon, keysOf, privateDir, startKeyd } from './keyd.js';
import { drpCase, runDrpVerify, savePack, sendRefusedOpenLine, startBureau } from './legs.js';
import { startMcpBuyer, toolReceiptProblem } from './mcpBuyer.js';
import { decideP1, type ObservedBadge, observedLine, type P1Decision } from './p1.js';
import {
  type BuyerRecord,
  type CiRecord,
  emptyCiRecord,
  type ExtraLinePurpose,
  type ExtraLineRecord,
  mergeBySlug,
  mergeExtraLine,
  readCiRecord,
  type SellerRecord,
  writeCiRecord,
} from './record.js';
import { reporterLoop } from './reporterLoop.js';
import { type BuyerHandle, type GateHandle, sponsoredSender, startBuyer, startFacilitator, startGate, startUpstream } from './services.js';
import {
  bureauText,
  buyerProblem,
  ciLines,
  closeCiLine,
  type LineSpec,
  lineUsable,
  lineUsableFor,
  onboardBuyer,
  onboardSeller,
  openCiLine,
  pricesFor,
  renewalProblem,
  sellerProblem,
  sponsoredRegisterSeller,
} from './setup.js';
import { type TabTransport, tabBPlan, transportsMarkdown, withTransports } from './transports.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RECORD_FILE = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet-ci.json');
const RUNS_DIR = path.join(REPO_ROOT, 'e2e', 'runs');
const SCRIPT = 'e2e/testnet/golden-path.ts';

/** The commit the repository is at and whether tracked files changed (read-only `git`), or null without git. */
function localCommit(): { commit: string; dirty: boolean } | null {
  try {
    const git = (args: string[]): string => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
    return { commit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain', '--untracked-files=no']) !== '' };
  } catch {
    return null;
  }
}

/** Names a payer account for labels: the team account's name, else the address. */
function nameOf(address: string | null): string {
  if (address === null) return 'nobody';
  const found = (Object.entries(ACCOUNTS) as [AccountName, string][]).find(([, a]) => a === address);
  return found?.[0] ?? address;
}

interface RunContext {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly chain: Chain;
  readonly env: NodeJS.ProcessEnv;
  readonly paths: Paths;
  readonly ci: boolean;
  readonly txs: TxMeasure[];
  readonly closers: (() => Promise<void> | void)[];
}

/** The run cured `tabId` itself: `finally` has nothing left to cure on it. */
function dropLeftDefault(list: LeftDefault[], tabId: bigint): void {
  const i = list.findIndex((t) => t.tabId === tabId);
  if (i >= 0) list.splice(i, 1);
}

/** Records a transaction of the run with its measured energy and fee. */
function measure(ctx: RunContext, facts: TxFacts, kind: TxKind, what: string, expect: TxMeasure['expect'], reused = false): TxMeasure {
  const m: TxMeasure = {
    hash: facts.hash,
    kind,
    what,
    energy: facts.energy,
    feeMicroCcd: facts.costMicroCcd,
    feePayer: nameOf(facts.sponsor ?? facts.sender),
    ...(expect === undefined ? {} : { expect }),
    reused,
  };
  ctx.txs.push(m);
  log('tx', { kind, what, hash: facts.hash, explorer: explorerTx(facts.hash), energy: facts.energy, fee: ccd(facts.costMicroCcd), payer: m.feePayer });
  return m;
}

/**
 * One paid call. keyd refuses with `unavailable`, signing nothing, when it cannot read the tab from
 * the node (a transient node failure); such a call is simply made again. A client-side keyd timeout
 * is not retried: keyd may still sign that voucher.
 */
function paidCall(tab: Tab, url: string): Promise<number> {
  return againWhileKeydUnavailable(async () => {
    const res = await tab.fetch(url);
    await res.arrayBuffer();
    return res.status;
  });
}

/**
 * Runs `count` calls through `tab` with `workers` concurrent callers; returns the statuses in order
 * of completion. The first call runs alone, so keyd reads the new tab's terms from the node once
 * instead of once per lane.
 */
async function burst(tab: Tab, base: string, count: number, workers: number, tag: string): Promise<number[]> {
  const statuses: number[] = [];
  if (count === 0) return statuses;
  statuses.push(await paidCall(tab, `${base}/v1/quote?i=${tag}-0`));
  let next = 1;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        statuses.push(await paidCall(tab, `${base}/v1/quote?i=${tag}-${i}`));
      }
    }),
  );
  return statuses;
}

/** The decoded vouchers of the receipted calls of `tabId` on the wire. */
function voucherTimes(wire: readonly WireRecord[], tabId: bigint): bigint[] {
  const out: bigint[] = [];
  for (const r of wire) {
    if (r.status !== 200 || r.paymentSignature === null || r.paymentResponse === null) continue;
    const sig = JSON.parse(Buffer.from(r.paymentSignature, 'base64').toString('utf8')) as { payload?: { tabId?: string; voucher?: string } };
    if (sig.payload?.tabId !== tabId.toString() || typeof sig.payload.voucher !== 'string') continue;
    out.push(decodeVoucherV1(fromHex(sig.payload.voucher)).issuedAt);
  }
  return out;
}

/** Sets up (or re-checks) one CI seller of the optional legs; returns its record and whether it was created now. */
async function setupExtraSeller(ctx: RunContext, record: CiRecord, def: SellerDef): Promise<{ rec: SellerRecord; created: boolean }> {
  const existing = record.sellers.find((s) => s.slug === def.slug) ?? null;
  const problem = existing === null ? 'not set up yet' : await sellerProblem(ctx.chain, existing, def);
  if (existing !== null && problem === null) {
    log('setup reused', { seller: def.slug, token: existing.tokenId });
    return { rec: existing, created: false };
  }
  log('setup needed', { seller: def.slug, problem });
  const { record: rec } = await onboardSeller(def, {
    grpc: ctx.grpc,
    keyFile: (name) => keyFileOf(name, ctx.env, ctx.paths.keysDir),
    sellerKeyDir: ctx.paths.sellerKeyDir,
    planDir: path.join(ctx.paths.stateDir, 'plans'),
  });
  const again = await sellerProblem(ctx.chain, rec, def);
  expectThat(again === null, `${def.slug} after onboarding: ${again}`);
  return { rec, created: true };
}

/** Sets up (or re-checks) one CI buyer agent of the optional legs. */
async function setupBuyer(ctx: RunContext, record: CiRecord, def: BuyerAgentDef): Promise<{ rec: BuyerRecord; created: boolean }> {
  const existing = record.buyers?.find((b) => b.slug === def.slug) ?? null;
  const problem = existing === null ? 'not set up yet' : await buyerProblem(ctx.chain, existing, def);
  if (existing !== null && problem === null) {
    log('setup reused', { buyer: def.slug, token: existing.tokenId });
    return { rec: existing, created: false };
  }
  log('setup needed', { buyer: def.slug, problem });
  const rec = await onboardBuyer(def, {
    grpc: ctx.grpc,
    keyFile: (name) => keyFileOf(name, ctx.env, ctx.paths.keysDir),
    buyerKeyDir: ctx.paths.buyerKeyDir,
    planDir: path.join(ctx.paths.stateDir, 'plans'),
  });
  const again = await buyerProblem(ctx.chain, rec, def);
  expectThat(again === null, `${def.slug} after onboarding: ${again}`);
  return { rec, created: true };
}

/**
 * Reuses the recorded extra line of `purpose` while it is usable for `spec`; otherwise closes it
 * (when Active without open tabs) and opens a new one with the CI attestor.
 */
async function setupExtraLine(
  ctx: RunContext,
  record: CiRecord,
  purpose: ExtraLinePurpose,
  spec: LineSpec,
  attestor: () => Promise<KeydDaemon>,
): Promise<{ lineId: bigint; rec: ExtraLineRecord; reused: boolean }> {
  const recorded = record.extraLines?.find((l) => l.purpose === purpose) ?? null;
  const nowMs = BigInt(Date.now());
  if (recorded !== null) {
    const line = await ctx.chain.lineOf(BigInt(recorded.lineId));
    if (lineUsableFor(line, spec, nowMs)) {
      log('setup reused', { line: recorded.lineId, purpose, validUntil: recorded.validUntil });
      return { lineId: BigInt(recorded.lineId), rec: recorded, reused: true };
    }
    // (The type guard above says nothing about a line that is not usable.)
    const stale = line as LineView | null;
    if (stale !== null && stale.status === 'Active' && stale.openTabs.length === 0 && accountAddressToBase58(stale.owner) === ACCOUNTS[spec.owner]) {
      const hash = await closeCiLine({ chain: ctx.chain, grpc: ctx.grpc, ownerKeyFile: keyFileOf(spec.owner, ctx.env, ctx.paths.keysDir), lineId: BigInt(recorded.lineId), owner: spec.owner });
      measure(ctx, await ctx.chain.tx(hash), 'closeLine', `closeLine ${recorded.lineId}: stale ${purpose} CI line`, { sender: ACCOUNTS[spec.owner], lineId: recorded.lineId });
    }
  }
  const attestorKeyd = await attestor();
  const attestorKey = await requireKey(attestorKeyd, CI_ATTESTOR.publicKey, 'the CI attestor');
  expectEqual(attestorKey.role, 'ci-attestor', 'CI attestor key role');
  const opened = await openCiLine({
    chain: ctx.chain,
    grpc: ctx.grpc,
    attestor: attestorKeyd.client.attestor(attestorKey.name),
    ownerKeyFile: keyFileOf(spec.owner, ctx.env, ctx.paths.keysDir),
    spec,
  });
  const line = await ctx.chain.lineOf(opened.lineId);
  expectThat(lineUsableFor(line, spec, BigInt(Date.now())), `the new ${purpose} line ${opened.lineId} is not usable`);
  return { lineId: opened.lineId, rec: { ...opened.record, purpose }, reused: false };
}

async function keydSetup(ctx: RunContext): Promise<{ buyer: KeydDaemon; sellers: KeydDaemon; attestor: () => Promise<KeydDaemon> }> {
  if (ctx.env.KEYD_SOCKET !== undefined && ctx.env.KEYD_SOCKET !== '') {
    const d = existingKeyd(ctx.env.KEYD_SOCKET);
    ctx.closers.push(() => d.stop());
    return { buyer: d, sellers: d, attestor: async () => d };
  }
  const run = path.join(ctx.paths.stateDir, 'run');
  const buyer = await startKeyd({ label: 'buyer', keyDir: ctx.paths.buyerKeyDir, stateDir: path.join(ctx.paths.stateDir, 'keyd-state-buyer'), socketPath: path.join(run, 'b.sock') });
  ctx.closers.push(() => buyer.stop());
  const sellers = await startKeyd({ label: 'sellers', keyDir: ctx.paths.sellerKeyDir, stateDir: path.join(ctx.paths.stateDir, 'keyd-state-sellers'), socketPath: path.join(run, 's.sock') });
  ctx.closers.push(() => sellers.stop());
  let attestor: KeydDaemon | null = null;
  return {
    buyer,
    sellers,
    attestor: async () => {
      if (attestor !== null) return attestor;
      const started = await startKeyd({
        label: 'attestor',
        keyDir: ctx.paths.attestorKeyDir,
        stateDir: path.join(ctx.paths.stateDir, 'keyd-state-attestor'),
        socketPath: path.join(run, 'a.sock'),
        // The CI attestor attests only the team's CI owner accounts (CI_OWNER2: the DRP leg).
        ciOwners: [BUYER.owner, ACCOUNTS.CI_OWNER2],
      });
      attestor = started;
      ctx.closers.push(() => started.stop());
      return started;
    },
  };
}

async function requireKey(daemon: KeydDaemon, publicKey: string, what: string): Promise<KeyInfo> {
  const key = findKey(await keysOf(daemon), publicKey);
  expectThat(key !== null, `no keyd key with public key ${publicKey} (${what}) in keyd "${daemon.label}"`);
  return key;
}

/** Sets up (or re-checks) the CI sellers; returns their records. */
async function setupSellers(ctx: RunContext, record: CiRecord): Promise<{ records: [SellerRecord, SellerRecord]; created: string[] }> {
  const created: string[] = [];
  const out: SellerRecord[] = [];
  for (const def of SELLERS) {
    const existing = record.sellers.find((s) => s.slug === def.slug) ?? null;
    const problem = existing === null ? 'not set up yet' : await sellerProblem(ctx.chain, existing, def);
    if (existing !== null && problem === null) {
      log('setup reused', { seller: def.slug, token: existing.tokenId });
      out.push(existing);
      continue;
    }
    expectThat(!ctx.ci, `${def.slug}: ${problem}. CI has no owner keys for setup: run the golden path locally once (e2e/testnet/README.md)`);
    log('setup needed', { seller: def.slug, problem });
    const { record: rec } = await onboardSeller(def, {
      grpc: ctx.grpc,
      keyFile: (name) => keyFileOf(name, ctx.env, ctx.paths.keysDir),
      sellerKeyDir: ctx.paths.sellerKeyDir,
      planDir: path.join(ctx.paths.stateDir, 'plans'),
    });
    const again = await sellerProblem(ctx.chain, rec, def);
    expectThat(again === null, `${def.slug} after onboarding: ${again}`);
    created.push(def.slug);
    out.push(rec);
  }
  return { records: out as [SellerRecord, SellerRecord], created };
}

/** What one tab-gate gets for the handshake's P1 checks. */
type GateP1 = { readonly checks: HandshakeChecks; readonly limits: HandshakeLimits };

/** The handshake's P1 checks for this run's tab-gates (p1.ts), with what their badge checks answered. */
interface RunP1 {
  readonly decision: P1Decision;
  /** The checks of the gate named `gate` (`seller 1`, ...), with adapters of its own; null: the P0 handshake only. */
  readonly gateFor: ((gate: string) => GateP1) | null;
  /** Every badge verdict the gates' checks returned during the run, each with its gate. */
  readonly observed: ObservedBadge[];
}

/**
 * Probes what the P1 checks would find for the CI buyer, the owners of `lineIds` and the policies of
 * the sellers `sellerTokens` (on the bureau), and decides. The probe has adapters of its own, and
 * so does each gate (cached as tab-gate's main.ts caches them), so every gate's first check is cold,
 * as a deployed gate's is.
 */
async function p1ForRun(grpc: ConcordiumGRPCNodeClient, chain: Chain, lineIds: readonly bigint[], sellerTokens: readonly bigint[]): Promise<RunP1> {
  const errorOf = (e: unknown): { error: string } => ({ error: e instanceof Error ? e.message : String(e) });
  const probe = registryAdapters({ client: grpc, bureau: BUREAU, cache: { ttlMs: 0 } });
  const badge = await probe.badges.verifyBadge(BUYER.token).catch(errorOf);
  const lines: { lineId: bigint; validUntil: bigint; expiries: readonly bigint[] | { error: string } }[] = [];
  for (const lineId of lineIds) {
    const view = await chain.lineOf(lineId);
    if (view !== null) lines.push({ lineId, validUntil: view.validUntil, expiries: await probe.credentials.credentialExpiries(view.owner).catch(errorOf) });
  }
  const sellers: { token: bigint; admitBadgeInvalid: boolean | { error: string } }[] = [];
  for (const token of sellerTokens) {
    const seller = await chain.sellerOf(token).catch(errorOf);
    sellers.push({ token, admitBadgeInvalid: seller === null ? { error: 'not registered with the bureau' } : 'error' in seller ? seller : seller.policy.admitBadgeInvalid });
  }
  const decision = decideP1({ badge, lines, sellers });
  const observed: ObservedBadge[] = [];
  if (!decision.badge) return { decision, gateFor: null, observed };
  const gateFor = (gate: string): GateP1 => {
    const adapters = registryAdapters({ client: grpc, bureau: BUREAU, cache: { ttlMs: DEFAULT_HANDSHAKE.cacheTtlMs } });
    const badges: BadgeVerifier = {
      verifyBadge: async (tokenId) => {
        const started = performance.now();
        const ms = (): number => Math.round(performance.now() - started);
        try {
          const v = await adapters.badges.verifyBadge(tokenId);
          observed.push({ gate, tokenId, valid: v.valid, error: null, ms: ms() });
          return v;
        } catch (e) {
          observed.push({ gate, tokenId, valid: null, error: errorOf(e).error, ms: ms() });
          throw e;
        }
      },
    };
    return { checks: { badges, ...(decision.credentials ? { credentials: adapters.credentials } : {}) }, limits: handshakeLimits(DEFAULT_HANDSHAKE) };
  };
  return { decision, gateFor, observed };
}

/** The buyer (CI probe agent 1307) is Active with its recorded owner and wallet, and its session key is bound Active in CIS-8. */
async function checkBuyer(chain: Chain): Promise<void> {
  const agent = await chain.registry.agentOf(BUYER.token);
  expectThat(agent !== null && agent.status === 'Active', `buyer agent ${BUYER.token} is not Active`);
  expectEqual(accountAddressToBase58(agent.ownerAccount), BUYER.owner, 'buyer agent owner');
  expectEqual(agent.agentWallet === null ? null : accountAddressToBase58(agent.agentWallet), BUYER.wallet, 'buyer agentWallet');
  const buyerKeyId = { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: fromHex(BUYER.sessionPublicKey, 32) };
  const reg = await chain.registry.ownerOfKey(buyerKeyId);
  expectThat(reg !== null && reg.status === 'Active' && accountAddressToBase58(reg.owner) === BUYER.owner, 'the probe session key is not bound Active to CI_OWNER in CIS-8');
}

/**
 * The handshake of `tab` is what both sides signed: the hello by the line key, the accept by the
 * seller's key, the agreement by both, and the agreement binds the transcript.
 */
function checkHandshake(h: HandshakeOutcome, buyerPub: Uint8Array, sellerPub: Uint8Array, tab: string, seller: string): void {
  expectThat(ed25519Verify(h.helloSig, helloSigningBytes(h.hello), buyerPub, { strict: true }), `${tab}: hello not signed by the line key`);
  expectThat(ed25519Verify(h.acceptSig, acceptSigningBytes(h.accept), sellerPub, { strict: true }), `${tab}: accept not signed by ${seller} key`);
  expectThat(TabAgreementV1Codec.verify(h.agreement, h.openTab.buyerSig, buyerPub, { strict: true }), `${tab}: agreement not signed by the line key`);
  expectThat(TabAgreementV1Codec.verify(h.agreement, h.openTab.sellerSig, sellerPub, { strict: true }), `${tab}: agreement not signed by ${seller} key`);
  expectThat(bytesEqual(h.agreement.handshakeHash, h.handshakeHash), `${tab}: agreement does not bind the handshake transcript`);
}

/**
 * The dry run (golden-path.ts without `--execute`): the read-only half of {@link runGoldenPath}.
 * It checks that the node is testnet and the buyer agent and its key are as recorded, and reports
 * which setup a run would reuse and what it would create or clean up first. It sends nothing,
 * starts no keyd or service, reads no key file and writes nothing.
 */
export async function dryRunGoldenPath(env: NodeJS.ProcessEnv = process.env, legs: readonly Leg[] = [], opts: RunOptions = {}): Promise<DryRunResult> {
  const ci = env.GITHUB_ACTIONS === 'true';
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) });
  const chain = new Chain(grpc);
  log('golden path dry run (sends nothing)', { bureau: bureauText, ci, labelled: 'CI' });

  step('dry run: preflight');
  const genesisHex = await assertTestnetGenesis(grpc);
  log('node is testnet', { genesis: genesisHex });
  await checkBuyer(chain);

  step('dry run: setup');
  const notes: string[] = [];
  let blocked = false;
  const record = await readCiRecord(RECORD_FILE);
  // The sellers a run would reuse; one it would set up gets SELLER_POLICY, which admits invalid badges.
  const reusedSellers: bigint[] = [];
  for (const def of SELLERS) {
    const existing = record?.sellers.find((s) => s.slug === def.slug) ?? null;
    const problem = existing === null ? 'not set up yet' : await sellerProblem(chain, existing, def);
    if (problem === null) {
      log('setup would be reused', { seller: def.slug, token: existing?.tokenId });
      if (existing !== null) reusedSellers.push(BigInt(existing.tokenId));
      continue;
    }
    notes.push(`${def.slug}: ${problem}; --execute would set it up (local run only)`);
    blocked ||= ci;
  }
  const nowMs = BigInt(Date.now());
  const lines = await ciLines(chain);
  const usable = lines.find((l) => lineUsable(l.line, nowMs));
  const recorded = record?.line ?? null;
  if (usable !== undefined && recorded !== null && BigInt(recorded.lineId) === usable.lineId) {
    log('setup would be reused', { line: usable.lineId.toString(), validUntil: recorded.validUntil });
    if (usable.line.openTabs.length > 0) notes.push(`line ${usable.lineId}: tabs ${usable.line.openTabs.join(',')} left open by an earlier run; --execute would close them (and cure a Defaulted one)`);
  } else {
    notes.push('no usable recorded CI line; --execute would open one (local run only)');
    blocked ||= ci;
  }
  if (opts.renewLine === true) {
    const validUntil = nowMs + LINE_TERMS.validForMs;
    const expiries = await registryAdapters({ client: grpc, bureau: BUREAU, cache: { ttlMs: 0 } }).credentials.credentialExpiries(accountAddressFromBase58(BUYER.owner));
    const problem = renewalProblem({ ci, lines, nowMs, expiries, validUntil });
    if (problem !== null) {
      notes.push(`--renew-line: BLOCKER: ${problem}`);
      blocked = true;
    } else {
      const closing = lines.filter((l) => l.line.status === 'Active').map((l) => `line ${l.lineId} (valid until ${new Date(Number(l.line.validUntil)).toISOString()})`);
      notes.push(`--renew-line: --execute would open a new CI line valid until ${new Date(Number(validUntil)).toISOString()} (180 days)${closing.length === 0 ? '' : `, then close ${closing.join(', ')}`}`);
    }
  }
  // What the run's tab-gates would do: P1 checks on once the CI buyer's badge is valid (never blocks).
  const p1 = await p1ForRun(grpc, chain, usable === undefined ? [] : [usable.lineId], reusedSellers);
  notes.push(`handshake P1 checks would be ${p1.gateFor === null ? 'OFF' : 'ON'} at the CI tab-gates: ${p1.decision.reason}`);
  // Checked here without a service: the front's card picks A2A, and the MCP tool is priced (transports.ts).
  notes.push(tabBPlan());
  if (legs.length > 0) {
    if (ci) {
      notes.push('the optional legs run locally only: CI holds none of their keys');
      blocked = true;
    }
    const want = (leg: Leg): boolean => legs.includes(leg);
    if (want('cap-step')) {
      const s3 = record?.sellers.find((x) => x.slug === SELLER3.slug) ?? null;
      const problem = s3 === null ? 'not set up yet' : await sellerProblem(chain, s3, SELLER3);
      if (problem === null) log('setup would be reused', { seller: SELLER3.slug, token: s3?.tokenId });
      else notes.push(`${SELLER3.slug}: ${problem}; --execute would set it up`);
    }
    const buyersWanted = [...(want('cap-step') || want('rejected-open-line') ? [PROBE2] : []), ...(want('drp') ? [PROBE3] : [])];
    const recs = new Map<string, BuyerRecord>();
    for (const def of buyersWanted) {
      const b = record?.buyers?.find((x) => x.slug === def.slug) ?? null;
      const problem = b === null ? 'not set up yet' : await buyerProblem(chain, b, def);
      if (problem === null && b !== null) {
        recs.set(def.slug, b);
        log('setup would be reused', { buyer: def.slug, token: b.tokenId });
      } else notes.push(`${def.slug}: ${problem}; --execute would set it up`);
    }
    const lineChecks: [ExtraLinePurpose, BuyerAgentDef, LineSpec['terms']][] = [
      ...(want('cap-step') ? [['cap-step', PROBE2, CAP_LINE_TERMS] as [ExtraLinePurpose, BuyerAgentDef, LineSpec['terms']]] : []),
      ...(want('drp') ? [['drp-owner2', PROBE3, OWNER2_LINE_TERMS] as [ExtraLinePurpose, BuyerAgentDef, LineSpec['terms']]] : []),
    ];
    for (const [purpose, def, terms] of lineChecks) {
      const b = recs.get(def.slug);
      const rec = record?.extraLines?.find((l) => l.purpose === purpose) ?? null;
      const usableExtra =
        b !== undefined &&
        rec !== null &&
        lineUsableFor(await chain.lineOf(BigInt(rec.lineId)), { buyerToken: BigInt(b.tokenId), owner: def.owner, sessionPublicKey: b.sessionKey.publicKey, terms }, nowMs);
      if (usableExtra) log('setup would be reused', { line: rec?.lineId, purpose });
      else notes.push(`${purpose} line: none usable; --execute would open one`);
    }
  }
  return { ready: !blocked, notes };
}

export interface RunResult {
  readonly runId: string;
  readonly bundleFile: string;
  readonly summaryFile: string;
  readonly passed: boolean;
}

export async function runGoldenPath(env: NodeJS.ProcessEnv = process.env, legs: readonly Leg[] = [], opts: RunOptions = {}): Promise<RunResult> {
  const startedAt = new Date();
  const has = (leg: Leg): boolean => legs.includes(leg);
  const runId = runIdFor(startedAt, legs.length > 0);
  const paths = defaultPaths(env);
  const ci = env.GITHUB_ACTIONS === 'true';
  // What produced the record: the GitHub run and its commit, or the local commit.
  const origin = runOrigin(env, localCommit);
  // Tabs this run let default and has not cured yet; `finally` cures them if the run stops (cure.ts).
  const leftDefaults: LeftDefault[] = [];
  const renewLine = opts.renewLine === true;
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) });
  const chain = new Chain(grpc);
  // Finalized-block streams: a client whose call deadline (which the web-sdk also applies to server
  // streams) does not cut the stream every 30 s.
  const streamGrpc = createTestnetGrpcClient({ timeoutMs: 6 * 3_600_000 });
  const ctx: RunContext = { grpc, chain, env, paths, ci, txs: [], closers: [] };
  const genesis = testnetGenesis();
  log('golden path', { runId, bureau: bureauText, ci, labelled: 'CI', legs, renewLine, origin });

  try {
    // 1. Preflight -------------------------------------------------------------------------------
    step('preflight');
    expectThat(!ci || legs.length === 0, 'the optional legs run locally only: CI holds none of their keys (e2e/testnet/README.md)');
    expectThat(!ci || !renewLine, '--renew-line runs locally only: CI never opens a line (e2e/testnet/README.md)');
    const genesisHex = await assertTestnetGenesis(grpc);
    log('node is testnet', { genesis: genesisHex });
    await privateDir(paths.stateDir);
    await privateDir(path.join(paths.stateDir, 'stores'));
    await checkBuyer(chain);

    // 2. Setup ------------------------------------------------------------------------------------
    step('setup: sellers');
    const record = (await readCiRecord(RECORD_FILE)) ?? emptyCiRecord(bureauText, SCRIPT);
    const { records: sellerRecs, created } = await setupSellers(ctx, record);
    // Optional legs: their agents are onboarded before keyd starts, so keyd serves their new keys.
    const seller3 = has('cap-step') ? await setupExtraSeller(ctx, record, SELLER3) : null;
    const probe2 = has('cap-step') || has('rejected-open-line') ? await setupBuyer(ctx, record, PROBE2) : null;
    const probe3 = has('drp') ? await setupBuyer(ctx, record, PROBE3) : null;
    if (seller3?.created === true) created.push(SELLER3.slug);
    if (probe2?.created === true) created.push(PROBE2.slug);
    if (probe3?.created === true) created.push(PROBE3.slug);
    const keyd = await keydSetup(ctx);
    const buyerKey = await requireKey(keyd.buyer, BUYER.sessionPublicKey, 'the CI probe session key');
    expectEqual(buyerKey.role, 'buyer', 'probe key role');
    log('buyer key found', { keyd: keyd.buyer.label, keyName: buyerKey.name, publicKey: buyerKey.publicKey });
    const sellerKeys = await Promise.all(sellerRecs.map((s) => requireKey(keyd.sellers, s.sessionKey.publicKey, `${s.slug} session key`)));
    const seller3Key = seller3 === null ? null : await requireKey(keyd.sellers, seller3.rec.sessionKey.publicKey, 'ci-seller-3 session key');
    const probe2Key = probe2 === null ? null : await requireKey(keyd.buyer, probe2.rec.sessionKey.publicKey, 'ci-probe-2 session key');
    const probe3Key = probe3 === null ? null : await requireKey(keyd.buyer, probe3.rec.sessionKey.publicKey, 'ci-probe-3 session key');

    step('setup: line');
    const nowMs = BigInt(Date.now());
    const lines = await ciLines(chain);
    let lineId: bigint;
    let lineReused = true;
    const usable = lines.find((l) => lineUsable(l.line, nowMs));
    const recorded = record.line;
    if (renewLine) {
      // --renew-line: a new 180-day line first, then the old one closed, so a refused openLine
      // leaves the old line in place. Checked before anything is sent.
      const validUntil = nowMs + LINE_TERMS.validForMs;
      const expiries = await registryAdapters({ client: grpc, bureau: BUREAU, cache: { ttlMs: 0 } }).credentials.credentialExpiries(accountAddressFromBase58(BUYER.owner));
      const problem = renewalProblem({ ci: ctx.ci, lines, nowMs, expiries, validUntil });
      expectThat(problem === null, `--renew-line: ${problem}`);
      const attestorKeyd = await keyd.attestor();
      const attestorKey = await requireKey(attestorKeyd, CI_ATTESTOR.publicKey, 'the CI attestor');
      expectEqual(attestorKey.role, 'ci-attestor', 'CI attestor key role');
      const opened = await openCiLine({ chain, grpc, attestor: attestorKeyd.client.attestor(attestorKey.name), ownerKeyFile: keyFileOf('CI_OWNER', env, paths.keysDir) });
      lineId = opened.lineId;
      lineReused = false;
      record.line = opened.record;
      log('setup: CI line renewed', { line: lineId.toString(), validUntil: opened.record.validUntil, replaces: usable?.lineId.toString() ?? null });
      for (const old of lines.filter((l) => l.line.status === 'Active' && l.lineId !== lineId && l.line.openTabs.length === 0)) {
        const hash = await closeCiLine({ chain, grpc, ownerKeyFile: keyFileOf('CI_OWNER', env, paths.keysDir), lineId: old.lineId });
        measure(ctx, await chain.tx(hash), 'closeLine', `closeLine ${old.lineId}: CI line replaced by line ${lineId} (--renew-line)`, { sender: BUYER.owner, lineId: old.lineId.toString() });
      }
    } else if (usable !== undefined && recorded !== null && BigInt(recorded.lineId) === usable.lineId) {
      lineId = usable.lineId;
      log('setup reused', { line: lineId.toString(), validUntil: recorded.validUntil });
    } else {
      expectThat(!ctx.ci, 'no usable CI line is recorded; CI has no CI_OWNER setup run: run the golden path locally once');
      // Lines the run can no longer use keep their limits reserved under CI_OWNER until closed.
      for (const stale of lines.filter((l) => l.line.status === 'Active' && !lineUsable(l.line, nowMs))) {
        expectThat(stale.line.openTabs.length === 0, `stale CI line ${stale.lineId} still has open tabs ${stale.line.openTabs.join(',')}`);
        const hash = await closeCiLine({ chain, grpc, ownerKeyFile: keyFileOf('CI_OWNER', env, paths.keysDir), lineId: stale.lineId });
        measure(ctx, await chain.tx(hash), 'closeLine', `closeLine ${stale.lineId}: stale CI line`, { sender: BUYER.owner, lineId: stale.lineId.toString() });
      }
      const attestorKeyd = await keyd.attestor();
      const attestorKey = await requireKey(attestorKeyd, CI_ATTESTOR.publicKey, 'the CI attestor');
      expectEqual(attestorKey.role, 'ci-attestor', 'CI attestor key role');
      const opened = await openCiLine({ chain, grpc, attestor: attestorKeyd.client.attestor(attestorKey.name), ownerKeyFile: keyFileOf('CI_OWNER', env, paths.keysDir) });
      lineId = opened.lineId;
      lineReused = false;
      record.line = opened.record;
    }
    // Optional legs' lines: PROBE2's cap line (owner CI_OWNER) and PROBE3's CI line (owner CI_OWNER2).
    const capSpec: LineSpec | null =
      probe2 === null ? null : { buyerToken: BigInt(probe2.rec.tokenId), owner: 'CI_OWNER', sessionPublicKey: probe2.rec.sessionKey.publicKey, terms: CAP_LINE_TERMS };
    const owner2Spec: LineSpec | null =
      probe3 === null ? null : { buyerToken: BigInt(probe3.rec.tokenId), owner: 'CI_OWNER2', sessionPublicKey: probe3.rec.sessionKey.publicKey, terms: OWNER2_LINE_TERMS };
    const capLine = has('cap-step') && capSpec !== null ? await setupExtraLine(ctx, record, 'cap-step', capSpec, keyd.attestor) : null;
    const owner2Line = has('drp') && owner2Spec !== null ? await setupExtraLine(ctx, record, 'drp-owner2', owner2Spec, keyd.attestor) : null;

    // Keep every record a default run does not manage (seller 3, the extra buyers and lines).
    record.sellers = mergeBySlug(record.sellers, [...sellerRecs, ...(seller3 === null ? [] : [seller3.rec])]);
    const buyerRecs = [...(probe2 === null ? [] : [probe2.rec]), ...(probe3 === null ? [] : [probe3.rec])];
    if (buyerRecs.length > 0) record.buyers = mergeBySlug(record.buyers ?? [], buyerRecs);
    for (const l of [capLine, owner2Line]) if (l !== null) record.extraLines = mergeExtraLine(record.extraLines ?? [], l.rec);
    record.updatedAt = new Date().toISOString();
    if (!ctx.ci) await writeCiRecord(RECORD_FILE, record);
    const line = await chain.lineOf(lineId);
    expectThat(lineUsable(line, BigInt(Date.now())), `line ${lineId} is not a usable CI line`);
    expectThat(line.ci, `line ${lineId} is not flagged CI`);
    const standingKey = { kind: 'account' as const, account: accountAddressFromBase58(BUYER.owner) };
    const standing0 = await chain.standingOf(standingKey);
    if (standing0.openDefaults > 0) log('CI_OWNER has an open default from an earlier run; the cleanup step cures it', { openDefaults: standing0.openDefaults });

    // Setup transactions, for the bundle (created now or reused).
    for (const s of sellerRecs) {
      const fresh = created.includes(s.slug);
      const tag = fresh ? 'setup' : 'setup (reused)';
      for (const [kind, t] of [
        ['registerAgent', s.transactions.register],
        ['setAgentWallet', s.transactions.setAgentWallet],
        ['registerExternalKey', s.transactions.registerExternalKey],
        ['registerSeller', s.transactions.registerSeller],
      ] as const) {
        if (t === null) continue;
        measure(ctx, await chain.tx(t.hash), kind, `${tag}: ${kind} of CI ${s.slug} (token ${s.tokenId})`, { sender: s.owner }, !fresh);
      }
    }
    const lineRec = record.line;
    expectThat(lineRec !== null, 'no line record');
    const openLineFacts = await chain.tx(lineRec.openLine.hash);
    measure(ctx, openLineFacts, 'openLine', `${lineReused ? 'setup (reused)' : 'setup'}: openLine ${lineId}, CI line attested by the CI attestor`, { sender: BUYER.owner, lineId: lineId.toString() }, lineReused);
    if (seller3 !== null) {
      const s3 = seller3.rec;
      const tag = seller3.created ? 'setup' : 'setup (reused)';
      for (const [kind, t] of [
        ['registerAgent', s3.transactions.register],
        ['setAgentWallet', s3.transactions.setAgentWallet],
        ['registerExternalKey', s3.transactions.registerExternalKey],
        ['registerSeller', s3.transactions.registerSeller],
      ] as const) {
        if (t !== null) measure(ctx, await chain.tx(t.hash), kind, `${tag}: ${kind} of CI ${s3.slug} (token ${s3.tokenId}, 100 CCD tabs)`, { sender: s3.owner }, !seller3.created);
      }
    }
    for (const b of [probe2, probe3]) {
      if (b === null) continue;
      const tag = b.created ? 'setup' : 'setup (reused)';
      for (const [kind, t] of [
        ['registerAgent', b.rec.transactions.register],
        ['setAgentWallet', b.rec.transactions.setAgentWallet],
        ['registerExternalKey', b.rec.transactions.registerExternalKey],
      ] as const) {
        if (t !== null) measure(ctx, await chain.tx(t.hash), kind, `${tag}: ${kind} of CI buyer ${b.rec.slug} (token ${b.rec.tokenId})`, { sender: b.rec.owner }, !b.created);
      }
    }
    for (const l of [capLine, owner2Line]) {
      if (l === null) continue;
      measure(ctx, await chain.tx(l.rec.openLine.hash), 'openLine', `${l.reused ? 'setup (reused)' : 'setup'}: openLine ${l.lineId}, ${l.rec.purpose} CI line of token ${l.rec.buyerToken}`, { sender: l.rec.owner, lineId: l.lineId.toString() }, l.reused);
    }

    // 3. Services ---------------------------------------------------------------------------------
    // The handshake's P1 checks at the CI tab-gates: on once the CI buyer's badge is valid (p1.ts).
    step('services: handshake P1 checks');
    const gateSellers = [...sellerRecs.map((r) => BigInt(r.tokenId)), ...(seller3 !== null && seller3Key !== null ? [BigInt(seller3.rec.tokenId)] : [])];
    const p1 = await p1ForRun(grpc, chain, [lineId, ...(capLine === null ? [] : [capLine.lineId]), ...(owner2Line === null ? [] : [owner2Line.lineId])], gateSellers);
    if (p1.gateFor !== null) log('handshake P1 checks ON at the CI tab-gates', { badge: true, credentials: p1.decision.credentials, card: false, reason: p1.decision.reason });
    else log('handshake P1 checks OFF at the CI tab-gates: P0 handshake only (fallback)', { reason: p1.decision.reason });
    // Each gate has adapters of its own, as each deployed gate does.
    const gateP1 = (gate: string): { p1?: GateP1 } => (p1.gateFor === null ? {} : { p1: p1.gateFor(gate) });
    step('services');
    const facilitator = await startFacilitator({
      grpc,
      sponsorKeyFile: keyFileOf('SPONSOR', env, paths.keysDir),
      relayKeyFile: keyFileOf('SPONSOR2', env, paths.keysDir),
    });
    ctx.closers.push(() => facilitator.close());
    const upstream = await startUpstream();
    ctx.closers.push(() => upstream.close());
    // Seller 1's agent (TEST ONLY front, front.ts) on an origin of its own: it listens first, since
    // gate 1 answers the A2A hellos it relays. Tab B goes through it; tabs A and D dial gate 1.
    const front1 = await startFront({ sellerToken: BigInt(sellerRecs[0].tokenId) });
    ctx.closers.push(() => front1.close());
    const gates: GateHandle[] = [];
    for (const [i, s] of sellerRecs.entries()) {
      const g = await startGate({
        grpc,
        streamGrpc,
        sellerToken: BigInt(s.tokenId),
        payTo: s.agentWallet,
        signer: keyd.sellers.client.seller(sellerKeys[i]!.name),
        // Kept across runs, so a run can cure a default an earlier, interrupted run left behind.
        storePath: path.join(paths.stateDir, 'stores', `${s.slug}.sqlite`),
        upstreamUrl: upstream.url,
        facilitatorUrl: facilitator.url,
        ...gateP1(`seller ${i + 1}`),
        // HANDSHAKE_A2A_URL and MCP_TOOLS, as the hosted Meter's gate runs.
        ...(i === 0 ? { handshakeA2aUrl: front1.a2aUrl, mcp: { tools: [QUOTE_TOOL] } } : {}),
      });
      ctx.closers.push(() => g.close());
      gates.push(g);
    }
    const [gate1, gate2] = gates as [GateHandle, GateHandle];
    const [seller1, seller2] = sellerRecs;
    front1.attach(gate1.url);
    let gate3: GateHandle | null = null;
    if (seller3 !== null && seller3Key !== null) {
      const g = await startGate({
        grpc,
        streamGrpc,
        sellerToken: BigInt(seller3.rec.tokenId),
        payTo: seller3.rec.agentWallet,
        signer: keyd.sellers.client.seller(seller3Key.name),
        storePath: path.join(paths.stateDir, 'stores', `${SELLER3.slug}.sqlite`),
        upstreamUrl: upstream.url,
        facilitatorUrl: facilitator.url,
        prices: pricesFor(SELLER3),
        ...gateP1('seller 3'),
      });
      ctx.closers.push(() => g.close());
      gate3 = g;
    }
    const gateOfSeller = (token: bigint): GateHandle | undefined => {
      const i = sellerRecs.findIndex((r) => BigInt(r.tokenId) === token);
      if (i >= 0) return gates[i];
      return seller3 !== null && BigInt(seller3.rec.tokenId) === token ? (gate3 ?? undefined) : undefined;
    };
    const buyer: BuyerHandle = await startBuyer({
      grpc,
      lineId,
      signer: keyd.buyer.client.buyer(buyerKey.name),
      walletKeyFile: keyFileOf('CI_WALLET', env, paths.keysDir),
      facilitatorUrl: facilitator.url,
    });
    ctx.closers.push(() => buyer.wallet.destroy());
    // The optional legs' buyers: PROBE2 on its cap line (CI_PROBE2_WALLET), PROBE3 on CI_OWNER2's line (CI_PROBE3_WALLET).
    const extraBuyer = async (b: { rec: BuyerRecord } | null, key: KeyInfo | null, line: { lineId: bigint } | null, wallet: AccountName): Promise<BuyerHandle | null> => {
      if (b === null || key === null || line === null) return null;
      const h = await startBuyer({
        grpc,
        lineId: line.lineId,
        signer: keyd.buyer.client.buyer(key.name),
        walletKeyFile: keyFileOf(wallet, env, paths.keysDir),
        facilitatorUrl: facilitator.url,
        buyer: { token: BigInt(b.rec.tokenId), wallet: ACCOUNTS[wallet] },
      });
      ctx.closers.push(() => h.wallet.destroy());
      return h;
    };
    const capBuyer = await extraBuyer(probe2, probe2Key, capLine, 'CI_PROBE2_WALLET');
    const owner2Buyer = await extraBuyer(probe3, probe3Key, owner2Line, 'CI_PROBE3_WALLET');
    const sender = sponsoredSender(grpc, facilitator.url);

    // Tabs left open by an earlier run that stopped early: seller 1's wallet closes them.
    step('cleanup of earlier tabs');
    const sellerWallets = new Map<string, KeyFileAccountSigner>();
    const sellerWallet = async (address: string): Promise<KeyFileAccountSigner> => {
      const known = sellerWallets.get(address);
      if (known !== undefined) return known;
      const name = nameOf(address);
      expectThat(name === 'CI_SELLER1_WALLET' || name === 'CI_SELLER2_WALLET' || name === 'CI_SELLER3_WALLET', `tab seller wallet ${address} is not a CI seller wallet`);
      const signer = await KeyFileAccountSigner.fromFile(keyFileOf(name, env, paths.keysDir));
      sellerWallets.set(address, signer);
      ctx.closers.push(() => signer.destroy());
      return signer;
    };
    const closeBySeller = async (tabId: bigint, why: string): Promise<TxFacts> => {
      const tab = await chain.tabOf(tabId);
      expectThat(tab !== null, `tab ${tabId} does not exist`);
      const wallet = await sellerWallet(accountAddressToBase58(tab.sellerWallet));
      const sent = await sender.submit(wallet, 'closeTab', encodeCloseTabParams(tabId));
      const facts = await chain.tx(sent.txHash);
      expectThat(facts.ok && facts.bureauEvents.some((e) => e.type === 'TabClosed' && e.tabId === tabId), `closeTab ${tabId} logged no TabClosed`);
      expectEqual(facts.sender, wallet.address, `closeTab ${tabId} sender`);
      measure(ctx, facts, 'closeTab', `closeTab ${tabId} by seller wallet: ${why}`, { sender: wallet.address, tabId: tabId.toString() });
      return facts;
    };
    /** Closes the tabs an earlier run left open on a line, curing a Defaulted one first through `owner`'s buyer client. */
    const cleanupLine = async (lineTabs: readonly bigint[], owner: BuyerHandle, wallet: string): Promise<void> => {
    for (const tabId of lineTabs) {
      const tab = await chain.tabOf(tabId);
      expectThat(tab !== null, `open tab ${tabId} is missing`);
      if (tab.status === 'Defaulted') {
        // An earlier run stopped between its default and its cure: cure it now from the buyer's
        // keyd lane state and the seller gate's receipt store (both kept in the state directory).
        const gate = gateOfSeller(tab.sellerToken);
        expectThat(gate !== undefined, `Defaulted tab ${tabId} is with seller ${tab.sellerToken}, which is not a CI seller`);
        // Without them here (a CI run's went with its runner) the step fails with the remedy.
        const cured = await cureEarlierDefault(tabId, async () => {
          const attached = await owner.client.attach(tabId, { url: gate.url, maxPricePerCall: tab.sellerToken === BigInt(seller3?.rec.tokenId ?? -1) ? CAP_PRICE : PRICE });
          return attached.settle({ through: 'current' });
        });
        const facts = await chain.tx(cured.txHash);
        expectThat(facts.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabId), `the recovery settlement of tab ${tabId} logged no DefaultCured`);
        measure(ctx, facts, 'settleTab', `settleTab ${tabId}: cure of a default left by an earlier interrupted run, ${ccd(cured.amount)} CCD`, {
          sender: wallet,
          tabId: tabId.toString(),
          amountMicroCcd: cured.amount.toString(),
        });
      }
      await closeBySeller(tabId, 'left open by an earlier run');
    }
    };
    await cleanupLine(line.openTabs, buyer, BUYER.wallet);
    if (capLine !== null && capBuyer !== null) await cleanupLine((await chain.lineOf(capLine.lineId))?.openTabs ?? [], capBuyer, ACCOUNTS.CI_PROBE2_WALLET);
    if (owner2Line !== null && owner2Buyer !== null) await cleanupLine((await chain.lineOf(owner2Line.lineId))?.openTabs ?? [], owner2Buyer, ACCOUNTS.CI_PROBE3_WALLET);
    const standingClean = await chain.standingOf(standingKey);
    expectEqual(standingClean.openDefaults, 0, "CI_OWNER's open defaults after the cleanup");
    const owner2Key = { kind: 'account' as const, account: accountAddressFromBase58(ACCOUNTS.CI_OWNER2) };
    if (owner2Line !== null) expectEqual((await chain.standingOf(owner2Key)).openDefaults, 0, "CI_OWNER2's open defaults after the cleanup");

    // Spike S3, sponsored half: ctx.policies() inside a sponsored transaction (needs the seller owner's key).
    step('S3: sponsored registerSeller');
    const ownerKeyFile = keyFileOf('CI_SELLER_OWNER', env, paths.keysDir);
    if (existsSync(ownerKeyFile)) {
      const hash = await sponsoredRegisterSeller({ grpc, facilitatorUrl: facilitator.url, ownerKeyFile, seller: seller2 });
      const facts = await chain.tx(hash);
      expectEqual(facts.sender, seller2.owner, 'sponsored registerSeller sender');
      expectEqual(facts.sponsor, ACCOUNTS.SPONSOR, 'sponsored registerSeller sponsor');
      expectThat(
        facts.bureauEvents.some((e) => e.type === 'SellerRegistered' && e.tokenId === BigInt(seller2.tokenId) && toHex(e.policyHash) === seller2.policyHash),
        'the sponsored registerSeller logged no SellerRegistered with the CI policy',
      );
      expectThat((await sellerProblem(chain, seller2, SELLERS[1])) === null, 'seller 2 changed after its re-registration');
      measure(ctx, facts, 'registerSeller', `S3: registerSeller of CI seller 2 re-sent sponsored (/sponsor/build), ctx.policies() checked in a sponsored tx`, { sender: seller2.owner });
    } else {
      log('S3 probe skipped', { reason: 'no CI_SELLER_OWNER key file (CI)' });
    }

    // 4. Tab A: handshake, openTab, 400 calls, settleTab ------------------------------------------
    step('tab A: discover and handshake');
    const offer = await buyer.client.discover(`${gate1.url}/v1/quote?i=discover`);
    expectEqual(offer.sellerToken, BigInt(seller1.tokenId), 'offer seller token');
    expectEqual(offer.payTo, seller1.agentWallet, 'offer payTo (seller 1 registry agentWallet)');
    expectEqual(offer.maxPricePerCall, PRICE, 'offer max price per call');
    const openedA = await buyer.client.openTab({
      url: gate1.url,
      sellerToken: offer.sellerToken,
      payTo: offer.payTo,
      limit: HAPPY_TAB.limit,
      cycleMs: HAPPY_TAB.cycleMs,
      maxLanes: HAPPY_TAB.maxLanes,
      maxPricePerCall: offer.maxPricePerCall,
    });
    const tabA = openedA.tab;
    if (p1.gateFor !== null) {
      // Seller 1's own badge check of the CI buyer, cold: it fetched the card over the network.
      const seen = p1.observed.filter((o) => o.gate === 'seller 1' && o.tokenId === BUYER.token);
      const last = seen.at(-1);
      if (last?.valid === true) log('P1 badge check at seller 1: the CI buyer\'s badge is valid', { ms: last.ms });
      // The CI sellers admit invalid badges, so this never refuses the buyer: the run goes on and records it.
      else log('WARNING: P1 badge check at seller 1 did not find the CI buyer\'s badge valid; the CI seller admits invalid badges, so the run goes on', { verdict: last ?? null });
    }
    const h = openedA.handshake;
    const buyerPub = fromHex(BUYER.sessionPublicKey, 32);
    const seller1Pub = fromHex(seller1.sessionKey.publicKey, 32);
    checkHandshake(h, buyerPub, seller1Pub, 'tab A', 'seller 1');
    const openAFacts = await chain.tx(openedA.openTx.txHash);
    expectEqual(openAFacts.sender, BUYER.wallet, 'openTab A sender');
    expectEqual(openAFacts.sponsor, ACCOUNTS.SPONSOR, 'openTab A sponsor');
    expectThat(
      openAFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabA.tabId && e.lineId === lineId && e.sellerToken === BigInt(seller1.tokenId)),
      'openTab A logged no TabOpened for this tab, line and seller',
    );
    const viewA = await chain.tabOf(tabA.tabId);
    expectThat(viewA !== null, 'tab A missing');
    expectThat(bytesEqual(viewA.agreementHash, agreementHash(h.agreement)), 'tab A agreement hash');
    expectEqual(accountAddressToBase58(viewA.sellerWallet), seller1.agentWallet, 'tab A snapshot seller wallet');
    measure(ctx, openAFacts, 'openTab', `openTab ${tabA.tabId} (tab A, seller 1, 16 lanes), sponsored, sent by CI_WALLET`, { sender: BUYER.wallet, tabId: tabA.tabId.toString() });

    step('tab A: 400 calls on 16 lanes');
    const nonceBefore = await chain.nextNonce(BUYER.wallet);
    const servedBefore = upstream.served();
    const t0 = Date.now();
    const statuses = await burst(tabA, gate1.url, HAPPY_TAB.calls, HAPPY_TAB.maxLanes, 'a');
    const burstMs = Date.now() - t0;
    const nonceAfter = await chain.nextNonce(BUYER.wallet);
    expectThat(statuses.every((s) => s === 200), `burst answered ${[...new Set(statuses)].join(',')}, expected only 200`);
    expectEqual(statuses.length, HAPPY_TAB.calls, 'paid calls');
    expectEqual(nonceAfter, nonceBefore, 'CI_WALLET next nonce across the burst');
    expectEqual(upstream.served() - servedBefore, HAPPY_TAB.calls, 'upstream calls served');
    expectEqual(tabA.status().receiptedTotal, BigInt(HAPPY_TAB.calls) * PRICE, 'receipted total of tab A');
    log('burst', { calls: HAPPY_TAB.calls, lanes: HAPPY_TAB.maxLanes, ms: burstMs, nonce: nonceBefore });

    step('tab A: settleTab');
    const dueA = BigInt(HAPPY_TAB.calls) * PRICE;
    const settledA = await tabA.settle({ through: 'current' });
    expectThat(settledA !== null, 'nothing settled on tab A');
    expectEqual(settledA.cycle, 0, 'tab A settled cycle');
    expectEqual(settledA.amount, dueA, 'tab A settled amount');
    expectThat(settledA.acked && settledA.ackSig !== null, 'tab A settlement has no CloseAck');
    expectThat(CloseAckV1Codec.verify(closeAckFor(settledA.close), settledA.ackSig, seller1Pub, { strict: true }), 'CloseAck not signed by seller 1 key');
    const settleAFacts = await chain.tx(settledA.txHash);
    expectEqual(settleAFacts.sender, BUYER.wallet, 'settleTab A sender');
    expectEqual(settleAFacts.sponsor, ACCOUNTS.SPONSOR, 'settleTab A sponsor');
    expectThat(
      settleAFacts.bureauEvents.some((e) => e.type === 'TabSettled' && e.tabId === tabA.tabId && e.cycle === 0 && e.onTime && e.acked),
      'settleTab A logged no TabSettled OnTime and acked',
    );
    expectThat(
      settleAFacts.transfers.length === 1 && settleAFacts.transfers[0]!.to === seller1.agentWallet && settleAFacts.transfers[0]!.amount === dueA,
      `settleTab A did not forward exactly ${ccd(dueA)} CCD to seller 1's wallet in the same transaction`,
    );
    const s1Before = await chain.balance(seller1.agentWallet, settleAFacts.parentBlock);
    const s1After = await chain.balance(seller1.agentWallet, settleAFacts.blockHash);
    expectEqual(s1After - s1Before, dueA, "seller 1 wallet's balance delta in the settlement block");
    expectEqual(await chain.bureauBalance(settleAFacts.blockHash), 0n, 'tab_bureau balance after settleTab A');
    measure(ctx, settleAFacts, 'settleTab', `settleTab ${tabA.tabId} cycle 0: ${ccd(dueA)} CCD to seller 1 wallet, OnTime, acked`, {
      sender: BUYER.wallet,
      tabId: tabA.tabId.toString(),
      amountMicroCcd: dueA.toString(),
    });

    // 5. One x402 exact payment ---------------------------------------------------------------------
    step('exact payment');
    const exact = await buyer.client.payExact(`${gate2.url}/v1/quote?i=exact`);
    await exact.response.arrayBuffer();
    expectEqual(exact.response.status, 200, 'exact-paid call status');
    expectThat(exact.payment !== null, 'no exact payment was made');
    const agent2 = await chain.registry.agentOf(BigInt(seller2.tokenId));
    const wallet2 = agent2?.agentWallet === null || agent2 === null ? null : accountAddressToBase58(agent2.agentWallet);
    expectEqual(exact.payment.requirements.payTo, wallet2, 'exact payTo = seller 2 registry agentWallet');
    expectEqual(exact.payment.requirements.amount, EXACT_PRICE.toString(), 'exact amount');
    const settlement = exact.payment.settlement;
    expectThat(settlement !== null && settlement.success && typeof settlement.transaction === 'string', 'no successful exact settlement');
    const exactFacts = await chain.tx(settlement.transaction);
    expectThat(exactFacts.accountTransfer !== null && exactFacts.accountTransfer.to === wallet2 && exactFacts.accountTransfer.amount === EXACT_PRICE, 'the exact payment is not a CCD transfer of the price to seller 2 wallet');
    expectEqual(exactFacts.sender, BUYER.wallet, 'exact payment sender');
    expectEqual(exactFacts.sponsor, ACCOUNTS.SPONSOR, 'exact payment sponsor');
    measure(ctx, exactFacts, 'exactPayment', `x402 exact: ${ccd(EXACT_PRICE)} CCD from CI_WALLET to seller 2 registry agentWallet, sponsored`, {
      sender: BUYER.wallet,
      amountMicroCcd: EXACT_PRICE.toString(),
    });

    // Optional leg: cap step ---------------------------------------------------------------------------
    // Two 100 CCD settlements on PROBE2's cap line with seller 3, both in cycle 0 of their tab (always
    // OnTime) and at min_step = the tab limit. The first goes without a CloseAck and must not step the
    // ladder; the second carries one and must log CapStepped. The unacked one comes first, while every
    // other condition of a step holds (spec §3.7: OnTime, min_step <= amount <= limit, no default or
    // flag, a seller owner that has not stepped this standing key, a seller wallet that is neither the
    // line owner nor the buyer wallet), so the missing ack is the only reason it earns none.
    const capTabs: { tabId: bigint; openTx: string; settlement: string; acked: boolean; stepK: number | null }[] = [];
    if (has('cap-step')) {
      expectThat(capLine !== null && capBuyer !== null && gate3 !== null && seller3 !== null, 'the cap-step leg is not set up');
      step('cap step: preconditions');
      const config = await chain.config();
      expectEqual(config.minStep, CAP_TAB.limit, 'the bureau min_step (the cap tabs settle exactly this)');
      expectEqual(BigInt(CAP_TAB.calls) * CAP_PRICE, CAP_TAB.limit, 'calls x price of a cap tab');
      const before = await chain.standingOf(standingKey);
      expectThat(before.openDefaults === 0 && !isFlagged(before, BigInt(Date.now())), "CI_OWNER's standing key is flagged or has an open default");
      expectEqual(before.k, 0, "CI_OWNER's ladder step k before the cap step (reportDefault resets it to 0; a k above 0 means CI_SELLER_OWNER already stepped this key since the last default, so run the default path once first)");
      const seller3Pub = fromHex(seller3.rec.sessionKey.publicKey, 32);
      for (const acked of [false, true]) {
        const n = capTabs.length + 1;
        step(`cap step: tab C${n} (${acked ? 'with' : 'without'} a CloseAck)`);
        const opened = await capBuyer.client.openTab({
          url: gate3.url,
          sellerToken: BigInt(seller3.rec.tokenId),
          payTo: seller3.rec.agentWallet,
          limit: CAP_TAB.limit,
          cycleMs: CAP_TAB.cycleMs,
          maxLanes: CAP_TAB.maxLanes,
          maxPricePerCall: CAP_PRICE,
        });
        const t = opened.tab;
        const openFacts = await chain.tx(opened.openTx.txHash);
        expectThat(openFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === t.tabId && e.lineId === capLine.lineId), `openTab C${n} logged no TabOpened on the cap line`);
        expectEqual(openFacts.sender, ACCOUNTS.CI_PROBE2_WALLET, `openTab C${n} sender`);
        measure(ctx, openFacts, 'openTab', `openTab ${t.tabId} (tab C${n}, seller 3, 100 CCD limit) on cap line ${capLine.lineId}, sent by CI_PROBE2_WALLET`, { sender: ACCOUNTS.CI_PROBE2_WALLET, tabId: t.tabId.toString() });
        const statuses = await burst(t, gate3.url, CAP_TAB.calls, 1, `c${n}`);
        expectThat(statuses.every((st) => st === 200) && statuses.length === CAP_TAB.calls, `tab C${n} calls answered ${statuses.join(',')}`);
        expectEqual(t.status().receiptedTotal, CAP_TAB.limit, `receipted total of tab C${n}`);
        capBuyer.withholdCloseAck = !acked;
        let settled: Awaited<ReturnType<Tab['settle']>>;
        try {
          settled = await t.settle({ through: 'current' });
        } finally {
          capBuyer.withholdCloseAck = false;
        }
        expectThat(settled !== null, `nothing settled on tab C${n}`);
        expectEqual(settled.cycle, 0, `tab C${n} settled cycle`);
        expectEqual(settled.amount, CAP_TAB.limit, `tab C${n} settled amount`);
        expectEqual(settled.acked, acked, `tab C${n} settlement carries a CloseAck`);
        if (acked) expectThat(settled.ackSig !== null && CloseAckV1Codec.verify(closeAckFor(settled.close), settled.ackSig, seller3Pub, { strict: true }), `tab C${n} CloseAck not signed by seller 3 key`);
        const facts = await chain.tx(settled.txHash);
        expectThat(
          facts.bureauEvents.some((e) => e.type === 'TabSettled' && e.tabId === t.tabId && e.cycle === 0 && e.onTime && e.acked === acked),
          `settleTab C${n} logged no TabSettled OnTime with acked = ${acked}`,
        );
        expectThat(
          facts.transfers.length === 1 && facts.transfers[0]!.to === seller3.rec.agentWallet && facts.transfers[0]!.amount === CAP_TAB.limit,
          `settleTab C${n} did not forward exactly ${ccd(CAP_TAB.limit)} CCD to seller 3's wallet`,
        );
        expectEqual(await chain.bureauBalance(facts.blockHash), 0n, `tab_bureau balance after settleTab C${n}`);
        const steps = facts.bureauEvents.filter((e) => e.type === 'CapStepped');
        const after = await chain.standingOf(standingKey);
        let stepK: number | null = null;
        if (acked) {
          const stepped = steps.find((e) => e.type === 'CapStepped' && e.lineId === capLine.lineId);
          expectThat(steps.length === 1 && stepped?.type === 'CapStepped', `settleTab C${n} (acked) logged ${steps.length} CapStepped, expected one for line ${capLine.lineId}`);
          expectEqual(stepped.k, 1, 'CapStepped.k');
          expectEqual(after.k, 1, "CI_OWNER's k after the acked settlement");
          stepK = stepped.k;
        } else {
          expectEqual(steps.length, 0, `CapStepped events of the unacked settlement C${n}`);
          expectEqual(after.k, 0, "CI_OWNER's k after the unacked settlement");
        }
        measure(
          ctx,
          facts,
          'settleTab',
          `settleTab ${t.tabId} cycle 0: ${ccd(CAP_TAB.limit)} CCD to seller 3 wallet, OnTime, ${acked ? 'acked: CapStepped k = 1' : 'no CloseAck: no CapStepped'}`,
          { sender: ACCOUNTS.CI_PROBE2_WALLET, tabId: t.tabId.toString(), amountMicroCcd: CAP_TAB.limit.toString(), capStepped: acked },
        );
        await closeBySeller(t.tabId, `tab C${n} settled, end of the cap-step leg`);
        capTabs.push({ tabId: t.tabId, openTx: openFacts.hash, settlement: facts.hash, acked, stepK });
      }
    }

    // 6. Default leg ---------------------------------------------------------------------------------
    step('tab D: open on a one-minute cycle');
    const openedD = await buyer.client.openTab({
      url: gate1.url,
      sellerToken: BigInt(seller1.tokenId),
      payTo: seller1.agentWallet,
      limit: DEFAULT_TAB.limit,
      cycleMs: DEFAULT_TAB.cycleMs,
      maxLanes: DEFAULT_TAB.maxLanes,
      maxPricePerCall: PRICE,
    });
    const tabD = openedD.tab;
    const openDFacts = await chain.tx(openedD.openTx.txHash);
    expectThat(openDFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabD.tabId), 'openTab D logged no TabOpened');
    measure(ctx, openDFacts, 'openTab', `openTab ${tabD.tabId} (tab D, seller 1, 1-minute cycle): the default leg`, { sender: BUYER.wallet, tabId: tabD.tabId.toString() });
    const viewD = await chain.tabOf(tabD.tabId);
    expectThat(viewD !== null, 'tab D missing');
    const cycleEnd = viewD.openedAt + viewD.cycleMs;
    const graceEnd = cycleEnd + viewD.graceMs;
    const reportOpens = graceEnd + viewD.settleWindowMs;
    log('tab D timing', { openedAt: viewD.openedAt, cycleEnd, graceEnd, reportOpens, settleWindowMs: viewD.settleWindowMs });

    step('tab D: calls in cycle 0, never paid');
    const statusesD = await burst(tabD, gate1.url, DEFAULT_TAB.calls, DEFAULT_TAB.maxLanes, 'd');
    expectThat(statusesD.every((s) => s === 200), `tab D calls answered ${statusesD.join(',')}`);
    const times = voucherTimes(buyer.wire, tabD.tabId);
    expectThat(times.length === DEFAULT_TAB.calls && times.every((t) => t >= viewD.openedAt && t < cycleEnd), 'tab D calls did not all fall in cycle 0');
    const owedD = BigInt(DEFAULT_TAB.calls) * PRICE;

    // Optional leg: drp. CI_OWNER2's agent PROBE3 runs up an unpaid tab with seller 1 too, so seller 1
    // holds defaults by two owner accounts.
    let tabD2: Tab | null = null;
    let openD2Hash: string | null = null;
    let reportOpensD2 = 0n;
    if (has('drp')) {
      expectThat(owner2Buyer !== null && owner2Line !== null, 'the drp leg is not set up');
      step('tab D2 (CI_OWNER2): open on a one-minute cycle');
      const openedD2 = await owner2Buyer.client.openTab({
        url: gate1.url,
        sellerToken: BigInt(seller1.tokenId),
        payTo: seller1.agentWallet,
        limit: DEFAULT_TAB.limit,
        cycleMs: DEFAULT_TAB.cycleMs,
        maxLanes: DEFAULT_TAB.maxLanes,
        maxPricePerCall: PRICE,
      });
      tabD2 = openedD2.tab;
      const openD2Facts = await chain.tx(openedD2.openTx.txHash);
      expectThat(openD2Facts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === openedD2.tab.tabId && e.lineId === owner2Line.lineId), 'openTab D2 logged no TabOpened on CI_OWNER2’s line');
      expectEqual(openD2Facts.sender, ACCOUNTS.CI_PROBE3_WALLET, 'openTab D2 sender');
      openD2Hash = openD2Facts.hash;
      measure(ctx, openD2Facts, 'openTab', `openTab ${tabD2.tabId} (tab D2, CI_OWNER2's agent, seller 1, 1-minute cycle): the second owner's default`, { sender: ACCOUNTS.CI_PROBE3_WALLET, tabId: tabD2.tabId.toString() });
      const viewD2 = await chain.tabOf(tabD2.tabId);
      expectThat(viewD2 !== null, 'tab D2 missing');
      const statusesD2 = await burst(tabD2, gate1.url, DEFAULT_TAB.calls, DEFAULT_TAB.maxLanes, 'd2');
      expectThat(statusesD2.every((st) => st === 200), `tab D2 calls answered ${statusesD2.join(',')}`);
      const timesD2 = voucherTimes(owner2Buyer.wire, tabD2.tabId);
      const endD2 = viewD2.openedAt + viewD2.cycleMs;
      expectThat(timesD2.length === DEFAULT_TAB.calls && timesD2.every((t) => t >= viewD2.openedAt && t < endD2), 'tab D2 calls did not all fall in cycle 0');
      reportOpensD2 = endD2 + viewD2.graceMs + viewD2.settleWindowMs;
    }

    step('tab D: 403 past_due after grace');
    await sleep(Number(graceEnd) - Date.now() + 1_500);
    const pastDue = await tabD.fetch(`${gate1.url}/v1/quote?i=d-late`);
    const pastDueBody = (await pastDue.json()) as { error?: string };
    const pastDueAt = Date.now();
    expectEqual(pastDue.status, 403, 'status of a call after the grace period');
    expectEqual(pastDueBody.error, 'past_due', 'refusal after the grace period');
    const pastDueAfterGraceMs = pastDueAt - Number(graceEnd);

    // Tab B: the A2A binding and MCP --------------------------------------------------------------
    // Seller 1 through its agent (front.ts): the handshake over A2A, calls over HTTP through the
    // agent's edge, then over MCP. It runs while tab D waits for its report window (about ten
    // minutes), so it adds next to no time. Seller 1's reporter starts only after it, so CI_OWNER is
    // not flagged until tab B is settled and closed; past_due is a rule of tab D alone.
    step("tab B: open over A2A through seller 1's agent");
    const auto = autoTargetOf(await front1.servedCard(), front1.url);
    expectThat(auto.binding === 'a2a' && auto.url === front1.a2aUrl, `from the agent's card, auto would dial ${auto.binding} at ${auto.url}, not A2A at ${front1.a2aUrl}`);
    const relayedBefore = front1.relayed.length;
    const openedB = await buyer.a2aClient.openTab({
      url: front1.url,
      sellerToken: BigInt(seller1.tokenId),
      payTo: seller1.agentWallet,
      limit: TAB_B.limit,
      cycleMs: TAB_B.cycleMs,
      maxLanes: TAB_B.maxLanes,
      maxPricePerCall: PRICE,
    });
    const tabB = openedB.tab;
    expectEqual(openedB.handshakeBinding, 'a2a', 'tab B handshake binding');
    expectEqual(openedB.handshake.url, front1.a2aUrl, "tab B handshake URL (the agent's A2A endpoint)");
    expectEqual(openedB.handshake.hello.aud.url, front1.a2aUrl, 'tab B hello aud.url');
    const relays = front1.relayed.slice(relayedBefore);
    expectThat(
      relays.length === 1 && relays[0]?.status === 200,
      `the agent relayed ${relays.length} hello(s) to gate 1 (answers ${relays.map((r) => r.status).join(',') || 'none'}), expected one accepted`,
    );
    checkHandshake(openedB.handshake, buyerPub, seller1Pub, 'tab B', 'seller 1');
    const openBFacts = await chain.tx(openedB.openTx.txHash);
    expectEqual(openBFacts.sender, BUYER.wallet, 'openTab B sender');
    expectEqual(openBFacts.sponsor, ACCOUNTS.SPONSOR, 'openTab B sponsor');
    expectThat(
      openBFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabB.tabId && e.lineId === lineId && e.sellerToken === BigInt(seller1.tokenId)),
      'openTab B logged no TabOpened for this tab, line and seller',
    );
    const viewB = await chain.tabOf(tabB.tabId);
    expectThat(viewB !== null && bytesEqual(viewB.agreementHash, agreementHash(openedB.handshake.agreement)), 'tab B agreement hash');
    measure(ctx, openBFacts, 'openTab', `openTab ${tabB.tabId} (tab B, seller 1's agent), sponsored, sent by CI_WALLET`, { sender: BUYER.wallet, tabId: tabB.tabId.toString() });
    log('tab B: handshake over A2A', { a2a: front1.a2aUrl, relayMs: relays[0]?.ms ?? null, tabId: tabB.tabId });

    step("tab B: calls over HTTP through the agent's edge");
    const servedBeforeB = upstream.served();
    for (let i = 0; i < TAB_B.httpCalls; i++) expectEqual(await paidCall(tabB, `${front1.url}/v1/quote?i=b-${i}`), 200, `tab B HTTP call ${i + 1} status`);

    step('tab B: calls over MCP');
    const mcpPaid = (): bigint => gate1.gate.metrics.get('tabgate_mcp_calls_total', { outcome: 'paid' });
    const mcpPaidBefore = mcpPaid();
    const mcp = await startMcpBuyer({ origin: front1.url, tab: tabB, maxPricePerCall: PRICE, route: buyer.routeMcp });
    ctx.closers.push(() => mcp.close());
    const listed = await mcp.listTools();
    expectThat(
      listed.some((t) => t.name === QUOTE_TOOL.name && t.priceMicroCcd === PRICE),
      `the MCP host lists ${listed.map((t) => `${t.name} at ${t.priceMicroCcd}`).join(', ')}, not ${QUOTE_TOOL.name} at ${PRICE} microCCD`,
    );
    for (let i = 0; i < TAB_B.mcpCalls; i++) {
      const r = await mcp.call(QUOTE_TOOL.name, { i: `b-mcp-${i}` });
      const meta = r._meta?.['ccd-tab/v1'] as { status?: unknown; chargedMicroCcd?: unknown } | undefined;
      expectThat(r.isError !== true && meta?.status === 200 && meta.chargedMicroCcd === PRICE.toString(), `MCP call ${i + 1} on tab B was not paid: ${JSON.stringify(r).slice(0, 400)}`);
    }
    expectEqual(mcp.paid.length, TAB_B.mcpCalls, "seller 1's paid MCP answers");
    for (const [i, r] of mcp.paid.entries()) {
      const problem = toolReceiptProblem(r, { genesis, bureau: BUREAU, tabId: tabB.tabId, sellerKey: seller1Pub, price: PRICE });
      expectThat(problem === null, `MCP call ${i + 1} on tab B: ${problem}`);
    }
    expectEqual(mcpPaid() - mcpPaidBefore, BigInt(TAB_B.mcpCalls), "paid MCP calls counted by seller 1's gate");
    await mcp.close();
    const callsB = TAB_B.httpCalls + TAB_B.mcpCalls;
    const dueB = BigInt(callsB) * PRICE;
    expectEqual(upstream.served() - servedBeforeB, callsB, 'upstream calls served for tab B');
    expectEqual(tabB.status().receiptedTotal, dueB, 'receipted total of tab B (buyer)');
    expectEqual((await gate1.gate.engine.tabStatus(tabB.tabId))?.receiptedTotal, dueB, 'receipted total of tab B (seller 1)');

    step('tab B: settleTab');
    const settledB = await tabB.settle({ through: 'current' });
    expectThat(settledB !== null, 'nothing settled on tab B');
    expectEqual(settledB.cycle, 0, 'tab B settled cycle');
    // The settlement pays every call of the tab: those over HTTP and those over MCP.
    expectEqual(settledB.amount, dueB, 'tab B settled amount (its HTTP and MCP calls)');
    expectThat(settledB.acked && settledB.ackSig !== null, 'tab B settlement has no CloseAck');
    expectThat(CloseAckV1Codec.verify(closeAckFor(settledB.close), settledB.ackSig, seller1Pub, { strict: true }), 'tab B CloseAck not signed by seller 1 key');
    const settleBFacts = await chain.tx(settledB.txHash);
    expectEqual(settleBFacts.sender, BUYER.wallet, 'settleTab B sender');
    expectEqual(settleBFacts.sponsor, ACCOUNTS.SPONSOR, 'settleTab B sponsor');
    expectThat(
      settleBFacts.bureauEvents.some((e) => e.type === 'TabSettled' && e.tabId === tabB.tabId && e.cycle === 0 && e.onTime && e.acked),
      'settleTab B logged no TabSettled OnTime and acked',
    );
    expectThat(
      settleBFacts.transfers.length === 1 && settleBFacts.transfers[0]!.to === seller1.agentWallet && settleBFacts.transfers[0]!.amount === dueB,
      `settleTab B did not forward exactly ${ccd(dueB)} CCD to seller 1's wallet in the same transaction`,
    );
    expectEqual(await chain.bureauBalance(settleBFacts.blockHash), 0n, 'tab_bureau balance after settleTab B');
    measure(ctx, settleBFacts, 'settleTab', `settleTab ${tabB.tabId} cycle 0: ${ccd(dueB)} CCD to seller 1 wallet, OnTime, acked`, {
      sender: BUYER.wallet,
      tabId: tabB.tabId.toString(),
      amountMicroCcd: dueB.toString(),
    });
    await closeBySeller(tabB.tabId, 'tab B settled');
    log('tab B done', {
      tabId: tabB.tabId,
      binding: openedB.handshakeBinding,
      httpCalls: TAB_B.httpCalls,
      mcpCalls: TAB_B.mcpCalls,
      settled: ccd(dueB),
      reportWindowOpensInSeconds: Math.round((Number(reportOpens) - Date.now()) / 1000),
    });

    step('tab D: reportDefault relayed by the gate');
    // From here seller 1's reporter may default tab D (and D2): if the run stops before their cures,
    // `finally` cures them while the gate and keyd still hold their receipts and lanes.
    // The run times the reporter itself (reporterLoop.ts): before a status is read it stops the
    // timer and waits for a pass in flight, and starts none, so no report lands after the read
    // and stopping never reports a tab the run had not reported.
    const reporter1 = reporterLoop(() => gate1.gate.reporter.tick(), 5_000, (e) => log('reporter error', { error: e instanceof Error ? e.message : String(e) }));
    ctx.closers.push(() => reporter1.quiet());
    const leftDefault = (name: string, tab: Tab): LeftDefault => ({
      name,
      tabId: tab.tabId,
      status: async () => {
        await reporter1.quiet();
        const report = gate1.reports.find((r) => r.tabId === tab.tabId && r.kind === 'submitted');
        if (report?.kind === 'submitted') await chain.tx(report.txHash);
        return (await chain.tabOf(tab.tabId))?.status ?? null;
      },
      settle: () => tab.settle({ through: 'current' }),
    });
    leftDefaults.push(leftDefault('tab D', tabD));
    if (tabD2 !== null) leftDefaults.push(leftDefault('tab D2', tabD2));
    // gate1 already watches chain events (startGate); this is the rest of TabGate.start.
    reporter1.start();
    log('waiting for the report window', { opensAt: new Date(Number(reportOpens)).toISOString(), inSeconds: Math.round((Number(reportOpens) - Date.now()) / 1000) });
    // At least five minutes from now: a slow tab B may have used up the wait before the window.
    const report = await until(
      'the relayed reportDefault',
      async () => gate1.reports.find((r) => r.tabId === tabD.tabId && r.kind === 'submitted'),
      Math.max(0, Number(reportOpens) - Date.now()) + 5 * 60_000,
      2_000,
    );
    expectThat(report.kind === 'submitted', 'no submitted report');
    const reportFacts = await chain.tx(report.txHash);
    const reportedAt = Date.now();
    expectEqual(reportFacts.sender, ACCOUNTS.SPONSOR2, 'reportDefault sender (the relay)');
    const defaulted = reportFacts.bureauEvents.find((e) => e.type === 'DefaultReported' && e.tabId === tabD.tabId);
    expectThat(defaulted !== undefined, 'reportDefault logged no DefaultReported');
    measure(ctx, reportFacts, 'reportDefault', `reportDefault tab ${tabD.tabId} cycle ${report.cycle}: ${ccd(report.proven)} CCD proven by the buyer's own vouchers, relayed with seller 1's ReportV1`, {
      sender: ACCOUNTS.SPONSOR2,
      tabId: tabD.tabId.toString(),
    });
    const afterReport = await chain.tabOf(tabD.tabId);
    expectThat(afterReport !== null && afterReport.status === 'Defaulted', 'tab D is not Defaulted after the report');
    // check_spend answers per tab, first failing check first (spec §3.9): the Defaulted tab itself is
    // TabNotActive; every Active tab of the same owner answers OwnerDefaulted (tab A is still open).
    const noGoD = await chain.checkSpend(tabD.tabId, afterReport.settledTotal);
    expectThat(!noGoD.go && noGoD.reason === 'TabNotActive', `check_spend of the Defaulted tab: ${JSON.stringify(noGoD)}`);
    const noGo = await chain.checkSpend(tabA.tabId, dueA);
    expectThat(!noGo.go && noGo.reason === 'OwnerDefaulted', `check_spend of tab A after the default: ${JSON.stringify(noGo)}`);
    const standing1 = await chain.standingOf(standingKey);
    expectThat(standing1.openDefaults >= 1 && standing1.flagUntil > BigInt(Date.now()), "CI_OWNER's standing key is not flagged");

    let reportD2: { readonly txHash: string; readonly cycle: number; readonly proven: bigint } | null = null;
    if (tabD2 !== null) {
      step('tab D2: reportDefault relayed by the gate');
      const d2 = tabD2.tabId;
      // As for tab D: the reporter starts only after tab B, so a slow tab B must not cut this wait short.
      const r = await until(
        'the relayed reportDefault of tab D2',
        async () => gate1.reports.find((x) => x.tabId === d2 && x.kind === 'submitted'),
        Math.max(0, Number(reportOpensD2) - Date.now()) + 5 * 60_000,
        2_000,
      );
      expectThat(r.kind === 'submitted', 'no submitted report for tab D2');
      const facts = await chain.tx(r.txHash);
      expectEqual(facts.sender, ACCOUNTS.SPONSOR2, 'reportDefault D2 sender (the relay)');
      expectThat(facts.bureauEvents.some((e) => e.type === 'DefaultReported' && e.tabId === d2), 'reportDefault D2 logged no DefaultReported');
      measure(ctx, facts, 'reportDefault', `reportDefault tab ${d2} cycle ${r.cycle}: ${ccd(r.proven)} CCD proven by CI_OWNER2's agent's own vouchers, relayed with seller 1's ReportV1`, {
        sender: ACCOUNTS.SPONSOR2,
        tabId: d2.toString(),
      });
      expectThat((await chain.tabOf(d2))?.status === 'Defaulted', 'tab D2 is not Defaulted after the report');
      const s2 = await chain.standingOf(owner2Key);
      expectThat(s2.openDefaults >= 1 && isFlagged(s2, BigInt(Date.now())), "CI_OWNER2's standing key is not flagged");
      reportD2 = { txHash: r.txHash, cycle: r.cycle, proven: r.proven };
    }

    step('seller 2 refuses the defaulter');
    let refusal: { readonly at: number; readonly index: number } | null = null;
    const deadline403 = Date.now() + 5 * 60_000;
    while (refusal === null) {
      const before = buyer.handshakes.length;
      try {
        await buyer.client.openTab({ url: gate2.url, sellerToken: BigInt(seller2.tokenId), payTo: seller2.agentWallet, limit: CCD, cycleMs: DEFAULT_TAB.cycleMs, maxLanes: 1, maxPricePerCall: PRICE });
        throw new Error('seller 2 accepted a handshake and the tab opened while the owner is in default');
      } catch (e) {
        if (e instanceof HandshakeError && e.code === 'seller_rejected' && e.remote?.status === 403 && e.remote.code === 'owner_defaulted') {
          refusal = { at: Date.now(), index: buyer.handshakes.length - 1 };
          break;
        }
        if (e instanceof Error && e.message.startsWith('seller 2 accepted')) throw e;
        log('seller 2 not refusing yet', { error: e instanceof Error ? e.message : String(e), exchanges: buyer.handshakes.length - before });
      }
      expectThat(Date.now() < deadline403, 'seller 2 did not answer 403 owner_defaulted within 5 minutes');
      await sleep(1_000);
    }
    const timeTo403Ms = refusal.at - reportedAt;
    const exchange = buyer.handshakes[refusal.index];
    expectThat(exchange !== undefined && exchange.status === 403, 'the refusal exchange was not recorded');
    log('owner_defaulted', { ms: timeTo403Ms });

    // Optional leg: rejected openLine. CI_OWNER is flagged now, so a line for its second agent is refused on chain.
    let refusedLine: { readonly hash: string; readonly feeMicroCcd: bigint; readonly energy: bigint } | null = null;
    if (has('rejected-open-line')) {
      expectThat(probe2 !== null, 'the rejected-open-line leg is not set up');
      step('rejected openLine: CI_OWNER flagged, its second agent asks for a line');
      const flagged = await chain.standingOf(standingKey);
      expectThat(isFlagged(flagged, BigInt(Date.now())), "CI_OWNER's standing key is not flagged before the refused openLine");
      const attestorKeyd = await keyd.attestor();
      const attestorKey = await requireKey(attestorKeyd, CI_ATTESTOR.publicKey, 'the CI attestor');
      const hash = await sendRefusedOpenLine({
        grpc,
        attestor: attestorKeyd.client.attestor(attestorKey.name),
        ownerKeyFile: keyFileOf('CI_OWNER', env, paths.keysDir),
        spec: { buyerToken: BigInt(probe2.rec.tokenId), owner: 'CI_OWNER', sessionPublicKey: probe2.rec.sessionKey.publicKey, terms: CAP_LINE_TERMS },
      });
      const facts = await chain.tx(hash);
      expectThat(!facts.ok && facts.rejectCode === FLAGGED_REJECT_CODE, `openLine ${hash} is not rejected with Flagged`);
      expectEqual(facts.sender, BUYER.owner, 'refused openLine sender');
      expectThat(
        facts.rejectedCall !== null && facts.rejectedCall !== undefined && facts.rejectedCall.receiveName === 'tab_bureau.openLine',
        'the refused openLine was not rejected by tab_bureau.openLine',
      );
      measure(ctx, facts, 'openLine', `openLine for CI_OWNER's second agent ${probe2.rec.tokenId} while CI_OWNER is flagged: rejected on chain with Flagged (-7316)`, {
        sender: BUYER.owner,
        rejectCode: FLAGGED_REJECT_CODE,
      });
      refusedLine = { hash, feeMicroCcd: facts.costMicroCcd, energy: facts.energy };
    }

    // Optional leg: drp. Seller 1 holds unpaid defaults by two owner accounts: it asks the Bureau for a DRP-1 pack.
    let drp: { readonly got: ClaimantPack; readonly anchorTx: string; readonly verify: Awaited<ReturnType<typeof runDrpVerify>> } | null = null;
    if (has('drp')) {
      expectThat(reportD2 !== null && tabD2 !== null, 'the drp leg has no second default');
      step('DRP-1: the claimant seller asks the Bureau for a pack');
      const bureauAgent = await startBureau({ nonceDb: paths.drpNonceDb, anchorKeyFile: keyFileOf('ANCHOR', env, paths.keysDir) });
      ctx.closers.push(() => bureauAgent.stop());
      const caseFile = drpCase(seller1.tokenId, [
        { tabId: tabD.tabId, reportTx: report.txHash },
        { tabId: tabD2.tabId, reportTx: reportD2.txHash },
      ]);
      // Seller 1's session key signs the DrpRequestV1 inside keyd (signDrpRequest, seller keys only).
      // A transient refusal (the public node rate-limits the Bureau's reads or its anchor) is asked
      // again as a new request: a fresh nonce, a fresh pack key, and at most one anchor per pack.
      let got: ClaimantPack | null = null;
      for (let attempt = 1; got === null; attempt++) {
        try {
          const answer = await requestDrpPack({ url: bureauAgent.drpUrl, case: caseFile, signer: keyd.sellers.client.seller(sellerKeys[0]!.name), bureau: BUREAU, timeoutMs: 300_000 });
          if (answer.anchored || attempt >= 4) got = answer;
          else log('drp pack not anchored, asking again', { attempt, root: answer.root });
        } catch (e) {
          const transient = e instanceof DrpClaimantError && ['chain_unavailable', 'too_many_requests', 'route_unreachable'].includes(e.code);
          if (!transient || attempt >= 4) throw e;
          log('drp request refused for now, asking again', { attempt, code: (e as DrpClaimantError).code });
        }
        if (got === null) await sleep(5_000 * attempt);
      }
      const p = got.pack;
      expectThat(got.anchored && p.integrity.anchor.txHash !== null, 'the Bureau did not anchor the pack');
      expectThat(p.readyForAuthority, 'the pack is not ready for an Authority');
      expectEqual(p.pattern.ownerAccounts, 2, 'owner accounts in the pattern');
      expectEqual(p.pattern.defaultedTabs, 2, 'unpaid defaulted tabs in the pattern');
      expectEqual([...new Set(p.defaults.map((d) => d.owner))].sort().join(','), [BUYER.owner, ACCOUNTS.CI_OWNER2].sort().join(','), 'the owners in the pack');
      expectThat(p.defaults.every((d) => d.ci), 'the pack does not mark every default as on a CI line');
      expectEqual(p.legalBasis.find((i) => i.id === 'no_ci_lines')?.status, 'not_met', 'the pack’s no_ci_lines item (the pack must say CI)');
      expectEqual(p.claimant.sellerToken, seller1.tokenId, 'the pack’s claimant');
      const anchorTx = p.integrity.anchor.txHash;
      const anchorFacts = await chain.tx(anchorTx);
      expectThat(anchorFacts.ok && anchorFacts.type === 'registerData', `the anchor ${anchorTx} is not a RegisterData`);
      expectEqual(anchorFacts.sender, ACCOUNTS.ANCHOR, 'DRP-1 anchor sender');
      expectEqual(toHex(anchorFacts.registeredData ?? new Uint8Array()), p.integrity.anchor.payload, 'the anchored data ("OTDRP1" ‖ root)');
      const files = await savePack(paths.drpPackDir, runId, got.bytes, got.key);
      step('DRP-1: drp verify recomputes the root');
      let verified = await runDrpVerify({ root: got.root, packFile: files.packFile, keyFile: files.keyFile, anchorSender: ACCOUNTS.ANCHOR });
      // drp verify reads the anchor from the public node; a rate-limited read is asked again.
      for (let attempt = 2; attempt <= 4 && !verified.ok && verified.issues.some((i) => i.includes('could not be read')); attempt++) {
        log('drp verify could not read the anchor, running it again', { attempt });
        await sleep(5_000 * attempt);
        verified = await runDrpVerify({ root: got.root, packFile: files.packFile, keyFile: files.keyFile, anchorSender: ACCOUNTS.ANCHOR });
      }
      expectThat(verified.exitCode === 0 && verified.ok && verified.root === got.root, `drp verify failed (exit ${verified.exitCode}): ${verified.issues.join('; ')}`);
      measure(ctx, anchorFacts, 'anchorDRP', `DRP-1 anchor: RegisterData "OTDRP1" ‖ root of seller 1's CI pack (2 owner accounts), sent by the Bureau from ANCHOR`, {
        sender: ACCOUNTS.ANCHOR,
        drpRoot: got.root,
      });
      log('drp pack', { root: got.root, anchorTx, ownerAccounts: p.pattern.ownerAccounts, defaults: p.pattern.defaultedTabs, readyForAuthority: p.readyForAuthority, kept: path.dirname(files.packFile) });
      drp = { got, anchorTx, verify: verified };
      await bureauAgent.stop();
    }

    // 7. Cure -----------------------------------------------------------------------------------------
    step('tab D: cure');
    const cure = await tabD.settle({ through: 'current' });
    expectThat(cure !== null, 'nothing to settle on tab D');
    expectEqual(cure.amount, owedD, 'cure amount (every receipted call of tab D)');
    const cureFacts = await chain.tx(cure.txHash);
    expectThat(cureFacts.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabD.tabId), 'the settlement logged no DefaultCured');
    dropLeftDefault(leftDefaults, tabD.tabId);
    expectThat(
      cureFacts.transfers.length === 1 && cureFacts.transfers[0]!.to === seller1.agentWallet && cureFacts.transfers[0]!.amount === owedD,
      'the cure did not forward exactly the defaulted amount to seller 1 wallet',
    );
    expectEqual(await chain.bureauBalance(cureFacts.blockHash), 0n, 'tab_bureau balance after the cure');
    // (DefaultCured names the cure; the label keeps room for the calls the evidence step adds.)
    measure(ctx, cureFacts, 'settleTab', `settleTab ${tabD.tabId} cycle ${cure.cycle}: ${ccd(owedD)} CCD to seller 1 wallet, DefaultCured${cure.acked ? ', acked' : ''}`, {
      sender: BUYER.wallet,
      tabId: tabD.tabId.toString(),
      amountMicroCcd: owedD.toString(),
    });
    const standing2 = await chain.standingOf(standingKey);
    expectEqual(standing2.openDefaults, 0, "CI_OWNER's open defaults after the cure");
    const goD = await chain.checkSpend(tabD.tabId, owedD);
    expectThat(goD.go, `check_spend after the cure: ${JSON.stringify(goD)}`);
    let cureD2Hash: string | null = null;
    if (tabD2 !== null) {
      step('tab D2: cure');
      const cure2 = await tabD2.settle({ through: 'current' });
      expectThat(cure2 !== null, 'nothing to settle on tab D2');
      expectEqual(cure2.amount, owedD, 'cure amount of tab D2');
      const f = await chain.tx(cure2.txHash);
      expectThat(f.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabD2.tabId), 'the D2 settlement logged no DefaultCured');
      dropLeftDefault(leftDefaults, tabD2.tabId);
      expectThat(f.transfers.length === 1 && f.transfers[0]!.to === seller1.agentWallet && f.transfers[0]!.amount === owedD, 'the D2 cure did not forward exactly the defaulted amount to seller 1 wallet');
      expectEqual(await chain.bureauBalance(f.blockHash), 0n, 'tab_bureau balance after the D2 cure');
      measure(ctx, f, 'settleTab', `settleTab ${tabD2.tabId} cycle ${cure2.cycle}: cure of CI_OWNER2's default, ${ccd(owedD)} CCD to seller 1 wallet, DefaultCured${cure2.acked ? ', acked' : ''}`, {
        sender: ACCOUNTS.CI_PROBE3_WALLET,
        tabId: tabD2.tabId.toString(),
        amountMicroCcd: owedD.toString(),
      });
      expectEqual((await chain.standingOf(owner2Key)).openDefaults, 0, "CI_OWNER2's open defaults after the cure");
      cureD2Hash = f.hash;
    }

    // 8. Close the run's tabs ------------------------------------------------------------------------
    step('close tabs');
    const closeA = await closeBySeller(tabA.tabId, 'tab A settled, end of run');
    const closeD = await closeBySeller(tabD.tabId, 'tab D cured, end of run');
    if (tabD2 !== null) await closeBySeller(tabD2.tabId, 'tab D2 cured, end of run');
    const lineAfter = await chain.lineOf(lineId);
    expectThat(lineAfter !== null && [tabA, tabD, tabB].every((t) => !lineAfter.openTabs.includes(t.tabId)), 'the line still lists the closed tabs');

    // 9. Evidence ------------------------------------------------------------------------------------
    step('evidence');
    const sponsorFeesA = [openAFacts, settleAFacts, closeA].filter((f) => f.sponsor === ACCOUNTS.SPONSOR).reduce((s, f) => s + f.costMicroCcd, 0n);
    const measurements: RunMeasurements = {
      calls: HAPPY_TAB.calls,
      lanes: HAPPY_TAB.maxLanes,
      burstMs,
      walletNonceBefore: nonceBefore,
      walletNonceAfter: nonceAfter,
      sponsorPerPaidCallMicroCcd: Number(sponsorFeesA) / HAPPY_TAB.calls,
      timeTo403Ms,
      pastDueAfterGraceMs,
    };
    const receipts = [
      receiptLog({ wire: buyer.wire, genesis, bureau: BUREAU, tabId: tabA.tabId, buyerKey: buyerPub, sellerKey: seller1Pub }),
      receiptLog({ wire: buyer.wire, genesis, bureau: BUREAU, tabId: tabD.tabId, buyerKey: buyerPub, sellerKey: seller1Pub }),
    ];
    expectEqual(receipts[0]!.calls.length, HAPPY_TAB.calls, 'receipts of tab A in the log');
    expectEqual(receipts[1]!.calls.length, DEFAULT_TAB.calls, 'receipts of tab D in the log');
    // Tab B's log holds its HTTP and MCP calls; an MCP call's entry is the request its voucher binds.
    const logB = receiptLog({ wire: buyer.wire, genesis, bureau: BUREAU, tabId: tabB.tabId, buyerKey: buyerPub, sellerKey: seller1Pub });
    expectEqual(logB.calls.length, callsB, 'receipts of tab B in the log');
    expectEqual(mcpCallsOf(logB), TAB_B.mcpCalls, 'MCP calls in the receipt log of tab B (POST /mcp/tools/…)');
    const offlineB = await verifyReceipts(logB, null, genesis);
    if (!offlineB.ok) process.stdout.write(`${renderReport(offlineB)}\n`);
    expectThat(offlineB.ok, "tab B's receipt log does not pass the verify kit's offline rules");
    receipts.push(logB);
    const transports: TabTransport[] = [
      { name: 'A', tabId: tabA.tabId, dialled: "seller 1's tab-gate", binding: openedA.handshakeBinding, handshakeUrl: openedA.handshake.url, openTx: openAFacts.hash, settlement: settleAFacts.hash, settledMicroCcd: dueA, calls: receipts[0]!.calls.length, mcpCalls: mcpCallsOf(receipts[0]!) },
      { name: 'D', tabId: tabD.tabId, dialled: "seller 1's tab-gate", binding: openedD.handshakeBinding, handshakeUrl: openedD.handshake.url, openTx: openDFacts.hash, settlement: cureFacts.hash, settledMicroCcd: owedD, calls: receipts[1]!.calls.length, mcpCalls: mcpCallsOf(receipts[1]!) },
      { name: 'B', tabId: tabB.tabId, dialled: "seller 1's agent (TEST ONLY front)", binding: openedB.handshakeBinding, handshakeUrl: openedB.handshake.url, openTx: openBFacts.hash, settlement: settleBFacts.hash, settledMicroCcd: dueB, calls: logB.calls.length, mcpCalls: mcpCallsOf(logB) },
    ];
    const bundleLines = [{ lineId, openTx: lineRec.openLine.hash }];
    const tabs = [
      { tabId: tabA.tabId, openTx: openAFacts.hash, settlements: [settleAFacts.hash] },
      { tabId: tabD.tabId, openTx: openDFacts.hash, settlements: [cureFacts.hash] },
      { tabId: tabB.tabId, openTx: openBFacts.hash, settlements: [settleBFacts.hash] },
    ];
    if (capLine !== null && probe2 !== null && seller3 !== null && capBuyer !== null) {
      bundleLines.push({ lineId: capLine.lineId, openTx: capLine.rec.openLine.hash });
      for (const c of capTabs) {
        tabs.push({ tabId: c.tabId, openTx: c.openTx, settlements: [c.settlement] });
        const log2 = receiptLog({ wire: capBuyer.wire, genesis, bureau: BUREAU, tabId: c.tabId, buyerKey: fromHex(probe2.rec.sessionKey.publicKey, 32), sellerKey: fromHex(seller3.rec.sessionKey.publicKey, 32) });
        expectEqual(log2.calls.length, CAP_TAB.calls, `receipts of cap tab ${c.tabId} in the log`);
        receipts.push(log2);
      }
    }
    if (owner2Line !== null && probe3 !== null && owner2Buyer !== null && tabD2 !== null && openD2Hash !== null && cureD2Hash !== null) {
      bundleLines.push({ lineId: owner2Line.lineId, openTx: owner2Line.rec.openLine.hash });
      tabs.push({ tabId: tabD2.tabId, openTx: openD2Hash, settlements: [cureD2Hash] });
      const log3 = receiptLog({ wire: owner2Buyer.wire, genesis, bureau: BUREAU, tabId: tabD2.tabId, buyerKey: fromHex(probe3.rec.sessionKey.publicKey, 32), sellerKey: seller1Pub });
      expectEqual(log3.calls.length, DEFAULT_TAB.calls, 'receipts of tab D2 in the log');
      receipts.push(log3);
    }
    // The default path's openTab labels name the handshake binding, and its settlements' the calls over MCP.
    const txs = withTransports(ctx.txs, transports);
    const bundle = evidenceBundle({
      runId,
      label: runLabel(runPrefix({ legs, origin, p1: p1.gateFor !== null, tabB: { binding: openedB.handshakeBinding, mcpCalls: mcpCallsOf(logB) } }), measurements),
      genesis,
      bureau: BUREAU,
      generatedAt: new Date().toISOString(),
      transactions: txs,
      lines: bundleLines,
      tabs,
      receipts,
    });
    await fsp.mkdir(RUNS_DIR, { recursive: true });
    const bundleFile = path.join(RUNS_DIR, `${runId}.json`);
    await fsp.writeFile(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`);
    const summaryFile = path.join(RUNS_DIR, `${runId}.md`);
    const curl = curlOf({ method: 'POST', url: exchange.url, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: exchange.requestBody });
    await fsp.writeFile(
      summaryFile,
      summaryMarkdown({
        runId,
        startedAt,
        origin,
        lineId,
        tabA: tabA.tabId,
        tabD: tabD.tabId,
        tabB: { tabId: tabB.tabId, httpCalls: TAB_B.httpCalls, mcpCalls: TAB_B.mcpCalls },
        transports: transportsMarkdown({
          rows: transports,
          front: { url: front1.url, a2aUrl: front1.a2aUrl, cardSha256: toHex(sha256(front1.card)) },
          relayMs: relays[0]?.ms ?? null,
          tool: QUOTE_TOOL.name,
          legTabs: tabs.filter((t) => !transports.some((r) => r.tabId === t.tabId)).map((t) => t.tabId),
        }),
        sellers: sellerRecs,
        txs,
        m: measurements,
        report: { cycle: report.cycle, proven: report.proven },
        refusal: { curl, status: exchange.status, response: exchange.responseBody, url: exchange.url },
        setupCreated: created,
        lineReused,
        p1: observedLine(p1.decision, p1.observed, BUYER.token),
        legs: {
          names: legs,
          capStep:
            capLine === null || seller3 === null || probe2 === null
              ? null
              : { lineId: capLine.lineId, probeToken: probe2.rec.tokenId, sellerToken: seller3.rec.tokenId, tabs: capTabs },
          refusedLine: refusedLine === null || probe2 === null ? null : { ...refusedLine, probeToken: probe2.rec.tokenId },
          drp:
            drp === null || tabD2 === null || reportD2 === null || probe3 === null
              ? null
              : {
                  root: drp.got.root,
                  anchorTx: drp.anchorTx,
                  pattern: drp.got.pack.pattern,
                  readyForAuthority: drp.got.pack.readyForAuthority,
                  checklist: drp.got.pack.legalBasis.map((i) => ({ id: i.id, status: i.status, required: i.required })),
                  verifyCommand: drp.verify.command,
                  tabD2: tabD2.tabId,
                  reportD2: reportD2.txHash,
                  probeToken: probe3.rec.tokenId,
                },
        },
      }),
    );
    log('evidence written', { bundle: path.relative(REPO_ROOT, bundleFile), summary: path.relative(REPO_ROOT, summaryFile) });

    step('verify demo');
    const report2 = await verifyDemo(
      { chain: new GrpcVerifyChain(grpc, BUREAU), bureau: BUREAU, anchorAccount: TESTNET_ANCHOR_ACCOUNT, genesis },
      bundle,
      { deadlineMs: 180_000 },
    );
    if (!report2.ok) process.stdout.write(`${renderReport(report2)}\n`);
    expectThat(report2.ok, 'opentab verify demo did not pass on the run record');
    log('verify demo passed', { bundle: path.relative(REPO_ROOT, bundleFile) });
    return { runId, bundleFile, summaryFile, passed: true };
  } finally {
    // A run that stops between a report and its cure cures the default here, before its services
    // stop: the buyer's lanes and the gate's receipts exist nowhere else in CI (cure.ts).
    if (leftDefaults.length > 0) await cureLeftDefaults(leftDefaults, { log, sleep });
    for (const close of ctx.closers.reverse()) {
      try {
        await close();
      } catch (e) {
        log('close failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}

/**
 * What `opentab verify demo` does not re-check in a golden-path record: the runner's own reads and
 * clocks. The companion says so next to the figures.
 */
export const NOT_RECHECKED =
  'Not re-checked by `opentab verify demo`: these figures in the table are the runner\'s own reads and clocks: the burst\'s duration and rate, `CI_WALLET`\'s ' +
  'next account nonce before and after the burst (`getNextAccountNonce`), the sponsor cost per paid call (summed from the fees the runner read) and the two 403 ' +
  'timings. `verify demo` re-checks the transactions, the line, the tabs and the receipt logs from the chain, and re-proves the reported default from the ' +
  'buyer\'s vouchers. The fee and energy figures in the tables below are the runner\'s reads too; `opentab verify tx <hash>` shows the chain\'s.';

export function summaryMarkdown(o: {
  readonly runId: string;
  readonly startedAt: Date;
  /** What produced the record: the GitHub run and commit, or the local commit. */
  readonly origin: RunOrigin;
  readonly lineId: bigint;
  readonly tabA: bigint;
  readonly tabD: bigint;
  readonly tabB: { readonly tabId: bigint; readonly httpCalls: number; readonly mcpCalls: number };
  /** The section on handshake bindings and MCP (transports.ts). */
  readonly transports: string;
  readonly sellers: readonly SellerRecord[];
  readonly txs: readonly TxMeasure[];
  readonly m: RunMeasurements;
  readonly report: { readonly cycle: number; readonly proven: bigint };
  readonly refusal: { readonly curl: string; readonly status: number; readonly response: string; readonly url: string };
  readonly setupCreated: readonly string[];
  readonly lineReused: boolean;
  /** The handshake's P1 checks at the CI tab-gates: on or off, why, and what the badge checks found. */
  readonly p1: string;
  readonly legs?: LegsSummary;
}): string {
  const rows = o.txs
    .map((t) => `| ${t.kind} | ${t.what.replace(/\|/g, '/')} | [${t.hash.slice(0, 8)}…](${explorerTx(t.hash)}) | ${t.energy} | ${ccd(t.feeMicroCcd)} | ${t.feePayer} |`)
    .join('\n');
  return `# Golden path run ${o.runId} (CI-flagged)

A golden-path run on Concordium **testnet** against \`tab_bureau\` [${bureauText}](${explorerInstance(BUREAU)}); what produced it is
the first line below. Everything here is CI-flagged: the buyer is the CI probe agent ${BUYER.token}, the sellers are CI agents registered under
\`https://ci.opentab.invalid/...\`, and line ${o.lineId} was attested by the flagged CI attestor (\`ci = true\` on chain,
left out of the usage metrics). The default and its cure are a CI exercise of the protocol, not a customer's default.
Machine-readable record: \`${o.runId}.json\` (\`opentab-evidence/v1\`). \`opentab verify demo --bundle\` re-checks its transactions,
line, tabs and receipt logs from the chain; it does not re-check the measurements below (see the note under them).

- Produced by: ${originText(o.origin)}
- Started: ${o.startedAt.toISOString()}
- Setup: ${o.setupCreated.length === 0 ? 'both CI sellers reused' : `created ${o.setupCreated.join(', ')}`}; line ${o.lineId} ${o.lineReused ? 'reused' : 'opened in this run'}
- Sellers: ${o.sellers.map((s) => `${s.slug} token ${s.tokenId} (wallet [${s.agentWallet.slice(0, 8)}…](${explorerAccount(s.agentWallet)}))`).join('; ')}
- Tab A ${o.tabA}: ${o.m.calls} paid calls on ${o.m.lanes} lanes, settled on time with a CloseAck. Tab D ${o.tabD}: the default leg.
- Tab B ${o.tabB.tabId}: seller 1 through its local agent (TEST ONLY), the handshake over A2A, ${o.tabB.httpCalls} calls over HTTP and ${o.tabB.mcpCalls} over MCP, settled on time with a CloseAck (while tab D waited for its report window).
- Handshake P1 checks at the CI tab-gates: ${o.p1}

## Measurements

| What | Value |
|---|---|
| Burst | ${o.m.calls} calls on ${o.m.lanes} lanes in ${(o.m.burstMs / 1000).toFixed(2)} s (${(o.m.calls / (o.m.burstMs / 1000)).toFixed(1)} calls/s) |
| CI_WALLET next nonce before / after the burst | ${o.m.walletNonceBefore} / ${o.m.walletNonceAfter} |
| Sponsor cost per paid call (tab A: openTab + settleTab + closeTab fees / ${o.m.calls}) | ${(o.m.sponsorPerPaidCallMicroCcd / 1e6).toFixed(6)} CCD |
| 403 past_due: the first call after the grace period (sent 1.5 s after it ended) was answered, after the grace end | ${o.m.pastDueAfterGraceMs === null ? 'n/a' : `${(o.m.pastDueAfterGraceMs / 1000).toFixed(1)} s`} |
| Default reported | cycle ${o.report.cycle}, ${ccd(o.report.proven)} CCD proven by the buyer's own vouchers |
| 403 owner_defaulted at seller 2, after DefaultReported finalized | ${o.m.timeTo403Ms === null ? 'n/a' : `${(o.m.timeTo403Ms / 1000).toFixed(1)} s`} |

${NOT_RECHECKED}

${o.transports}
## Transactions

| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Fee paid by |
|---|---|---|---|---|---|
${rows}

## The refusal at seller 2 (curl-reproducible)

A fresh handshake from the buyer to seller 2's tab-gate after the default was answered
\`${o.refusal.status}\`:

\`\`\`json
${o.refusal.response}
\`\`\`

The request, exactly as sent. The gate ran locally (\`${o.refusal.url}\`) for this run, and a hello is valid for 60 s
after its \`iat\` and once per nonce, so replaying it later gets a time or replay refusal instead; a fresh hello signed
by the line key gets the same \`owner_defaulted\` answer while the owner is flagged.

\`\`\`sh
${o.refusal.curl}
\`\`\`

${legsMarkdown(o.legs ?? { names: [], capStep: null, refusedLine: null, drp: null })}`;
}

/** What the optional legs did, for the Markdown companion. */
export interface LegsSummary {
  readonly names: readonly Leg[];
  readonly capStep: {
    readonly lineId: bigint;
    readonly probeToken: string;
    readonly sellerToken: string;
    readonly tabs: readonly { readonly tabId: bigint; readonly settlement: string; readonly acked: boolean; readonly stepK: number | null }[];
  } | null;
  readonly refusedLine: { readonly hash: string; readonly feeMicroCcd: bigint; readonly energy: bigint; readonly probeToken: string } | null;
  readonly drp: {
    readonly root: string;
    readonly anchorTx: string;
    readonly pattern: { readonly defaultedTabs: number; readonly ownerAccounts: number; readonly unpaidMicroCcd: string };
    readonly readyForAuthority: boolean;
    readonly checklist: readonly { readonly id: string; readonly status: string; readonly required: boolean }[];
    readonly verifyCommand: string;
    readonly tabD2: bigint;
    readonly reportD2: string;
    readonly probeToken: string;
  } | null;
}

/** The Markdown sections of the optional legs (and the DRP-1 note of a run without the drp leg). */
export function legsMarkdown(l: LegsSummary): string {
  const out: string[] = [];
  if (l.names.length > 0) out.push(`## Optional legs\n\nThis run added the optional legs ${l.names.map((n) => `\`${n}\``).join(', ')} (\`--legs\`; local runs only). All CI-labelled.\n`);
  if (l.capStep !== null) {
    const c = l.capStep;
    const rows = c.tabs
      .map((t) => `| ${t.tabId} | [${t.settlement.slice(0, 8)}…](${explorerTx(t.settlement)}) | ${t.acked ? 'yes' : 'no'} | ${t.stepK === null ? 'none' : `CapStepped, k = ${t.stepK}`} |`)
      .join('\n');
    out.push(`### Cap step (\`cap-step\`)

CI_OWNER's second agent (token ${c.probeToken}) holds cap line ${c.lineId} (T0, 100 CCD). With CI seller 3 (token ${c.sellerToken}, owner CI_SELLER_OWNER,
tabs up to 100 CCD at 25 CCD a call) it opened two tabs of 100 CCD one after the other, made four calls on each, and settled
each in cycle 0 (always OnTime) for exactly 100 CCD, the bureau's \`min_step\`. The first settlement went without a CloseAck
(the runner withheld the close request), the second with one. Only the acked settlement may step the ladder (spec §3.7), and it
did: CI_OWNER's standing key went from k = 0 to k = 1. The unacked one came first, while every other condition of a step held,
so the missing ack is the only reason it earned none. The 200 CCD moved from CI_PROBE2_WALLET to CI_SELLER3_WALLET, both team accounts.

| Tab | settleTab | CloseAck | Ladder |
|---|---|---|---|
${rows}
`);
  }
  if (l.refusedLine !== null) {
    const r = l.refusedLine;
    out.push(`### Rejected openLine (\`rejected-open-line\`)

While CI_OWNER's standing key was flagged by the default above, CI_OWNER sent \`openLine\` for its second agent (token ${r.probeToken})
with valid terms and a CI attestation. The bureau rejected it on chain with \`Flagged\` (-7316): the same owner's second agent is
refused. Transaction [${r.hash.slice(0, 8)}…](${explorerTx(r.hash)}) is finalized as failed (${r.energy} NRG, fee ${ccd(r.feeMicroCcd)} CCD paid
by CI_OWNER); the bundle expects that rejection (\`expect.rejectCode\`), and \`opentab verify demo\` checks it, including that
CI_OWNER was flagged at the block before.
`);
  }
  if (l.drp !== null) {
    const d = l.drp;
    const items = d.checklist.map((i) => `${i.id} ${i.status}${i.required ? '' : ' (informational)'}`).join('; ');
    out.push(`## DRP-1 (\`drp\`, CI)

CI_OWNER2's agent (token ${d.probeToken}) also ran up an unpaid tab with seller 1 (tab ${d.tabD2}, report
[${d.reportD2.slice(0, 8)}…](${explorerTx(d.reportD2)})), so seller 1 held unpaid defaults by two owner accounts. Seller 1 asked a local
Bureau (agents/bureau, nonces in a SQLite file outside the repository) for a DRP-1 pack with a \`DrpRequestV1\` that its session
key signed inside keyd (\`signDrpRequest\`). The Bureau built the pack from chain data only and anchored its root with a
RegisterData from ANCHOR: [${d.anchorTx.slice(0, 8)}…](${explorerTx(d.anchorTx)}).

- Root: \`${d.root}\`
- Pattern: ${d.pattern.defaultedTabs} unpaid defaulted tabs by ${d.pattern.ownerAccounts} owner accounts, ${ccd(BigInt(d.pattern.unpaidMicroCcd))} CCD unpaid when built
- Ready for an Authority: ${d.readyForAuthority ? 'yes' : 'no'} (checklist: ${items})
- \`${d.verifyCommand}\` recomputed the root from the pack and its key and found the anchor: passed

This is a CI exercise between team test identities (CI_OWNER and CI_OWNER2 are credentials of the ops test identity in
\`docs/provenance.md\`), not a case for an Authority. The pack says so: every default carries \`ci: true\` and its
\`no_ci_lines\` item is \`not_met\`. The pack and its key stay with the claimant (the runner's state directory) and are not
published; the bundle carries the anchor with the expected root. Both defaults were cured in the same run.
`);
  } else {
    out.push(`## DRP-1

Not run in this run. DRP-1 packs are built for a malpractice pattern across at least two owner accounts
(\`pattern_across_accounts\`); the default path's default involves one owner (CI_OWNER), so the claimant route would answer
\`no_malpractice_pattern\` by design, and the default is cured in the same run. The optional \`drp\` leg (\`--legs drp\`) adds a
second owner's default and runs the route.
`);
  }
  return out.join('\n');
}
