/**
 * The owner's kill switch on testnet (see plan.ts and e2e/testnet/README.md, "Kill switch"): a fresh
 * CI line of agent 1307, a tab with CI seller 1 through a local tab-gate and a few paid calls, then
 * `closeLine` built by the facilitator's `POST /sponsor/build` and checked by the web app's own
 * `closeLine` (what `/close/<lineId>` runs), signed by CI_OWNER as sender. The very next paid call
 * must be refused with the answer `check_spend` gives on chain; the open tab must still settle
 * what was used; then seller 1's wallet closes the tab, a new tab on the closed line is refused, and
 * `opentab verify` must pass on the closeLine, the settlement and the record. `opentab watch --owner
 * <CI_OWNER>` runs alongside and its lines for the run's line and tab go in the record. CI accounts
 * only, CI-labelled, local runs only. The record is `e2e/runs/<date>-kill-switch-<HHMMSS>Z.json`
 * (`opentab-evidence/v1`) with a `.md` companion.
 *
 * The dry run reads the chain and the repository's records only, asks GitHub whether a nightly is
 * going, and checks that each key file and keyd key a run reads exists without opening it. It signs
 * and sends nothing and starts nothing.
 *
 * Keys stay where the golden path keeps them: account exports are read by path when a transaction
 * is signed; session keys only inside keyd processes this run starts.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BlockHash } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import type { Tab } from '@opentab/client';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type AgentView,
  agentTokenAddress,
  closeAckFor,
  CloseAckV1Codec,
  ed25519KeyId,
  encodeCloseTabParams,
  type ExternalKeyId,
  fromHex,
  isFlagged,
  type LineView,
  type Registration,
  type SellerView,
  type Standing,
  type StandingKey,
  TESTNET_CIS8004,
  TESTNET_GENESIS_HEX,
  testnetGenesis,
} from '@opentab/codec';
import { fetchTransport, HandshakeInitiator, type HandshakeChain, registryAdapters } from '@opentab/handshake';
import { KeyFileAccountSigner, type KeyInfo } from '@opentab/keyd';
import { createTestnetGrpcClient } from '@opentab/registry';
import { renderReport, verifyReceipts } from '@useopentab/cli';
import { httpFacilitatorClient } from '../../../../apps/web/src/api/facilitator.js';
import { closeLine } from '../../../../apps/web/src/lib/closeLine.js';
import { Chain, type TxFacts } from '../chain.js';
import type { DryRunResult } from '../cli.js';
import { type AccountName, ACCOUNTS, BUREAU, BUYER, CCD, CI_ATTESTOR, defaultPaths, keyFileOf, type Paths, PRICE } from '../config.js';
import { ccd, explorerTx, receiptLog, runOrigin, type TxMeasure } from '../evidence.js';
import { expectEqual, expectThat, log, step, until } from '../expect.js';
import { assertTestnetGenesis, testnetNode } from '../grpc.js';
import { againWhileKeydUnavailable, findKey, type KeydDaemon, keysOf, privateDir, startKeyd } from '../keyd.js';
import { type CiRecord, readCiRecord } from '../record.js';
import { type HandshakeExchange, recordingTransport, sponsoredSender, startBuyer, startFacilitator, startGate, startUpstream } from '../services.js';
import { bureauText, closeCiLine, openCiLine, sellerProblem } from '../setup.js';
import { cliVerify } from './cliVerify.js';
import {
  activeNightlies,
  buyerAgentProblem,
  closeLineProblem,
  expectedRefusal,
  FEE_ESTIMATE,
  jsonObjectOf,
  KS_LINE_SPEC,
  KS_LINE_TERMS,
  KS_SELLER,
  KS_STATE_FORMAT,
  KS_TAB,
  type KillSwitchState,
  type KillSwitchSurvey,
  killSwitchReadiness,
  killSwitchRunIdFor,
  ownerProblem,
  probeKeyProblem,
  protectedLines,
  refusalProblems,
  voucherIssuedAtOf,
  watchEventsOf,
  watchLineClosed,
  writeKillSwitchState,
} from './plan.js';
import { errorCodeOf, type KillSwitchFacts, killSwitchBundle, killSwitchMarkdown, type VerifyOutcome } from './record.js';
import { keyFileSponsoredWallet } from './wallet.js';
import { type OwnerWatch, startOwnerWatch } from './watch.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CI_RECORD_FILE = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet-ci.json');
const RUNS_DIR = path.join(REPO_ROOT, 'e2e', 'runs');

/** Where the kill switch keeps its state (everything outside the repository). */
export interface KsPaths extends Paths {
  /** `<GP_STATE_DIR>/kill-switch`: the run states, keyd lane state and seller 1's receipt store of these runs. */
  readonly ksStateDir: string;
}

export function ksPaths(env: NodeJS.ProcessEnv = process.env): KsPaths {
  const p = defaultPaths(env);
  return { ...p, ksStateDir: path.join(p.stateDir, 'kill-switch') };
}

/** The chain reads of the dry run and of the run's preflight (read-only). */
export interface KillSwitchReads {
  genesisHex(): Promise<string>;
  agentOf(token: bigint): Promise<AgentView | null>;
  ownerOfKey(key: ExternalKeyId): Promise<Registration | null>;
  lineOf(lineId: bigint): Promise<LineView | null>;
  sellerOf(token: bigint): Promise<SellerView | null>;
  standingOf(key: StandingKey): Promise<Standing>;
  credentialExpiries(owner: Uint8Array): Promise<readonly bigint[]>;
  balance(address: string): Promise<bigint>;
}

