/**
 * The EVM line on testnet (see plan.ts and e2e/testnet/README.md, "EVM line"): CI_OWNER binds EVM-CI,
 * a keyd secp256k1 buyer key, in CIS-8; a CI line of agent 1307 pins it; tab E with CI seller 1 is
 * agreed over the handshake, paid for three calls with EVM vouchers through seller 1's tab-gate and
 * settled with an EVM close and the seller's ack; tab F is left unpaid for its first one-minute
 * cycle, seller 1's gate reports it with the buyer's EVM-signed vouchers, and the run cures it. CI
 * accounts only, CI-labelled throughout, local runs only. The record is
 * `e2e/runs/<date>-evm-line-<HHMMSS>Z.json` (`opentab-evidence/v1`, as the golden path writes it)
 * with a `.md` companion, then `opentab verify demo` on it.
 *
 * The dry run reads the chain and the repository's records only, and signs and sends nothing on
 * chain: the testnet genesis, agent 1307, CI seller 1, the bureau's module against the EVM module of
 * docs/deployments/verifiable-build-v2.json, EVM-CI's key file (whether it exists; never opened), its
 * CIS-8 binding and line when its public key is known, CI_OWNER's standing and credentials, every
 * key file and keyd key a run reads (whether each exists), and the senders' balances. It then signs
 * the run's messages with a throwaway in-memory EVM key and checks each signature in the key's
 * scheme (signing.ts), and asks the node to dry-run CIS-8's registerExternalKey with that key's
 * proof. Until the bureau runs the EVM module, it reports `ready: false`.
 *
 * Keys stay where the golden path keeps them: account exports are read by path when a transaction
 * is signed; session keys only inside keyd processes this run starts (EVM-CI's directory, the CI
 * sellers', the CI attestor's), except EVM-CI's key file, which the setup reads by path to create
 * the key and sign its CIS-8 proof, as onboarding and `opentab-keyd cis8-proof` do (keys.ts).
 */
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockHash, ContractAddress as SdkContractAddress, ModuleReference } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import type { Tab } from '@opentab/client';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  agreementHash,
  type AgentView,
  bytesEqual,
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  cis8EvmCanonicalMessage,
  contractAddressEqual,
  decodeCis8Event,
  encodeCis8EvmRegisterParams,
  encodeCloseTabParams,
  encodeOpenLineParams,
  externalKeyIdEqual,
  type ExternalKeyId,
  fromHex,
  isFlagged,
  type LineView,
  type Registration,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
  TESTNET_CIS8,
  TESTNET_GENESIS_HEX,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { registryAdapters } from '@opentab/handshake';
import { KeyFileAccountSigner, type KeyInfo } from '@opentab/keyd';
import { type ContractUpdate, type DryRunResult as UpdateDryRun, GrpcOnboardChain, KeyFileOwnerSigner, submitUpdate } from '@opentab/onboard';
import { createTestnetGrpcClient, RegistryReader } from '@opentab/registry';
import { GrpcVerifyChain, renderReport, TESTNET_ANCHOR_ACCOUNT, verifyDemo, verifyReceipts } from '@useopentab/cli';
import { Chain, type TxFacts } from '../chain.js';
import type { DryRunResult } from '../cli.js';
import { cureEarlierDefault, cureLeftDefaults, type LeftDefault } from '../cure.js';
import { type AccountName, ACCOUNTS, BUREAU, BUYER, CCD, CI_ATTESTOR, defaultPaths, keyFileOf, type Paths, PRICE, SELLERS } from '../config.js';
import { ccd, explorerTx, receiptLog, runOrigin, type TxMeasure } from '../evidence.js';
import { expectEqual, expectThat, log, sleep, step, until } from '../expect.js';
import { assertTestnetGenesis, testnetNode } from '../grpc.js';
import { againWhileKeydUnavailable, findKey, type KeydDaemon, keysOf, privateDir, startKeyd } from '../keyd.js';
import { type CiRecord, readCiRecord } from '../record.js';
import { reporterLoop } from '../reporterLoop.js';
import { sponsoredSender, startBuyer, startFacilitator, startGate, startUpstream } from '../services.js';
import { bureauText, closeCiLine, sellerProblem } from '../setup.js';
import { EvmKeyFiles } from './keys.js';
import {
  bindingOf,
  bindingStep,
  buyerAgentProblem,
  bureauParameter,
  EVM_CI,
  EVM_DEFAULT_TAB,
  EVM_LINE_TERMS,
  EVM_SELLER,
  EVM_STATE_FORMAT,
  EVM_TAB,
  type EvmLineState,
  evmLineMessages,
  evmLinesAmong,
  evmLineUsable,
  evmReadiness,
  evmRunIdFor,
  type EvmSurvey,
  FEE_ESTIMATE,
  handshakeProblems,
  keyIdOfState,
  linePlan,
  moduleReadiness,
  openLineProblem,
  openTabSignatureProblems,
  ownerDefaultsProblem,
  readEvmState,
  receiptLogEvmProblems,
  reportSignatureProblems,
  settleSignatureProblems,
  short,
  voucherTimesOf,
  writeEvmState,
} from './plan.js';
import { evmBundle, type EvmRunFacts, evmLineMarkdown, keyText } from './record.js';
import { localSigningCheck, type SigningCheck } from './signing.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CI_RECORD_FILE = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet-ci.json');
/** The verifiable build of the module that accepts EVM buyer keys (its `module.moduleRef`). */
const EVM_BUILD_RECORD = path.join(REPO_ROOT, 'docs', 'deployments', 'verifiable-build-v2.json');
/** The live instance's deployment record (its `moduleRef`), against which verify demo checks each block. */
const DEPLOYMENT_RECORD = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet.json');
const RUNS_DIR = path.join(REPO_ROOT, 'e2e', 'runs');

/** Where the EVM line keeps EVM-CI and its state (everything outside the repository). */
export interface EvmPaths extends Paths {
  /** EVM-CI's keyd key directory (`GP_EVM_KEY_DIR`, default `~/.opentab/keyd-ci-evm`). */
  readonly evmKeyDir: string;
  /** `<GP_STATE_DIR>/evm-line`: the run state, keyd lane state and seller 1's receipt store of the EVM line. */
  readonly evmStateDir: string;
  readonly evmStateFile: string;
}

export function evmPaths(env: NodeJS.ProcessEnv = process.env): EvmPaths {
  const p = defaultPaths(env);
  const evmStateDir = path.join(p.stateDir, 'evm-line');
  return { ...p, evmKeyDir: env.GP_EVM_KEY_DIR ?? path.join(homedir(), '.opentab', 'keyd-ci-evm'), evmStateDir, evmStateFile: path.join(evmStateDir, 'state.json') };
}