export interface KillSwitchDryRunDeps {
  readonly reads: KillSwitchReads;
  readonly ciRecord: () => Promise<CiRecord | null>;
  /** Whether a path exists (never opened). */
  readonly exists: (file: string) => boolean;
  /** The JSON `gh run list --workflow nightly-testnet.yml` prints (throws when gh cannot answer). */
  readonly nightly: () => Promise<string>;
  readonly now: () => bigint;
}

/** The reads over the public node (retried, read-only). */
export function grpcReads(grpc: ConcordiumGRPCNodeClient, chain: Chain = new Chain(grpc)): KillSwitchReads {
  const credentials = registryAdapters({ client: grpc, bureau: BUREAU, cache: { ttlMs: 0 } }).credentials;
  return {
    genesisHex: async () => BlockHash.toHexString((await grpc.getConsensusStatus()).genesisBlock),
    agentOf: (token) => chain.registry.agentOf(token),
    ownerOfKey: (key) => chain.registry.ownerOfKey(key),
    lineOf: (id) => chain.lineOf(id),
    sellerOf: (token) => chain.sellerOf(token),
    standingOf: (key) => chain.standingOf(key),
    credentialExpiries: (owner) => credentials.credentialExpiries(owner),
    balance: (address) => chain.balance(address),
  };
}

/** `gh run list` of the nightly workflow (the five newest runs), as JSON. */
export async function ghNightly(): Promise<string> {
  const { stdout } = await promisify(execFile)('gh', ['run', 'list', '--workflow', 'nightly-testnet.yml', '--limit', '5', '--json', 'databaseId,status,createdAt,event'], {
    cwd: REPO_ROOT,
    timeout: 30_000,
  });
  return stdout;
}

/** The id the next openLine gets: lines are numbered from 0 and never deleted. */
async function nextLineId(lineOf: (id: bigint) => Promise<LineView | null>, max = 10_000n): Promise<bigint> {
  for (let id = 0n; id < max; id++) if ((await lineOf(id)) === null) return id;
  throw new Error(`more than ${max} lines on chain`);
}

/** `sellerProblem` (setup.ts) reads only the agent, its key's CIS-8 registration and the seller record. */
const sellerReads = (r: KillSwitchReads): Chain => ({ registry: { agentOf: r.agentOf, ownerOfKey: r.ownerOfKey }, sellerOf: r.sellerOf }) as unknown as Chain;

const ownerKey = (): StandingKey => ({ kind: 'account', account: accountAddressFromBase58(ACCOUNTS.CI_OWNER) });
const probeKeyId = (): ExternalKeyId => ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32));

/** Everything a run depends on, read-only: the survey {@link killSwitchReadiness} turns into blockers and notes. Fails (throws) when the node is not testnet. */
export async function surveyKillSwitch(env: NodeJS.ProcessEnv, paths: KsPaths, deps: KillSwitchDryRunDeps): Promise<KillSwitchSurvey> {
  const { reads } = deps;
  const genesis = await reads.genesisHex();
  if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`the node is not testnet: genesis ${genesis}, expected ${TESTNET_GENESIS_HEX}`);
  const nowMs = deps.now();
  let nightly: KillSwitchSurvey['nightly'];
  try {
    nightly = { active: activeNightlies(await deps.nightly()) };
  } catch (e) {
    nightly = { error: e instanceof Error ? e.message.split('\n')[0] ?? e.message : String(e) };
  }
  const record = await deps.ciRecord();
  const seller1 = record?.sellers.find((s) => s.slug === KS_SELLER.slug) ?? null;
  const standing = await reads.standingOf(ownerKey());
  const keyFile = (name: AccountName): string => keyFileOf(name, env, paths.keysDir);
  const keydKey = (dir: string, name: string): string => path.join(dir, `${name}.key.json`);
  const files = [
    { what: 'CI_OWNER export (openLine, closeLine)', file: keyFile('CI_OWNER') },
    { what: 'CI_WALLET export (the buyer wallet: openTab, settleTab)', file: keyFile('CI_WALLET') },
    { what: "SPONSOR export (the facilitator's sponsor)", file: keyFile('SPONSOR') },
    { what: "SPONSOR2 export (the facilitator's relay; the facilitator needs it to start, the run relays nothing)", file: keyFile('SPONSOR2') },
    { what: 'CI_SELLER1_WALLET export (closeTab)', file: keyFile('CI_SELLER1_WALLET') },
    { what: 'keyd key ci-probe (the line\'s session key)', file: keydKey(paths.buyerKeyDir, 'ci-probe') },
    { what: `keyd key ${KS_SELLER.keyName}`, file: keydKey(paths.sellerKeyDir, KS_SELLER.keyName) },
    { what: `keyd key ${CI_ATTESTOR.keyName} (openLine)`, file: keydKey(paths.attestorKeyDir, CI_ATTESTOR.keyName) },
  ].map((f) => ({ ...f, exists: deps.exists(f.file) }));
  const balanceRows: { name: AccountName; min: bigint; forWhat: string }[] = [
    { name: 'CI_OWNER', min: 2n * FEE_ESTIMATE, forWhat: 'openLine, and a closeLine of its own if a run stops before the sponsored one' },
    { name: 'SPONSOR', min: 4n * FEE_ESTIMATE, forWhat: 'four sponsored transactions: openTab, closeLine, settleTab, closeTab' },
    { name: 'CI_WALLET', min: 1n * CCD, forWhat: `the settlement, ${ccd(BigInt(KS_TAB.calls) * PRICE)} CCD` },
  ];
  const balances = [];
  for (const b of balanceRows) balances.push({ name: b.name, balance: await reads.balance(ACCOUNTS[b.name]), min: b.min, forWhat: b.forWhat });
  return {
    ci: env.GITHUB_ACTIONS === 'true',
    nightly,
    buyerProblem: buyerAgentProblem(await reads.agentOf(BUYER.token)),
    keyProblem: probeKeyProblem(await reads.ownerOfKey(probeKeyId()), probeKeyId()),
    sellerProblem: seller1 === null ? 'not in docs/deployments/testnet-ci.json: run the golden path locally once' : await sellerProblem(sellerReads(reads), seller1, KS_SELLER),
    ownerProblem: ownerProblem({
      flagged: isFlagged(standing, nowMs),
      openDefaults: standing.openDefaults,
      expiries: await reads.credentialExpiries(accountAddressFromBase58(ACCOUNTS.CI_OWNER)),
      validUntil: nowMs + KS_LINE_TERMS.validForMs,
    }),
    nextLineId: await nextLineId((id) => reads.lineOf(id)),
    protectedIds: protectedLines(record),
    files,
    balances,
  };
}

/** The dry run (kill-switch.ts without `--execute`): reads only, signs and sends nothing. */
export async function dryRunKillSwitch(env: NodeJS.ProcessEnv = process.env, deps: Partial<KillSwitchDryRunDeps> = {}): Promise<DryRunResult> {
  const paths = ksPaths(env);
  log('kill switch dry run (reads only; signs and sends nothing)', { bureau: bureauText, labelled: 'CI' });
  step('dry run');
  const survey = await surveyKillSwitch(env, paths, {
    reads: deps.reads ?? grpcReads(testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) })),
    ciRecord: deps.ciRecord ?? (() => readCiRecord(CI_RECORD_FILE)),
    exists: deps.exists ?? ((file) => existsSync(file)),
    nightly: deps.nightly ?? ghNightly,
    now: deps.now ?? (() => BigInt(Date.now())),
  });
  const { blockers, notes } = killSwitchReadiness(survey);
  return { ready: blockers.length === 0, notes: [...blockers.map((b) => `BLOCKER ${b}`), ...notes] };
}

// ---------------------------------------------------------------------------------------------
// Execute

/** The commit the repository is at and whether tracked files changed (read-only `git`), or null without git. */
function localCommit(): { commit: string; dirty: boolean } | null {
  try {
    const git = (args: string[]): string => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
    return { commit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain', '--untracked-files=no']) !== '' };
  } catch {
    return null;
  }
}

const nameOf = (address: string | null): string => (address === null ? 'nobody' : ((Object.entries(ACCOUNTS) as [AccountName, string][]).find(([, a]) => a === address)?.[0] ?? address));

async function requireKey(daemon: KeydDaemon, publicKey: string, what: string): Promise<KeyInfo> {
  const key = findKey(await keysOf(daemon), publicKey);
  expectThat(key !== null, `no keyd key with public key ${publicKey} (${what}) in keyd "${daemon.label}"`);
  return key;
}

/** One paid call, made again while keyd refuses its voucher `unavailable` (keyd.ts). */
function paidCall(tab: Tab, url: string): Promise<number> {
  return againWhileKeydUnavailable(async () => {
    const res = await tab.fetch(url);
    await res.arrayBuffer();
    return res.status;
  });
}

const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : e instanceof Error ? e.name : 'error';
};

export interface KillSwitchResult {
  readonly runId: string;
  readonly bundleFile: string;
  readonly summaryFile: string;
}