/** The chain reads of the dry run and of the run's preflight (read-only; `dryRun` is an InvokeInstance). */
export interface EvmLineReads {
  genesisHex(): Promise<string>;
  /** The module the bureau instance runs now. */
  bureauModule(): Promise<string>;
  agentOf(token: bigint): Promise<AgentView | null>;
  ownerOfKey(key: ExternalKeyId): Promise<Registration | null>;
  lineOf(lineId: bigint): Promise<LineView | null>;
  sellerOf(token: bigint): Promise<SellerView | null>;
  tabStatus(tabId: bigint): Promise<TabView['status'] | null>;
  standingOf(key: StandingKey): Promise<Standing>;
  credentialExpiries(owner: Uint8Array): Promise<readonly bigint[]>;
  balance(address: string): Promise<bigint>;
  dryRun(update: ContractUpdate): Promise<UpdateDryRun>;
}

/** What the dry run reads from files: the repository's records, the run state, and whether a path exists (never opened). */
export interface EvmLineFiles {
  ciRecord(): Promise<CiRecord | null>;
  modules(): Promise<{ readonly evmModule: string; readonly recorded: string | null }>;
  state(): Promise<EvmLineState | null>;
  exists(file: string): boolean;
}

export interface EvmDryRunDeps {
  readonly reads: EvmLineReads;
  readonly files: EvmLineFiles;
  readonly signing: () => Promise<SigningCheck>;
  readonly now: () => bigint;
}

/** The reads over the public node (retried, read-only). */
export function grpcReads(grpc: ConcordiumGRPCNodeClient, chain: Chain = new Chain(grpc)): EvmLineReads {
  const onboard = new GrpcOnboardChain(grpc, new RegistryReader(grpc));
  const credentials = registryAdapters({ client: grpc, bureau: BUREAU, cache: { ttlMs: 0 } }).credentials;
  return {
    genesisHex: async () => BlockHash.toHexString((await grpc.getConsensusStatus()).genesisBlock),
    bureauModule: async () => ModuleReference.toHexString((await grpc.getInstanceInfo(SdkContractAddress.create(BUREAU.index, BUREAU.subindex))).sourceModule),
    agentOf: (token) => chain.registry.agentOf(token),
    ownerOfKey: (key) => chain.registry.ownerOfKey(key),
    lineOf: (id) => chain.lineOf(id),
    sellerOf: (token) => chain.sellerOf(token),
    tabStatus: async (tabId) => (await chain.tabOf(tabId))?.status ?? null,
    standingOf: (key) => chain.standingOf(key),
    credentialExpiries: (owner) => credentials.credentialExpiries(owner),
    balance: (address) => chain.balance(address),
    dryRun: (u) => onboard.dryRun(u),
  };
}

/** The repository's records and the run state, read from disk. */
export function diskFiles(paths: EvmPaths): EvmLineFiles {
  return {
    ciRecord: () => readCiRecord(CI_RECORD_FILE),
    modules: async () => {
      const v2 = JSON.parse(await fsp.readFile(EVM_BUILD_RECORD, 'utf8')) as { module?: { moduleRef?: unknown } };
      const deployed = JSON.parse(await fsp.readFile(DEPLOYMENT_RECORD, 'utf8')) as { moduleRef?: unknown };
      const evmModule = v2.module?.moduleRef;
      if (typeof evmModule !== 'string' || !/^[0-9a-f]{64}$/.test(evmModule)) throw new Error(`${path.relative(REPO_ROOT, EVM_BUILD_RECORD)} names no module.moduleRef`);
      return { evmModule, recorded: typeof deployed.moduleRef === 'string' ? deployed.moduleRef : null };
    },
    state: () => readEvmState(paths.evmStateFile),
    exists: (file) => existsSync(file),
  };
}

/** Every line on chain (line ids are sequential from 0 and never deleted), up to `max`. */
async function allLines(lineOf: (id: bigint) => Promise<LineView | null>, max = 1_000n): Promise<{ lineId: bigint; line: LineView }[]> {
  const out: { lineId: bigint; line: LineView }[] = [];
  for (let id = 0n; id < max; id++) {
    const line = await lineOf(id);
    if (line === null) break;
    out.push({ lineId: id, line });
  }
  return out;
}

/** `sellerProblem` (setup.ts) reads only the agent, its key's CIS-8 registration and the seller record. */
const sellerReads = (r: EvmLineReads): Chain => ({ registry: { agentOf: r.agentOf, ownerOfKey: r.ownerOfKey }, sellerOf: r.sellerOf }) as unknown as Chain;

const ownerKey = (): StandingKey => ({ kind: 'account', account: accountAddressFromBase58(BUYER.owner) });

/**
 * Everything a run depends on, read-only, and the local signing check: the survey {@link evmReadiness}
 * turns into blockers and notes. Fails (throws) when the node is not testnet.
 */