/** The run (kill-switch.ts --execute): real testnet transactions on CI accounts. */
export async function runKillSwitch(env: NodeJS.ProcessEnv = process.env): Promise<KillSwitchResult> {
  const startedAt = new Date();
  const runId = killSwitchRunIdFor(startedAt);
  const paths = ksPaths(env);
  const origin = runOrigin(env, localCommit);
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) });
  const chain = new Chain(grpc);
  // Finalized-block streams (the gate's watcher): a long deadline, as the golden path's.
  const streamGrpc = createTestnetGrpcClient({ timeoutMs: 6 * 3_600_000 });
  const reads = grpcReads(grpc, chain);
  const genesis = testnetGenesis();
  const txs: TxMeasure[] = [];
  const closers: (() => Promise<unknown> | void)[] = [];
  const keyFile = (name: AccountName): string => keyFileOf(name, env, paths.keysDir);
  const stateFile = path.join(paths.ksStateDir, `${runId}.json`);
  let state: KillSwitchState = { format: KS_STATE_FORMAT, runId, lineId: null, tabId: null, txs: [], failed: null, updatedAt: new Date().toISOString() };
  const save = async (patch: Partial<KillSwitchState>): Promise<void> => {
    state = { ...state, ...patch, updatedAt: new Date().toISOString() };
    await writeKillSwitchState(stateFile, state);
  };
  const noteTx = (kind: string, hash: string): Promise<void> => save({ txs: [...state.txs, { kind, hash }] });
  log('kill switch', { runId, bureau: bureauText, labelled: 'CI', origin, state: stateFile });

  const measure = (facts: TxFacts, kind: TxMeasure['kind'], what: string, expect: TxMeasure['expect']): TxMeasure => {
    const m: TxMeasure = { hash: facts.hash, kind, what, energy: facts.energy, feeMicroCcd: facts.costMicroCcd, feePayer: nameOf(facts.sponsor ?? facts.sender), ...(expect === undefined ? {} : { expect }) };
    txs.push(m);
    log('tx', { kind, what, hash: facts.hash, explorer: explorerTx(facts.hash), energy: facts.energy, fee: ccd(facts.costMicroCcd), payer: m.feePayer });
    return m;
  };

  // What the cleanup in `finally` must undo when the run stops part way.
  let lineId: bigint | null = null;
  let protectedIds: readonly bigint[] = [];
  /** The sponsored closeLine's hash, once the wallet sent it. */
  let closeLineHash: string | null = null;
  let tab: Tab | null = null;
  let settled = false;
  let tabClosed = false;
  let closeBySeller: ((tabId: bigint, why: string) => Promise<TxFacts>) | null = null;
  let watch: OwnerWatch | null = null;

  try {
    // 1. Preflight: the dry run's checks, which must all hold -------------------------------------
    step('preflight');
    expectThat(env.GITHUB_ACTIONS !== 'true', 'the kill switch runs locally only: CI holds no CI_OWNER key (e2e/testnet/README.md)');
    await assertTestnetGenesis(grpc);
    await privateDir(paths.ksStateDir);
    await save({});
    const survey = await surveyKillSwitch(env, paths, { reads, ciRecord: () => readCiRecord(CI_RECORD_FILE), exists: existsSync, nightly: ghNightly, now: () => BigInt(Date.now()) });
    const { blockers, notes } = killSwitchReadiness(survey);
    for (const n of notes) log('plan', { note: n });
    expectThat(blockers.length === 0, `not ready: ${blockers.join('; ')}`);
    protectedIds = survey.protectedIds;
    const record = await readCiRecord(CI_RECORD_FILE);
    const seller1 = record?.sellers.find((s) => s.slug === KS_SELLER.slug);
    expectThat(seller1 !== undefined, `${KS_SELLER.slug} is not in docs/deployments/testnet-ci.json`);
    const seller1Token = BigInt(seller1.tokenId);
    const seller1Pub = fromHex(seller1.sessionKey.publicKey, 32);
    const openLimitsBefore = (await chain.standingOf(ownerKey())).openLimits;

    // 2. Services: keyd (buyer, seller 1, the CI attestor), the facilitator, the upstream, seller 1's gate, the watch
    step('services');
    const runDir = path.join(paths.stateDir, 'run');
    const buyerKeyd = await startKeyd({ label: 'ks-buyer', keyDir: paths.buyerKeyDir, stateDir: path.join(paths.ksStateDir, 'keyd-state-buyer'), socketPath: path.join(runDir, 'kb.sock') });
    closers.push(() => buyerKeyd.stop());
    const sellerKeyd = await startKeyd({ label: 'ks-sellers', keyDir: paths.sellerKeyDir, stateDir: path.join(paths.ksStateDir, 'keyd-state-sellers'), socketPath: path.join(runDir, 'ks.sock') });
    closers.push(() => sellerKeyd.stop());
    const attestorKeyd = await startKeyd({
      label: 'ks-attestor',
      keyDir: paths.attestorKeyDir,
      stateDir: path.join(paths.ksStateDir, 'keyd-state-attestor'),
      socketPath: path.join(runDir, 'ka.sock'),
      ciOwners: [ACCOUNTS.CI_OWNER],
    });
    closers.push(() => attestorKeyd.stop());
    const buyerKey = await requireKey(buyerKeyd, BUYER.sessionPublicKey, 'the CI probe session key');
    expectEqual(buyerKey.role, 'buyer', 'ci-probe role');
    const sellerKey = await requireKey(sellerKeyd, seller1.sessionKey.publicKey, `${KS_SELLER.slug} session key`);
    const attestorKey = await requireKey(attestorKeyd, CI_ATTESTOR.publicKey, 'the CI attestor');
    expectEqual(attestorKey.role, 'ci-attestor', 'CI attestor key role');
    const facilitator = await startFacilitator({ grpc, sponsorKeyFile: keyFile('SPONSOR'), relayKeyFile: keyFile('SPONSOR2') });
    closers.push(() => facilitator.close());
    const upstream = await startUpstream();
    closers.push(() => upstream.close());
    await privateDir(path.join(paths.ksStateDir, 'stores'));
    const gate = await startGate({
      grpc,
      streamGrpc,
      sellerToken: seller1Token,
      payTo: seller1.agentWallet,
      signer: sellerKeyd.client.seller(sellerKey.name),
      storePath: path.join(paths.ksStateDir, 'stores', `${KS_SELLER.slug}.sqlite`),
      upstreamUrl: upstream.url,
      facilitatorUrl: facilitator.url,
    });
    closers.push(() => gate.close());
    const sender = sponsoredSender(grpc, facilitator.url);
    const sellerWallet = await KeyFileAccountSigner.fromFile(keyFile('CI_SELLER1_WALLET'));
    closers.push(() => sellerWallet.destroy());
    expectEqual(sellerWallet.address, ACCOUNTS.CI_SELLER1_WALLET, 'the key file of CI_SELLER1_WALLET');
    closeBySeller = async (tabId, why) => {
      const t = await chain.tabOf(tabId);
      expectThat(t !== null && accountAddressToBase58(t.sellerWallet) === ACCOUNTS.CI_SELLER1_WALLET, `tab ${tabId} is not with seller 1's wallet`);
      const sent = await sender.submit(sellerWallet, 'closeTab', encodeCloseTabParams(tabId));
      await noteTx('closeTab', sent.txHash);
      const facts = await chain.tx(sent.txHash);
      expectThat(facts.ok && facts.bureauEvents.some((e) => e.type === 'TabClosed' && e.tabId === tabId), `closeTab ${tabId} logged no TabClosed`);
      measure(facts, 'closeTab', `closeTab ${tabId} by seller 1's wallet: ${why}`, { sender: ACCOUNTS.CI_SELLER1_WALLET, tabId: tabId.toString() });
      return facts;
    };
    // `opentab watch` from before the line opens, so it prints the line's whole life.
    watch = startOwnerWatch(ACCOUNTS.CI_OWNER, env);
    const watchReady = await watch.waitFor((ls) => (ls.some((l) => l.startsWith('Watching ')) ? true : null), 60_000);
    log('opentab watch', { ready: watchReady === true, stderr: watch.stderr().trim().slice(-300) });

    // 3. A fresh CI line ------------------------------------------------------------------------
    step('openLine');
    const opened = await openCiLine({ chain, grpc, attestor: attestorKeyd.client.attestor(attestorKey.name), ownerKeyFile: keyFile('CI_OWNER'), spec: KS_LINE_SPEC });
    lineId = opened.lineId;
    await save({ lineId: lineId.toString() });
    await noteTx('openLine', opened.txHash);
    expectThat(!protectedIds.includes(lineId), `the new line got a protected id ${lineId}`);
    const openLineFacts = await chain.tx(opened.txHash);
    measure(openLineFacts, 'openLine', `openLine ${lineId}: CI line of agent ${BUYER.token} pinning ci-probe (${ccd(KS_LINE_TERMS.lineLimit)} CCD, valid 3 hours), attested by the CI attestor`, {
      sender: ACCOUNTS.CI_OWNER,
      lineId: lineId.toString(),
    });
    const fresh = await chain.lineOf(lineId);
    expectThat(fresh !== null && fresh.status === 'Active' && fresh.ci && fresh.lineLimit === KS_LINE_TERMS.lineLimit, `line ${lineId} is not the Active CI line the run asked for`);

    // 4. The tab, through seller 1's gate -------------------------------------------------------
    step('openTab');
    const buyer = await startBuyer({ grpc, lineId, signer: buyerKeyd.client.buyer(buyerKey.name), walletKeyFile: keyFile('CI_WALLET'), facilitatorUrl: facilitator.url });
    closers.push(() => buyer.wallet.destroy());
    const openedTab = await buyer.client.openTab({ url: gate.url, sellerToken: seller1Token, payTo: seller1.agentWallet, limit: KS_TAB.limit, cycleMs: KS_TAB.cycleMs, maxLanes: KS_TAB.maxLanes, maxPricePerCall: PRICE });
    tab = openedTab.tab;
    const tabId = tab.tabId;
    await save({ tabId: tabId.toString() });
    await noteTx('openTab', openedTab.openTx.txHash);
    const openTabFacts = await chain.tx(openedTab.openTx.txHash);
    expectEqual(openTabFacts.sender, BUYER.wallet, 'openTab sender');
    expectEqual(openTabFacts.sponsor, ACCOUNTS.SPONSOR, 'openTab sponsor');
    expectThat(openTabFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabId && e.lineId === lineId && e.sellerToken === seller1Token), 'openTab logged no TabOpened for this tab, line and seller');
    measure(openTabFacts, 'openTab', `openTab ${tabId} on line ${lineId} with seller 1 (${ccd(KS_TAB.limit)} CCD, one-hour cycle), sponsored, sent by CI_WALLET`, { sender: BUYER.wallet, tabId: tabId.toString() });

    step('paid calls');
    for (let i = 0; i < KS_TAB.calls; i++) expectEqual(await paidCall(tab, `${gate.url}/v1/quote?i=ks-${i}`), 200, `call ${i + 1} status`);
    const receipted = BigInt(KS_TAB.calls) * PRICE;
    expectEqual(tab.status().receiptedTotal, receipted, 'receipted total');
    const spendBefore = await chain.checkSpend(tabId, receipted + PRICE);
    expectThat(spendBefore.go, `check_spend before the close: ${JSON.stringify(spendBefore)}`);

    // 5. The kill switch: closeLine as the /close page sends it --------------------------------------
    step('closeLine');
    const preClose = await chain.lineOf(lineId);
    const problem = closeLineProblem({ lineId, openedByRun: opened.lineId, protectedIds, line: preClose });
    expectThat(problem === null, problem ?? '');
    expectThat(preClose !== null && preClose.openTabs.includes(tabId), `tab ${tabId} is not open on line ${lineId}`);
    const limitsBeforeClose = (await chain.standingOf(ownerKey())).openLimits;
    const wallet = keyFileSponsoredWallet({ grpc, keyFile: keyFile('CI_OWNER'), account: ACCOUNTS.CI_OWNER });
    const closed = await closeLine({ facilitator: httpFacilitatorClient(facilitator.url), wallet }, { lineId, bureau: BUREAU, sender: ACCOUNTS.CI_OWNER, nowMs: Date.now() });
    closeLineHash = closed.txHash;
    await noteTx('closeLine', closed.txHash);
    const closeFacts = await chain.tx(closed.txHash);
    const finalSeenAt = Date.now();
    expectThat(closeFacts.ok, `closeLine ${closed.txHash} failed: ${closeFacts.rejectReason ?? ''}`);
    expectEqual(closeFacts.sender, ACCOUNTS.CI_OWNER, 'closeLine sender');
    expectEqual(closeFacts.sponsor, ACCOUNTS.SPONSOR, 'closeLine sponsor');
    expectEqual(closed.summary.sponsor, ACCOUNTS.SPONSOR, "the sponsor the facilitator's build named");
    expectThat(closeFacts.bureauEvents.some((e) => e.type === 'LineClosed' && e.lineId === lineId), 'closeLine logged no LineClosed for the line');
    expectThat(!closeFacts.bureauEvents.some((e) => e.type === 'TabClosed' && e.tabId === tabId), 'closeLine closed the tab at once (its buyer-side close was not due)');
    const lineAfter = await chain.lineOf(lineId);
    expectEqual(lineAfter?.status, 'Closed', 'the line after closeLine');
    const tabAfter = await chain.tabOf(tabId);
    expectThat(tabAfter !== null && tabAfter.status === 'Active' && tabAfter.closeRequestedAt !== null, 'the tab is not Active with a close request after closeLine');
    const closeRequestedAt = tabAfter.closeRequestedAt;
    const limitsAfterClose = (await chain.standingOf(ownerKey())).openLimits;
    const released = limitsBeforeClose - limitsAfterClose;
    expectEqual(released, preClose.lineLimit - preClose.openTotal, "CI_OWNER's open limits released by closeLine");
    measure(closeFacts, 'closeLine', `closeLine ${lineId} by CI_OWNER, sponsored through /sponsor/build (the web app's closeLine): the kill switch; tab ${tabId} left open with a close request`, {
      sender: ACCOUNTS.CI_OWNER,
      lineId: lineId.toString(),
    });
    const spendAfter = await chain.checkSpend(tabId, receipted + PRICE);
    const expected = expectedRefusal(spendAfter);
    expectThat(expected !== null, 'check_spend still answers Go after closeLine');
    log('check_spend after closeLine', { decision: spendAfter, expected });

    // 6. The very next paid call ------------------------------------------------------------------
    step('the next paid call');
    // The gate learns of the close from its finalized-block watcher (LineClosed drops what its
    // check_spend cache held for the line and its tabs). The call goes once that block is applied.
    await until('the gate to apply the closeLine block', async () => ((gate.watcherStats().lastBlockHeight ?? -1n) >= closeFacts.blockHeight ? true : undefined), 120_000, 100);
    const gateLagMs = Date.now() - finalSeenAt;
    const servedBefore = upstream.served();
    const res = await tab.fetch(`${gate.url}/v1/quote?i=ks-after-close`);
    const refusalBody = await res.text();
    const refusedAt = new Date();
    const issuedAt = voucherIssuedAtOf(buyer.wire.at(-1)?.paymentSignature ?? null);
    const upstreamReached = upstream.served() !== servedBefore;
    log('the next paid call', { status: res.status, body: refusalBody, issuedAt, closeRequestedAt, gateLagMs });
    const mismatch = refusalProblems({ status: res.status, body: jsonObjectOf(refusalBody) }, expected);
    expectThat(mismatch.length === 0, `the gate's answer is not the refusal check_spend gives: ${mismatch.join('; ')} (body ${refusalBody})`);
    expectThat(!upstreamReached, 'the refused call reached the upstream API');
    expectEqual(tab.status().receiptedTotal, receipted, 'receipted total after the refused call');

    // 7. The open tab still settles what was used -----------------------------------------------------
    step('settleTab after the close');
    const settlement = await tab.settle({ through: 'current' });
    expectThat(settlement !== null, 'nothing settled');
    await noteTx('settleTab', settlement.txHash);
    settled = true;
    expectEqual(settlement.amount, receipted, 'settled amount');
    expectThat(settlement.acked && settlement.ackSig !== null, 'the settlement has no CloseAck');
    expectThat(CloseAckV1Codec.verify(closeAckFor(settlement.close), settlement.ackSig, seller1Pub, { strict: true }), "the CloseAck is not signed by seller 1's key");
    const settleFacts = await chain.tx(settlement.txHash);
    expectEqual(settleFacts.sender, BUYER.wallet, 'settleTab sender');
    expectEqual(settleFacts.sponsor, ACCOUNTS.SPONSOR, 'settleTab sponsor');
    const tabSettled = settleFacts.bureauEvents.find((e) => e.type === 'TabSettled' && e.tabId === tabId);
    expectThat(tabSettled?.type === 'TabSettled' && tabSettled.acked, 'settleTab logged no acked TabSettled for the tab');
    expectThat(
      settleFacts.transfers.length === 1 && settleFacts.transfers[0]!.to === seller1.agentWallet && settleFacts.transfers[0]!.amount === receipted,
      `settleTab did not forward exactly ${ccd(receipted)} CCD to seller 1's wallet`,
    );
    expectEqual(await chain.bureauBalance(settleFacts.blockHash), 0n, 'tab_bureau balance after settleTab');
    measure(settleFacts, 'settleTab', `settleTab ${tabId} cycle ${tabSettled.cycle} after closeLine ${lineId}: ${ccd(receipted)} CCD to seller 1 wallet, ${tabSettled.onTime ? 'OnTime' : 'Late'}, acked`, {
      sender: BUYER.wallet,
      tabId: tabId.toString(),
      amountMicroCcd: receipted.toString(),
    });

    step('closeTab');
    const closeTabFacts = await closeBySeller(tabId, `settled after line ${lineId} was closed`);
    tabClosed = true;
    const lineEnd = await chain.lineOf(lineId);
    expectThat(lineEnd !== null && lineEnd.openTabs.length === 0 && lineEnd.openTotal === 0n, `line ${lineId} still holds open tabs`);
    const openLimitsAfter = (await chain.standingOf(ownerKey())).openLimits;
    expectEqual(openLimitsAfter, openLimitsBefore, "CI_OWNER's open limits at the end (as before the line)");

    // 8. A new tab on the closed line ------------------------------------------------------------------
    step('a new tab on the closed line');
    let sdkCode: string | null = null;
    try {
      await buyer.client.openTab({ url: gate.url, sellerToken: seller1Token, payTo: seller1.agentWallet, limit: KS_TAB.limit, cycleMs: KS_TAB.cycleMs, maxLanes: KS_TAB.maxLanes, maxPricePerCall: PRICE });
    } catch (e) {
      sdkCode = codeOf(e);
    }
    expectThat(sdkCode !== null, 'the buyer SDK opened a tab on a closed line');
    // A buyer that skips its own line check (it still sees the line as it was before the close)
    // sends the hello anyway: the gate reads the line and refuses.
    const exchanges: HandshakeExchange[] = [];
    const real = chain.registry;
    const stale: HandshakeChain = {
      agentOf: (t) => real.agentOf(t),
      ownerOfKey: (k) => real.ownerOfKey(k),
      sellerOf: (t) => real.sellerOf(t),
      standingOf: (k) => real.standingOf(k),
      registryModulesOk: () => real.registryModulesOk(),
      lineOf: async (id) => (id === lineId ? preClose : real.lineOf(id)),
    };
    const initiator = new HandshakeInitiator({
      chain: stale,
      signer: buyerKeyd.client.buyer(buyerKey.name),
      genesis,
      bureau: BUREAU,
      buyerToken: BUYER.token,
      lineId,
      transport: recordingTransport(fetchTransport({ allowPrivateHosts: true }), exchanges),
    });
    let probeCode: string | null = null;
    try {
      await initiator.open({ url: openedTab.handshake.url, sellerBadge: agentTokenAddress(TESTNET_CIS8004, seller1Token), limit: KS_TAB.limit, cycleMs: KS_TAB.cycleMs, maxLanes: KS_TAB.maxLanes, maxPricePerCall: PRICE, cycleBudget: KS_TAB.limit });
    } catch (e) {
      probeCode = codeOf(e);
    }
    const probe = exchanges.at(-1) ?? null;
    log('a new tab on the closed line', { sdk: sdkCode, gateStatus: probe?.status ?? null, gateBody: probe?.responseBody ?? null, initiator: probeCode });
    expectThat(probe !== null, 'the hello was not sent');
    expectEqual(probe.status, 403, "the gate's answer to a hello on the closed line");
    expectEqual(errorCodeOf(probe.responseBody), 'line_not_active', "the gate's refusal of a hello on the closed line");

    // 9. What opentab watch printed ------------------------------------------------------------------
    step('opentab watch');
    const lineClosedLine = await watch.waitFor((ls) => watchLineClosed(ls, lineId as bigint, closed.txHash), 240_000);
    await watch.waitFor((ls) => (ls.some((l) => l.endsWith(`/transaction/${closeTabFacts.hash}`)) ? true : null), 60_000);
    await watch.stop();
    const watchEvents = watchEventsOf(watch.lines(), lineId, tabId);
    const watchNote = lineClosedLine === null ? `none within 4 minutes; its stderr: ${watch.stderr().trim().slice(-200) || 'empty'}` : null;
    log('opentab watch', { lineClosed: lineClosedLine, events: watchEvents.length, note: watchNote });

    // 10. The record and verify -----------------------------------------------------------------------
    step('evidence');
    const logOfTab = receiptLog({ wire: buyer.wire, genesis, bureau: BUREAU, tabId, buyerKey: fromHex(BUYER.sessionPublicKey, 32), sellerKey: seller1Pub });
    expectEqual(logOfTab.calls.length, KS_TAB.calls, 'receipts in the log');
    const offline = await verifyReceipts(logOfTab, null, genesis);
    if (!offline.ok) process.stdout.write(`${renderReport(offline)}\n`);
    expectThat(offline.ok, "the receipt log does not pass the verify kit's offline rules");
    const facts: Omit<KillSwitchFacts, 'verify'> = {
      runId,
      startedAt,
      origin,
      line: { lineId, openTx: opened.txHash, validUntil: fresh.validUntil },
      tab: { tabId, openTx: openTabFacts.hash, calls: KS_TAB.calls, receipted },
      close: {
        txHash: closeFacts.hash,
        sponsor: closeFacts.sponsor ?? '',
        blockHeight: closeFacts.blockHeight,
        blockTime: closeFacts.blockTime,
        build: { nonce: closed.summary.nonce, expiry: closed.summary.expiry, executionEnergy: closed.summary.executionEnergy },
        closeRequestedAt,
        released,
      },
      spend: { before: spendBefore, after: spendAfter },
      refusal: { status: res.status, body: refusalBody, at: refusedAt.toISOString(), afterBlockMs: refusedAt.getTime() - Number(closeFacts.blockTime), gateLagMs, issuedAt, upstreamReached },
      newTab: { sdkCode, gateStatus: probe.status, gateBody: probe.responseBody },
      settle: { txHash: settleFacts.hash, amount: receipted, cycle: tabSettled.cycle, onTime: tabSettled.onTime, acked: tabSettled.acked },
      closeTab: { txHash: closeTabFacts.hash },
      openLimits: { before: openLimitsBefore, afterClose: limitsAfterClose, after: openLimitsAfter },
      watch: { events: watchEvents, lineClosed: lineClosedLine, note: watchNote },
      txs,
    };
    const bundle = killSwitchBundle({ ...facts, verify: [] }, { genesis, generatedAt: new Date().toISOString(), receipts: [logOfTab] });
    await fsp.mkdir(RUNS_DIR, { recursive: true });
    const bundleFile = path.join(RUNS_DIR, `${runId}.json`);
    const summaryFile = path.join(RUNS_DIR, `${runId}.md`);
    await fsp.writeFile(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`);
    log('evidence written', { bundle: path.relative(REPO_ROOT, bundleFile) });

    step('verify');
    const verify: VerifyOutcome[] = [];
    for (const args of [
      ['verify', 'tx', closeFacts.hash],
      ['verify', 'settlement', settleFacts.hash],
      ['verify', 'demo', '--bundle', bundleFile, '--timeout', '180'],
    ]) {
      const v = await cliVerify(args);
      process.stdout.write(`${args[1] === 'demo' ? v.text.split('\n')[0] ?? '' : v.text}\n`);
      const shown = args[1] === 'demo' ? ['verify', 'demo', '--bundle', `e2e/runs/${runId}.json`] : args;
      verify.push({ command: `opentab ${shown.join(' ')}`, exitCode: v.exitCode, passed: v.passed, failed: v.failed });
      expectThat(v.exitCode === 0 && v.failed === 0, `opentab ${shown.join(' ')}: exit ${v.exitCode}, ${v.failed} failed check(s)`);
    }
    await fsp.writeFile(summaryFile, killSwitchMarkdown({ ...facts, verify }));
    log('verify passed', { bundle: path.relative(REPO_ROOT, bundleFile), summary: path.relative(REPO_ROOT, summaryFile), verify });
    return { runId, bundleFile, summaryFile };
  } catch (e) {
    await save({ failed: e instanceof Error ? e.message.slice(0, 2_000) : String(e).slice(0, 2_000) }).catch(() => undefined);
    throw e;
  } finally {
    // A run that stops part way leaves nothing open: the tab settled (what was receipted) and
    // closed by seller 1's wallet, and the line closed by its owner.
    if (tab !== null && !settled && tab.status().receiptedTotal > 0n) {
      try {
        const s = await tab.settle({ through: 'current' });
        if (s !== null) await noteTx('settleTab', s.txHash);
        log('cleanup: tab settled', { tabId: tab.tabId, tx: s?.txHash ?? null });
      } catch (e) {
        log('cleanup: settleTab FAILED', { tabId: tab.tabId, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (tab !== null && !tabClosed && closeBySeller !== null) {
      try {
        await closeBySeller(tab.tabId, 'cleanup of a run that stopped');
      } catch (e) {
        log('cleanup: closeTab FAILED', { tabId: tab.tabId, error: e instanceof Error ? e.message : String(e) });
      }
    }
    // A sponsored closeLine that went out is not sent again; one that never did (its build or its
    // check failed) is sent by the owner itself, so the line does not stay Active.
    if (lineId !== null && closeLineHash === null) {
      try {
        const problem = closeLineProblem({ lineId, openedByRun: lineId, protectedIds, line: await chain.lineOf(lineId) });
        if (problem === null) {
          const hash = await closeCiLine({ chain, grpc, ownerKeyFile: keyFile('CI_OWNER'), lineId });
          await noteTx('closeLine', hash);
          log('cleanup: line closed', { lineId, tx: hash });
        } else log('cleanup: line left as it is', { lineId, problem });
      } catch (e) {
        log('cleanup: closeLine FAILED', { lineId, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (watch !== null) await watch.stop().catch(() => undefined);
    for (const close of closers.reverse()) {
      try {
        await close();
      } catch (e) {
        log('close failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