export async function surveyEvmLine(env: NodeJS.ProcessEnv, paths: EvmPaths, deps: EvmDryRunDeps): Promise<EvmSurvey> {
  const { reads, files } = deps;
  const genesis = await reads.genesisHex();
  if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`the node is not testnet: genesis ${genesis}, expected ${TESTNET_GENESIS_HEX}`);
  const nowMs = deps.now();
  const buyerProblem = buyerAgentProblem(await reads.agentOf(BUYER.token));
  const record = await files.ciRecord();
  const seller1 = record?.sellers.find((s) => s.slug === EVM_SELLER) ?? null;
  const sellerProblemText = seller1 === null ? 'not in docs/deployments/testnet-ci.json: run the golden path locally once' : await sellerProblem(sellerReads(reads), seller1, SELLERS[0]);
  const { evmModule, recorded } = await files.modules();
  const module = moduleReadiness({ live: await reads.bureauModule(), evmModule, recorded });

  // EVM-CI: the dry run never opens its key file. Its public key comes from the run state, else
  // from the newest EVM line of agent 1307 on chain.
  const keys = new EvmKeyFiles(paths.evmKeyDir);
  const state = await files.state();
  const lines = await allLines((id) => reads.lineOf(id));
  const fromLine = evmLinesAmong(lines)[0]?.line.sessionKey ?? null;
  const keyId = state !== null ? keyIdOfState(state) : fromLine;
  const key = { file: keys.file(EVM_CI.keyName), exists: files.exists(keys.file(EVM_CI.keyName)), keyId, source: state !== null ? ('state' as const) : fromLine !== null ? ('line' as const) : null };
  const binding = keyId === null ? null : bindingOf(await reads.ownerOfKey(keyId), keyId);
  const line = keyId === null ? null : linePlan(lines, keyId, nowMs);
  const opensLine = line === null || line.reuse === null;
  const bindStep = binding === null ? 'bind' : bindingStep(binding).action;

  // CI_OWNER: a line to open must pass the bureau's openLine checks; an open default outside the
  // reused EVM line stops the run (ownerDefaultsProblem).
  const standing = await reads.standingOf(ownerKey());
  const openLine = opensLine
    ? openLineProblem({ flagged: isFlagged(standing, nowMs), expiries: await reads.credentialExpiries(accountAddressFromBase58(BUYER.owner)), validUntil: nowMs + EVM_LINE_TERMS.validForMs })
    : null;
  const reused = line === null || line.reuse === null ? null : (lines.find((l) => l.lineId === line.reuse)?.line ?? null);
  let onEvmLine = 0;
  for (const tabId of reused?.openTabs ?? []) if ((await reads.tabStatus(tabId)) === 'Defaulted') onEvmLine++;
  const ownerDefaults = ownerDefaultsProblem({ openDefaults: standing.openDefaults, onEvmLine });

  // Every file a run reads by path: account exports, and keyd keys of the sellers and the CI attestor.
  const needsOwner = bindStep === 'bind' || opensLine;
  const keyFile = (name: AccountName): string => keyFileOf(name, env, paths.keysDir);
  const keydKey = (dir: string, name: string): string => path.join(dir, `${name}.key.json`);
  const fileRows = [
    { what: 'CI_OWNER export (registerExternalKey, openLine)', file: keyFile('CI_OWNER'), needed: needsOwner },
    { what: 'CI_WALLET export (the buyer wallet: openTab, settleTab)', file: keyFile('CI_WALLET'), needed: true },
    { what: "SPONSOR export (the facilitator's sponsor)", file: keyFile('SPONSOR'), needed: true },
    { what: "SPONSOR2 export (the facilitator's relay: reportDefault)", file: keyFile('SPONSOR2'), needed: true },
    { what: 'CI_SELLER1_WALLET export (closeTab)', file: keyFile('CI_SELLER1_WALLET'), needed: true },
    { what: `keyd key ${EVM_SELLER}`, file: keydKey(paths.sellerKeyDir, SELLERS[0].keyName), needed: true },
    { what: `keyd key ${CI_ATTESTOR.keyName} (openLine)`, file: keydKey(paths.attestorKeyDir, CI_ATTESTOR.keyName), needed: opensLine },
  ];
  const fileFacts = fileRows.map((f) => ({ ...f, exists: files.exists(f.file) }));

  // Balances: each sender's transactions at the README's upper estimate of a bureau transaction's fee.
  const ownerTxs = BigInt((bindStep === 'bind' ? 1 : 0) + (opensLine ? 1 + (line?.closeAfterOpen.length ?? 0) : 0));
  const balanceRows: { name: AccountName; min: bigint; forWhat: string }[] = [
    ...(ownerTxs > 0n ? [{ name: 'CI_OWNER' as const, min: ownerTxs * FEE_ESTIMATE, forWhat: `${ownerTxs} transaction(s): the binding, the line` }] : []),
    { name: 'SPONSOR', min: 6n * FEE_ESTIMATE, forWhat: 'six sponsored transactions: openTab, settleTab and closeTab of both tabs' },
    { name: 'SPONSOR2', min: FEE_ESTIMATE, forWhat: "the relay's reportDefault" },
    { name: 'CI_WALLET', min: 1n * CCD, forWhat: 'the settlements, 0.006 CCD' },
  ];
  const balances = [];
  for (const b of balanceRows) balances.push({ name: b.name, balance: await reads.balance(ACCOUNTS[b.name]), min: b.min, forWhat: b.forWhat });

  const signing = await deps.signing();
  let cis8DryRun: EvmSurvey['cis8DryRun'] = { ok: false, reason: 'the throwaway key made no proof' };
  if (signing.cis8Parameter !== null) {
    const dry = await reads.dryRun({ sender: ACCOUNTS.CI_OWNER, contract: TESTNET_CIS8, receiveName: 'CIS-8.registerExternalKey', parameter: signing.cis8Parameter, amount: 0n });
    cis8DryRun = dry.ok ? { ok: true, usedEnergy: dry.usedEnergy } : { ok: false, reason: `${dry.reason}${dry.rejectCode === null ? '' : ` ${dry.rejectCode}`}` };
  }
  return {
    ci: env.GITHUB_ACTIONS === 'true',
    buyerProblem,
    sellerProblem: sellerProblemText,
    module,
    key,
    binding,
    line,
    openLine,
    ownerDefaults,
    files: fileFacts,
    balances,
    signing: { checked: signing.checked, problems: signing.problems },
    cis8DryRun,
  };
}

/**
 * The dry run (evm-line.ts without `--execute`): reads only, signs nothing with a real key and sends
 * nothing. Not ready (exit 1) while the bureau runs a module that refuses EVM keys.
 */
export async function dryRunEvmLine(env: NodeJS.ProcessEnv = process.env, deps: Partial<EvmDryRunDeps> = {}): Promise<DryRunResult> {
  const paths = evmPaths(env);
  log('EVM line dry run (reads only; signs and sends nothing on chain)', { bureau: bureauText, labelled: 'CI' });
  step('dry run');
  const reads = deps.reads ?? grpcReads(testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) }));
  const survey = await surveyEvmLine(env, paths, {
    reads,
    files: deps.files ?? diskFiles(paths),
    signing: deps.signing ?? (() => localSigningCheck()),
    now: deps.now ?? (() => BigInt(Date.now())),
  });
  const { blockers, notes } = evmReadiness(survey);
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

/** Whether a CIS-8 call of `facts` logged ExternalKeyRegistered for `keyId` and `owner`. */
function loggedBinding(facts: TxFacts, keyId: ExternalKeyId, owner: string): boolean {
  return facts.calls
    .filter((c) => contractAddressEqual(c.contract, TESTNET_CIS8))
    .flatMap((c) => c.events)
    .some((e) => {
      try {
        const ev = decodeCis8Event(e);
        return ev.type === 'ExternalKeyRegistered' && externalKeyIdEqual(ev.externalKey, keyId) && accountAddressToBase58(ev.owner) === owner;
      } catch {
        return false;
      }
    });
}

export interface EvmRunResult {
  readonly runId: string;
  readonly bundleFile: string;
  readonly summaryFile: string;
}

/**
 * The run (evm-line.ts --execute). Real testnet transactions: run it only once the bureau runs the
 * EVM module and docs/deployments/testnet.json records the upgrade (the preflight checks both).
 */
export async function runEvmLine(env: NodeJS.ProcessEnv = process.env): Promise<EvmRunResult> {
  const startedAt = new Date();
  const runId = evmRunIdFor(startedAt);
  const paths = evmPaths(env);
  const origin = runOrigin(env, localCommit);
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) });
  const chain = new Chain(grpc);
  // Finalized-block streams (the gate's watcher): a long deadline, as the golden path's.
  const streamGrpc = createTestnetGrpcClient({ timeoutMs: 6 * 3_600_000 });
  const onboard = new GrpcOnboardChain(grpc, new RegistryReader(grpc));
  const reads = grpcReads(grpc, chain);
  const files = diskFiles(paths);
  const genesis = testnetGenesis();
  const keys = new EvmKeyFiles(paths.evmKeyDir);
  const txs: TxMeasure[] = [];
  const closers: (() => Promise<void> | void)[] = [];
  // Tab F once seller 1's reporter may have reported it: `finally` cures it if the run stops (cure.ts).
  const leftDefaults: LeftDefault[] = [];
  const keyFile = (name: AccountName): string => keyFileOf(name, env, paths.keysDir);
  log('EVM line', { runId, bureau: bureauText, labelled: 'CI', origin });

  const measure = (facts: TxFacts, kind: TxMeasure['kind'], what: string, expect: TxMeasure['expect'], reused = false): TxMeasure => {
    const m: TxMeasure = { hash: facts.hash, kind, what, energy: facts.energy, feeMicroCcd: facts.costMicroCcd, feePayer: nameOf(facts.sponsor ?? facts.sender), ...(expect === undefined ? {} : { expect }), reused };
    txs.push(m);
    log('tx', { kind, what, hash: facts.hash, explorer: explorerTx(facts.hash), energy: facts.energy, fee: ccd(facts.costMicroCcd), payer: m.feePayer });
    return m;
  };
  /** Signs `update` with `name`'s key file, sends it and returns the finalized facts. */
  const sendAs = async (name: AccountName, update: Omit<ContractUpdate, 'sender'>): Promise<TxFacts> => {
    const signer = await KeyFileOwnerSigner.fromFile(keyFile(name));
    try {
      expectEqual(signer.address, ACCOUNTS[name], `the key file of ${name}`);
      const sent = await submitUpdate({ ...update, sender: ACCOUNTS[name] }, { chain: onboard, signer, finalizationTimeoutMs: 180_000 });
      expectThat(sent.kind === 'sent', `${update.receiveName} was not sent`);
      const facts = await chain.tx(sent.outcome.txHash);
      expectThat(facts.ok, `${update.receiveName} ${facts.hash} failed: ${facts.rejectReason ?? ''}`);
      return facts;
    } finally {
      signer.destroy();
    }
  };
  /** Checks the buyer signatures `facts` carries on chain for `entrypoint`. */
  const onChainSignatures = (facts: TxFacts, entrypoint: string, problems: (parameter: Uint8Array) => readonly string[]): void => {
    const parameter = bureauParameter(facts, entrypoint);
    expectThat(parameter !== null, `${facts.hash} has no tab_bureau.${entrypoint} call`);
    const found = problems(parameter);
    expectThat(found.length === 0, `${entrypoint} ${facts.hash}: ${found.join('; ')}`);
  };

  try {
    // 1. Preflight: the dry run's checks, which must all hold ---------------------------------
    step('preflight');
    expectThat(env.GITHUB_ACTIONS !== 'true', 'the EVM line runs locally only: CI holds no CI_OWNER key (e2e/testnet/README.md)');
    await assertTestnetGenesis(grpc);
    await privateDir(paths.evmStateDir);
    const survey = await surveyEvmLine(env, paths, { reads, files, signing: () => localSigningCheck(), now: () => BigInt(Date.now()) });
    const { blockers, notes } = evmReadiness(survey);
    for (const n of notes) log('plan', { note: n });
    expectThat(blockers.length === 0, `not ready: ${blockers.join('; ')}`);
    const record = await files.ciRecord();
    const seller1 = record?.sellers.find((s) => s.slug === EVM_SELLER);
    expectThat(seller1 !== undefined, `${EVM_SELLER} is not in docs/deployments/testnet-ci.json`);
    const seller1Token = BigInt(seller1.tokenId);
    const seller1Pub = fromHex(seller1.sessionKey.publicKey, 32);

    // 2. EVM-CI: created once, then reused --------------------------------------------------------
    step('setup: EVM-CI key');
    const key = await keys.ensure(EVM_CI.keyName, EVM_CI.namespace);
    const keyId = key.keyId;
    log(key.created ? 'EVM-CI created' : 'EVM-CI found', { key: keyText(keyId, key.address), file: keys.file(EVM_CI.keyName) });
    if (survey.key.keyId !== null && !externalKeyIdEqual(survey.key.keyId, keyId)) {
      // The run state names the key a run made: another key in its file means the file was replaced.
      expectThat(survey.key.source !== 'state', `${keys.file(EVM_CI.keyName)} holds another key than the run state ${paths.evmStateFile} records`);
      log('setup', { note: `the newest EVM line on chain pins another key than ${keys.file(EVM_CI.keyName)}; the run binds this key and opens a line for it` });
    }
    const known = await files.state();
    let state: EvmLineState =
      known !== null && externalKeyIdEqual(keyIdOfState(known), keyId)
        ? known
        : {
            format: EVM_STATE_FORMAT,
            keyName: EVM_CI.keyName,
            keyId: { namespace: keyId.namespace, keyType: EVM_CI.keyType, publicKey: toHex(keyId.publicKey) },
            address: key.address,
            binding: null,
            line: null,
            updatedAt: new Date().toISOString(),
          };
    const save = async (next: EvmLineState): Promise<void> => {
      state = { ...next, updatedAt: new Date().toISOString() };
      await writeEvmState(paths.evmStateFile, state);
    };
    await save(state);

    // 3. The CIS-8 binding, from CI_OWNER --------------------------------------------------------
    step('setup: CIS-8 binding');
    const bound = bindingStep(bindingOf(await chain.registry.ownerOfKey(keyId), keyId));
    expectThat(bound.problem === null, bound.problem ?? '');
    let binding: EvmRunFacts['binding'] = null;
    if (bound.action === 'bind') {
      const canonical = cis8EvmCanonicalMessage({ account: accountAddressFromBase58(ACCOUNTS.CI_OWNER), externalKey: keyId, contract: TESTNET_CIS8, genesis });
      const proof = await keys.signCis8Proof(EVM_CI.keyName, canonical);
      const facts = await sendAs('CI_OWNER', { contract: TESTNET_CIS8, receiveName: 'CIS-8.registerExternalKey', parameter: encodeCis8EvmRegisterParams(keyId, proof), amount: 0n });
      expectThat(loggedBinding(facts, keyId, ACCOUNTS.CI_OWNER), 'registerExternalKey logged no ExternalKeyRegistered for EVM-CI and CI_OWNER');
      expectEqual(bindingOf(await chain.registry.ownerOfKey(keyId), keyId).kind, 'bound', 'EVM-CI in CIS-8 after registerExternalKey');
      await save({ ...state, binding: { hash: facts.hash, explorer: explorerTx(facts.hash) } });
      measure(facts, 'registerExternalKey', `setup: registerExternalKey of EVM-CI (${EVM_CI.namespace}, ${short(toHex(keyId.publicKey))}, ${EVM_CI.proofScheme}) by CI_OWNER`, { sender: ACCOUNTS.CI_OWNER });
      binding = { txHash: facts.hash, reused: false };
    } else if (state.binding !== null) {
      const facts = await chain.tx(state.binding.hash);
      if (facts.ok && loggedBinding(facts, keyId, ACCOUNTS.CI_OWNER)) {
        measure(facts, 'registerExternalKey', `setup (reused): registerExternalKey of EVM-CI (${EVM_CI.namespace}, ${short(toHex(keyId.publicKey))}) by CI_OWNER`, { sender: ACCOUNTS.CI_OWNER }, true);
        binding = { txHash: facts.hash, reused: true };
      } else log('setup reused', { binding: 'bound Active to CI_OWNER; the recorded transaction is not its binding, so the record leaves it out', tx: state.binding.hash });
    } else log('setup reused', { binding: 'bound Active to CI_OWNER by a transaction this machine did not keep; the record leaves it out' });

    // 4. The EVM line: reused while usable, else opened with the CI attestor ------------------------
    step('setup: EVM line');
    const lines = await allLines((id) => chain.lineOf(id));
    const plan = linePlan(lines, keyId, BigInt(Date.now()));
    expectThat(plan.problem === null, plan.problem ?? '');
    let lineId: bigint;
    let openLineTx: string | null;
    let lineReused: boolean;
    if (plan.reuse !== null) {
      lineId = plan.reuse;
      lineReused = true;
      openLineTx = state.line !== null && BigInt(state.line.lineId) === lineId ? state.line.openLine.hash : null;
      log('setup reused', { line: lineId.toString() });
      if (openLineTx !== null) measure(await chain.tx(openLineTx), 'openLine', `setup (reused): openLine ${lineId}, EVM line of agent ${BUYER.token} pinning EVM-CI, attested by the CI attestor`, { sender: BUYER.owner, lineId: lineId.toString() }, true);
    } else {
      const nowMs = BigInt(Date.now());
      const standing = await chain.standingOf(ownerKey());
      const problem = openLineProblem({ flagged: isFlagged(standing, nowMs), expiries: await reads.credentialExpiries(accountAddressFromBase58(BUYER.owner)), validUntil: nowMs + EVM_LINE_TERMS.validForMs });
      expectThat(problem === null, problem ?? '');
      const attestorKeyd = await startKeyd({
        label: 'evm-attestor',
        keyDir: paths.attestorKeyDir,
        stateDir: path.join(paths.evmStateDir, 'keyd-state-attestor'),
        socketPath: path.join(paths.stateDir, 'run', 'ea.sock'),
        ciOwners: [BUYER.owner],
      });
      closers.push(() => attestorKeyd.stop());
      const attestorKey = await requireKey(attestorKeyd, CI_ATTESTOR.publicKey, 'the CI attestor');
      expectEqual(attestorKey.role, 'ci-attestor', 'CI attestor key role');
      const { terms, attestation } = evmLineMessages(keyId, BigInt(Date.now()), randomBytes(8).readBigUInt64LE(0) >> 1n);
      const attestationSig = await attestorKeyd.client.attestor(attestorKey.name).signAttestation(attestation);
      const facts = await sendAs('CI_OWNER', {
        contract: BUREAU,
        receiveName: 'tab_bureau.openLine',
        parameter: encodeOpenLineParams({ terms, sessionKey: keyId, attestation, attestorKey: fromHex(CI_ATTESTOR.publicKey, 32), attestationSig }),
        amount: 0n,
      });
      const opened = facts.bureauEvents.find((e) => e.type === 'LineOpened');
      expectThat(opened?.type === 'LineOpened', 'openLine logged no LineOpened');
      lineId = opened.lineId;
      lineReused = false;
      openLineTx = facts.hash;
      await save({ ...state, line: { lineId: lineId.toString(), openLine: { hash: facts.hash, explorer: explorerTx(facts.hash) }, validUntil: new Date(Number(terms.validUntil)).toISOString() } });
      measure(facts, 'openLine', `setup: openLine ${lineId}, EVM line of agent ${BUYER.token} pinning EVM-CI (${ccd(EVM_LINE_TERMS.lineLimit)} CCD), attested by the CI attestor`, { sender: BUYER.owner, lineId: lineId.toString() });
      for (const old of plan.closeAfterOpen) {
        const hash = await closeCiLine({ chain, grpc, ownerKeyFile: keyFile('CI_OWNER'), lineId: old });
        measure(await chain.tx(hash), 'closeLine', `closeLine ${old}: stale EVM line, replaced by line ${lineId}`, { sender: BUYER.owner, lineId: old.toString() });
      }
    }
    const line = await chain.lineOf(lineId);
    expectThat(evmLineUsable(line, keyId, BigInt(Date.now())), `line ${lineId} is not a usable CI line pinning EVM-CI`);

    // 5. Services: EVM-CI's keyd, seller 1's keyd and gate, the facilitator, the buyer client -----
    step('services');
    const runDir = path.join(paths.stateDir, 'run');
    const evmKeyd = await startKeyd({ label: 'evm-buyer', keyDir: paths.evmKeyDir, stateDir: path.join(paths.evmStateDir, 'keyd-state-buyer'), socketPath: path.join(runDir, 'eb.sock') });
    closers.push(() => evmKeyd.stop());
    const sellerKeyd = await startKeyd({ label: 'evm-sellers', keyDir: paths.sellerKeyDir, stateDir: path.join(paths.evmStateDir, 'keyd-state-sellers'), socketPath: path.join(runDir, 'es.sock') });
    closers.push(() => sellerKeyd.stop());
    const buyerKey = await requireKey(evmKeyd, toHex(keyId.publicKey), 'EVM-CI');
    expectEqual(buyerKey.role, 'buyer', 'EVM-CI role');
    expectEqual(buyerKey.keyType, 'secp256k1', 'EVM-CI key type');
    const signer = evmKeyd.client.buyer(buyerKey.name);
    expectThat(externalKeyIdEqual(await signer.keyId(), keyId), "keyd's EVM-CI is not the line's key id");
    const sellerKey = await requireKey(sellerKeyd, seller1.sessionKey.publicKey, `${EVM_SELLER} session key`);
    const facilitator = await startFacilitator({ grpc, sponsorKeyFile: keyFile('SPONSOR'), relayKeyFile: keyFile('SPONSOR2') });
    closers.push(() => facilitator.close());
    const upstream = await startUpstream();
    closers.push(() => upstream.close());
    await privateDir(path.join(paths.evmStateDir, 'stores'));
    // A receipt store of its own, kept across runs: this gate's reporter knows the EVM line's tabs only.
    const gate = await startGate({
      grpc,
      streamGrpc,
      sellerToken: seller1Token,
      payTo: seller1.agentWallet,
      signer: sellerKeyd.client.seller(sellerKey.name),
      storePath: path.join(paths.evmStateDir, 'stores', `${EVM_SELLER}.sqlite`),
      upstreamUrl: upstream.url,
      facilitatorUrl: facilitator.url,
    });
    closers.push(() => gate.close());
    const buyer = await startBuyer({ grpc, lineId, signer, walletKeyFile: keyFile('CI_WALLET'), facilitatorUrl: facilitator.url });
    closers.push(() => buyer.wallet.destroy());
    const sender = sponsoredSender(grpc, facilitator.url);
    const sellerWallet = await KeyFileAccountSigner.fromFile(keyFile('CI_SELLER1_WALLET'));
    closers.push(() => sellerWallet.destroy());
    expectEqual(sellerWallet.address, ACCOUNTS.CI_SELLER1_WALLET, 'the key file of CI_SELLER1_WALLET');
    const closeBySeller = async (tabId: bigint, why: string): Promise<TxFacts> => {
      const tab = await chain.tabOf(tabId);
      expectThat(tab !== null && accountAddressToBase58(tab.sellerWallet) === ACCOUNTS.CI_SELLER1_WALLET, `tab ${tabId} is not with seller 1's wallet`);
      const sent = await sender.submit(sellerWallet, 'closeTab', encodeCloseTabParams(tabId));
      const facts = await chain.tx(sent.txHash);
      expectThat(facts.ok && facts.bureauEvents.some((e) => e.type === 'TabClosed' && e.tabId === tabId), `closeTab ${tabId} logged no TabClosed`);
      measure(facts, 'closeTab', `closeTab ${tabId} by seller 1's wallet: ${why}`, { sender: ACCOUNTS.CI_SELLER1_WALLET, tabId: tabId.toString() });
      return facts;
    };

    // Tabs an earlier EVM line run left open: cured when Defaulted (from this machine's state), then closed.
    step('cleanup of earlier tabs');
    for (const tabId of line.openTabs) {
      const tab = await chain.tabOf(tabId);
      expectThat(tab !== null, `open tab ${tabId} is missing`);
      if (tab.status === 'Defaulted') {
        expectEqual(tab.sellerToken, seller1Token, `Defaulted tab ${tabId}'s seller`);
        const cured = await cureEarlierDefault(tabId, async () => (await buyer.client.attach(tabId, { url: gate.url, maxPricePerCall: PRICE })).settle({ through: 'current' }));
        const facts = await chain.tx(cured.txHash);
        expectThat(facts.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabId), `the recovery settlement of tab ${tabId} logged no DefaultCured`);
        measure(facts, 'settleTab', `settleTab ${tabId}: cure of a default left by an earlier EVM line run, ${ccd(cured.amount)} CCD`, { sender: BUYER.wallet, tabId: tabId.toString(), amountMicroCcd: cured.amount.toString() });
      }
      await closeBySeller(tabId, 'left open by an earlier EVM line run');
    }
    expectEqual((await chain.standingOf(ownerKey())).openDefaults, 0, "CI_OWNER's open defaults after the cleanup");

    // 6. Tab E: the handshake, openTab, three calls, settleTab -------------------------------------
    step('tab E: handshake and openTab');
    const openedE = await buyer.client.openTab({ url: gate.url, sellerToken: seller1Token, payTo: seller1.agentWallet, limit: EVM_TAB.limit, cycleMs: EVM_TAB.cycleMs, maxLanes: EVM_TAB.maxLanes, maxPricePerCall: PRICE });
    const tabE = openedE.tab;
    const hsE = handshakeProblems(openedE.handshake, keyId, seller1Pub);
    expectThat(hsE.length === 0, `tab E handshake: ${hsE.join('; ')}`);
    const openEFacts = await chain.tx(openedE.openTx.txHash);
    expectEqual(openEFacts.sender, BUYER.wallet, 'openTab E sender');
    expectEqual(openEFacts.sponsor, ACCOUNTS.SPONSOR, 'openTab E sponsor');
    expectThat(openEFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabE.tabId && e.lineId === lineId && e.sellerToken === seller1Token), 'openTab E logged no TabOpened for this tab, line and seller');
    onChainSignatures(openEFacts, 'openTab', (p) => openTabSignatureProblems(p, keyId, seller1Pub));
    const viewE = await chain.tabOf(tabE.tabId);
    expectThat(viewE !== null && bytesEqual(viewE.agreementHash, agreementHash(openedE.handshake.agreement)), 'tab E agreement hash');
    measure(openEFacts, 'openTab', `openTab ${tabE.tabId} (tab E, seller 1): agreement signed EIP-191 by EVM-CI and ed25519 by seller 1, sponsored, sent by CI_WALLET`, { sender: BUYER.wallet, tabId: tabE.tabId.toString() });

    step('tab E: three calls with EVM vouchers');
    for (let i = 0; i < EVM_TAB.calls; i++) expectEqual(await paidCall(tabE, `${gate.url}/v1/quote?i=evm-e-${i}`), 200, `tab E call ${i + 1} status`);
    const dueE = BigInt(EVM_TAB.calls) * PRICE;
    expectEqual(tabE.status().receiptedTotal, dueE, 'receipted total of tab E');
    const logOf = (tabId: bigint) => receiptLog({ wire: buyer.wire, genesis, bureau: BUREAU, tabId, buyerKey: keyId.publicKey, buyerKeyId: keyId, sellerKey: seller1Pub });
    const vouchersE = receiptLogEvmProblems(logOf(tabE.tabId), keyId);
    expectThat(vouchersE.length === 0, `tab E vouchers: ${vouchersE.join('; ')}`);

    step('tab E: settleTab');
    const settledE = await tabE.settle({ through: 'current' });
    expectThat(settledE !== null, 'nothing settled on tab E');
    expectEqual(settledE.cycle, 0, 'tab E settled cycle');
    expectEqual(settledE.amount, dueE, 'tab E settled amount');
    expectThat(CloseVoucherV1Codec.verifySession(settledE.close, settledE.closeSig, keyId), 'the close of tab E is not signed EIP-191 by EVM-CI');
    expectThat(settledE.acked && settledE.ackSig !== null, 'tab E settlement has no CloseAck');
    expectThat(CloseAckV1Codec.verify(closeAckFor(settledE.close), settledE.ackSig, seller1Pub, { strict: true }), "the CloseAck of tab E is not signed by seller 1's key");
    const settleEFacts = await chain.tx(settledE.txHash);
    expectEqual(settleEFacts.sender, BUYER.wallet, 'settleTab E sender');
    expectThat(settleEFacts.bureauEvents.some((e) => e.type === 'TabSettled' && e.tabId === tabE.tabId && e.cycle === 0 && e.onTime && e.acked), 'settleTab E logged no TabSettled OnTime and acked');
    expectThat(
      settleEFacts.transfers.length === 1 && settleEFacts.transfers[0]!.to === seller1.agentWallet && settleEFacts.transfers[0]!.amount === dueE,
      `settleTab E did not forward exactly ${ccd(dueE)} CCD to seller 1's wallet`,
    );
    expectEqual(await chain.bureauBalance(settleEFacts.blockHash), 0n, 'tab_bureau balance after settleTab E');
    onChainSignatures(settleEFacts, 'settleTab', (p) => settleSignatureProblems(p, keyId, seller1Pub));
    measure(settleEFacts, 'settleTab', `settleTab ${tabE.tabId} cycle 0: ${ccd(dueE)} CCD to seller 1 wallet, OnTime, close signed EIP-191 by EVM-CI, acked by seller 1`, {
      sender: BUYER.wallet,
      tabId: tabE.tabId.toString(),
      amountMicroCcd: dueE.toString(),
    });
    await closeBySeller(tabE.tabId, 'tab E settled');

    // 7. Tab F: unpaid, reported by seller 1's gate with the buyer's EVM vouchers --------------------
    step('tab F: open on a one-minute cycle');
    const openedF = await buyer.client.openTab({ url: gate.url, sellerToken: seller1Token, payTo: seller1.agentWallet, limit: EVM_DEFAULT_TAB.limit, cycleMs: EVM_DEFAULT_TAB.cycleMs, maxLanes: EVM_DEFAULT_TAB.maxLanes, maxPricePerCall: PRICE });
    const tabF = openedF.tab;
    const hsF = handshakeProblems(openedF.handshake, keyId, seller1Pub);
    expectThat(hsF.length === 0, `tab F handshake: ${hsF.join('; ')}`);
    const openFFacts = await chain.tx(openedF.openTx.txHash);
    expectThat(openFFacts.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabF.tabId && e.lineId === lineId), 'openTab F logged no TabOpened on the EVM line');
    onChainSignatures(openFFacts, 'openTab', (p) => openTabSignatureProblems(p, keyId, seller1Pub));
    measure(openFFacts, 'openTab', `openTab ${tabF.tabId} (tab F, seller 1, 1-minute cycle): the default leg, agreement signed EIP-191 by EVM-CI`, { sender: BUYER.wallet, tabId: tabF.tabId.toString() });
    const viewF = await chain.tabOf(tabF.tabId);
    expectThat(viewF !== null, 'tab F missing');
    const cycleEnd = viewF.openedAt + viewF.cycleMs;
    const graceEnd = cycleEnd + viewF.graceMs;
    const reportOpens = graceEnd + viewF.settleWindowMs;
    log('tab F timing', { openedAt: viewF.openedAt, cycleEnd, graceEnd, reportOpens });

    step('tab F: calls in cycle 0, never paid');
    for (let i = 0; i < EVM_DEFAULT_TAB.calls; i++) expectEqual(await paidCall(tabF, `${gate.url}/v1/quote?i=evm-f-${i}`), 200, `tab F call ${i + 1} status`);
    const times = voucherTimesOf(logOf(tabF.tabId));
    expectThat(times.length === EVM_DEFAULT_TAB.calls && times.every((t) => t >= viewF.openedAt && t < cycleEnd), 'tab F calls did not all fall in cycle 0');
    const owedF = BigInt(EVM_DEFAULT_TAB.calls) * PRICE;

    step('tab F: 403 past_due after grace');
    await sleep(Number(graceEnd) - Date.now() + 1_500);
    const pastDue = await tabF.fetch(`${gate.url}/v1/quote?i=evm-f-late`);
    const pastDueBody = (await pastDue.json()) as { error?: string };
    expectEqual(pastDue.status, 403, 'status of a call after the grace period');
    expectEqual(pastDueBody.error, 'past_due', 'refusal after the grace period');

    step('tab F: reportDefault relayed by the gate');
    const reporter = reporterLoop(() => gate.gate.reporter.tick(), 5_000, (e) => log('reporter error', { error: e instanceof Error ? e.message : String(e) }));
    closers.push(() => reporter.quiet());
    leftDefaults.push({
      name: 'tab F',
      tabId: tabF.tabId,
      status: async () => {
        await reporter.quiet();
        const submitted = gate.reports.find((r) => r.tabId === tabF.tabId && r.kind === 'submitted');
        if (submitted?.kind === 'submitted') await chain.tx(submitted.txHash);
        return (await chain.tabOf(tabF.tabId))?.status ?? null;
      },
      settle: () => tabF.settle({ through: 'current' }),
    });
    reporter.start();
    log('waiting for the report window', { opensAt: new Date(Number(reportOpens)).toISOString(), inSeconds: Math.round((Number(reportOpens) - Date.now()) / 1000) });
    const report = await until('the relayed reportDefault', async () => gate.reports.find((r) => r.tabId === tabF.tabId && r.kind === 'submitted'), Math.max(0, Number(reportOpens) - Date.now()) + 5 * 60_000, 2_000);
    expectThat(report.kind === 'submitted', 'no submitted report');
    await reporter.quiet();
    const reportFacts = await chain.tx(report.txHash);
    expectEqual(reportFacts.sender, ACCOUNTS.SPONSOR2, 'reportDefault sender (the relay)');
    expectThat(reportFacts.bureauEvents.some((e) => e.type === 'DefaultReported' && e.tabId === tabF.tabId), 'reportDefault logged no DefaultReported');
    const reportParameter = bureauParameter(reportFacts, 'reportDefault');
    expectThat(reportParameter !== null, 'the report transaction has no reportDefault call');
    const reported = reportSignatureProblems(reportParameter, keyId);
    expectThat(reported.problems.length === 0, `reportDefault vouchers: ${reported.problems.join('; ')}`);
    measure(reportFacts, 'reportDefault', `reportDefault tab ${tabF.tabId} cycle ${report.cycle}: ${ccd(report.proven)} CCD proven by ${reported.vouchers} vouchers signed EIP-191 by EVM-CI, relayed with seller 1's ReportV1`, {
      sender: ACCOUNTS.SPONSOR2,
      tabId: tabF.tabId.toString(),
    });
    expectEqual((await chain.tabOf(tabF.tabId))?.status, 'Defaulted', 'tab F status after the report');
    const flagged = await chain.standingOf(ownerKey());
    expectThat(flagged.openDefaults >= 1 && isFlagged(flagged, BigInt(Date.now())), "CI_OWNER's standing key is not flagged after the report");

    // 8. The cure ------------------------------------------------------------------------------------
    step('tab F: cure');
    const cure = await tabF.settle({ through: 'current' });
    expectThat(cure !== null, 'nothing to settle on tab F');
    expectEqual(cure.amount, owedF, 'cure amount (every receipted call of tab F)');
    expectThat(CloseVoucherV1Codec.verifySession(cure.close, cure.closeSig, keyId), 'the cure close is not signed EIP-191 by EVM-CI');
    const cureFacts = await chain.tx(cure.txHash);
    expectThat(cureFacts.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabF.tabId), 'the settlement logged no DefaultCured');
    leftDefaults.splice(0, leftDefaults.length);
    expectThat(
      cureFacts.transfers.length === 1 && cureFacts.transfers[0]!.to === seller1.agentWallet && cureFacts.transfers[0]!.amount === owedF,
      "the cure did not forward exactly the defaulted amount to seller 1's wallet",
    );
    expectEqual(await chain.bureauBalance(cureFacts.blockHash), 0n, 'tab_bureau balance after the cure');
    onChainSignatures(cureFacts, 'settleTab', (p) => settleSignatureProblems(p, keyId, seller1Pub));
    measure(cureFacts, 'settleTab', `settleTab ${tabF.tabId} cycle ${cure.cycle}: ${ccd(owedF)} CCD to seller 1 wallet, DefaultCured, close signed EIP-191 by EVM-CI${cure.acked ? ', acked' : ''}`, {
      sender: BUYER.wallet,
      tabId: tabF.tabId.toString(),
      amountMicroCcd: owedF.toString(),
    });
    expectEqual((await chain.standingOf(ownerKey())).openDefaults, 0, "CI_OWNER's open defaults after the cure");
    const go = await chain.checkSpend(tabF.tabId, owedF);
    expectThat(go.go, `check_spend after the cure: ${JSON.stringify(go)}`);
    await closeBySeller(tabF.tabId, 'tab F cured');

    // 9. Evidence and verify demo ----------------------------------------------------------------------
    step('evidence');
    const logE = logOf(tabE.tabId);
    const logF = logOf(tabF.tabId);
    expectEqual(logE.calls.length, EVM_TAB.calls, 'receipts of tab E in the log');
    expectEqual(logF.calls.length, EVM_DEFAULT_TAB.calls, 'receipts of tab F in the log');
    for (const [name, l] of [
      ['E', logE],
      ['F', logF],
    ] as const) {
      const evm = receiptLogEvmProblems(l, keyId);
      expectThat(evm.length === 0, `tab ${name}'s receipt log: ${evm.join('; ')}`);
      const offline = await verifyReceipts(l, null, genesis);
      if (!offline.ok) process.stdout.write(`${renderReport(offline)}\n`);
      expectThat(offline.ok, `tab ${name}'s receipt log does not pass the verify kit's offline rules`);
    }
    const lineView = await chain.lineOf(lineId);
    const facts: EvmRunFacts = {
      runId,
      startedAt,
      origin,
      keyId,
      address: key.address,
      binding,
      line: { lineId, openTx: openLineTx, reused: lineReused, validUntil: lineView?.validUntil ?? 0n },
      tabE: { tabId: tabE.tabId, openTx: openEFacts.hash, settleTx: settleEFacts.hash, calls: logE.calls.length, settled: dueE, acked: settledE.acked },
      tabF: {
        tabId: tabF.tabId,
        openTx: openFFacts.hash,
        calls: logF.calls.length,
        reportTx: reportFacts.hash,
        reportCycle: report.cycle,
        proven: report.proven,
        reportVouchers: reported.vouchers,
        cureTx: cureFacts.hash,
        cured: owedF,
        cureAcked: cure.acked,
      },
      txs,
    };
    const bundle = evmBundle(facts, { genesis, generatedAt: new Date().toISOString(), receipts: [logE, logF] });
    await fsp.mkdir(RUNS_DIR, { recursive: true });
    const bundleFile = path.join(RUNS_DIR, `${runId}.json`);
    const summaryFile = path.join(RUNS_DIR, `${runId}.md`);
    await fsp.writeFile(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`);
    await fsp.writeFile(summaryFile, evmLineMarkdown(facts));
    log('evidence written', { bundle: path.relative(REPO_ROOT, bundleFile), summary: path.relative(REPO_ROOT, summaryFile) });

    step('verify demo');
    const verified = await verifyDemo({ chain: new GrpcVerifyChain(grpc, BUREAU), bureau: BUREAU, anchorAccount: TESTNET_ANCHOR_ACCOUNT, genesis }, bundle, { deadlineMs: 180_000 });
    if (!verified.ok) process.stdout.write(`${renderReport(verified)}\n`);
    expectThat(verified.ok, 'opentab verify demo did not pass on the run record');
    log('verify demo passed', { bundle: path.relative(REPO_ROOT, bundleFile) });
    return { runId, bundleFile, summaryFile };
  } finally {
    // A run that stops between tab F's report and its cure cures it here, while keyd and the gate still run (cure.ts).
    if (leftDefaults.length > 0) await cureLeftDefaults(leftDefaults, { log, sleep });
    for (const close of closers.reverse()) {
      try {
        await close();
      } catch (e) {
        log('close failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
