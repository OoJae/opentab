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
 *     a fresh handshake with 403 owner_defaulted (timed, recorded as curl);
 *  7. cure: settleTab of the defaulted amount, DefaultCured, check_spend Go;
 *  8. both tabs closed by seller 1's wallet, so the line starts the next run clean;
 *  9. the evidence bundle (e2e/runs/<id>.json) and its Markdown companion, then `verify demo`.
 *
 * Every expectation fails closed at the first miss (ExpectationError names the step).
 */
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import type { Tab } from '@opentab/client';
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
  TabAgreementV1Codec,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { HandshakeError } from '@opentab/handshake';
import { KeydError, KeyFileAccountSigner, type KeyInfo } from '@opentab/keyd';
import { GrpcVerifyChain, renderReport, TESTNET_ANCHOR_ACCOUNT, type TxKind, verifyDemo } from 'opentab';
import { createTestnetGrpcClient } from '@opentab/registry';
import { Chain, type TxFacts } from './chain.js';
import {
  type AccountName,
  ACCOUNTS,
  BUREAU,
  BUYER,
  CCD,
  CI_ATTESTOR,
  DEFAULT_TAB,
  defaultPaths,
  EXACT_PRICE,
  HAPPY_TAB,
  keyFileOf,
  type Paths,
  PRICE,
  SELLERS,
} from './config.js';
import {
  ccd,
  curlOf,
  evidenceBundle,
  explorerAccount,
  explorerInstance,
  explorerTx,
  receiptLog,
  runIdFor,
  runLabel,
  type RunMeasurements,
  type TxMeasure,
  type WireRecord,
} from './evidence.js';
import type { DryRunResult } from './cli.js';
import { expectEqual, expectThat, log, sleep, step, until } from './expect.js';
import { assertTestnetGenesis, testnetNode } from './grpc.js';
import { existingKeyd, findKey, type KeydDaemon, keysOf, privateDir, startKeyd } from './keyd.js';
import { type CiRecord, emptyCiRecord, readCiRecord, type SellerRecord, writeCiRecord } from './record.js';
import { type BuyerHandle, type GateHandle, recordingFetch, sponsoredSender, startBuyer, startFacilitator, startGate, startUpstream } from './services.js';
import { bureauText, ciLines, closeCiLine, lineUsable, onboardSeller, openCiLine, sellerProblem, sponsoredRegisterSeller } from './setup.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RECORD_FILE = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet-ci.json');
const RUNS_DIR = path.join(REPO_ROOT, 'e2e', 'runs');
const SCRIPT = 'e2e/testnet/golden-path.ts';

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
async function paidCall(tab: Tab, url: string): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await tab.fetch(url);
      await res.arrayBuffer();
      return res.status;
    } catch (e) {
      const refusedUnavailable = e instanceof KeydError && e.code === 'unavailable' && !e.message.includes('did not answer');
      if (!refusedUnavailable || attempt >= 4) throw e;
      log('keyd unavailable, calling again', { attempt, error: e.message });
      await sleep(3_000 * attempt);
    }
  }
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
        ciOwners: [BUYER.owner],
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
 * The dry run (golden-path.ts without `--execute`): the read-only half of {@link runGoldenPath}.
 * It checks that the node is testnet and the buyer agent and its key are as recorded, and reports
 * which setup a run would reuse and what it would create or clean up first. It sends nothing,
 * starts no keyd or service, reads no key file and writes nothing.
 */
export async function dryRunGoldenPath(env: NodeJS.ProcessEnv = process.env): Promise<DryRunResult> {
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
  for (const def of SELLERS) {
    const existing = record?.sellers.find((s) => s.slug === def.slug) ?? null;
    const problem = existing === null ? 'not set up yet' : await sellerProblem(chain, existing, def);
    if (problem === null) {
      log('setup would be reused', { seller: def.slug, token: existing?.tokenId });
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
  return { ready: !blocked, notes };
}

export interface RunResult {
  readonly runId: string;
  readonly bundleFile: string;
  readonly summaryFile: string;
  readonly passed: boolean;
}

export async function runGoldenPath(env: NodeJS.ProcessEnv = process.env): Promise<RunResult> {
  const startedAt = new Date();
  const runId = runIdFor(startedAt);
  const paths = defaultPaths(env);
  const ci = env.GITHUB_ACTIONS === 'true';
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: e instanceof Error ? e.message : String(e) }) });
  const chain = new Chain(grpc);
  // Finalized-block streams: a client whose call deadline (which the web-sdk also applies to server
  // streams) does not cut the stream every 30 s.
  const streamGrpc = createTestnetGrpcClient({ timeoutMs: 6 * 3_600_000 });
  const ctx: RunContext = { grpc, chain, env, paths, ci, txs: [], closers: [] };
  const genesis = testnetGenesis();
  log('golden path', { runId, bureau: bureauText, ci, labelled: 'CI' });

  try {
    // 1. Preflight -------------------------------------------------------------------------------
    step('preflight');
    const genesisHex = await assertTestnetGenesis(grpc);
    log('node is testnet', { genesis: genesisHex });
    await privateDir(paths.stateDir);
    await privateDir(path.join(paths.stateDir, 'stores'));
    await checkBuyer(chain);

    // 2. Setup ------------------------------------------------------------------------------------
    step('setup: sellers');
    const record = (await readCiRecord(RECORD_FILE)) ?? emptyCiRecord(bureauText, SCRIPT);
    const { records: sellerRecs, created } = await setupSellers(ctx, record);
    const keyd = await keydSetup(ctx);
    const buyerKey = await requireKey(keyd.buyer, BUYER.sessionPublicKey, 'the CI probe session key');
    expectEqual(buyerKey.role, 'buyer', 'probe key role');
    log('buyer key found', { keyd: keyd.buyer.label, keyName: buyerKey.name, publicKey: buyerKey.publicKey });
    const sellerKeys = await Promise.all(sellerRecs.map((s) => requireKey(keyd.sellers, s.sessionKey.publicKey, `${s.slug} session key`)));

    step('setup: line');
    const nowMs = BigInt(Date.now());
    const lines = await ciLines(chain);
    let lineId: bigint;
    let lineReused = true;
    const usable = lines.find((l) => lineUsable(l.line, nowMs));
    const recorded = record.line;
    if (usable !== undefined && recorded !== null && BigInt(recorded.lineId) === usable.lineId) {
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
    record.sellers = sellerRecs;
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

    // 3. Services ---------------------------------------------------------------------------------
    step('services');
    const facilitator = await startFacilitator({
      grpc,
      sponsorKeyFile: keyFileOf('SPONSOR', env, paths.keysDir),
      relayKeyFile: keyFileOf('SPONSOR2', env, paths.keysDir),
    });
    ctx.closers.push(() => facilitator.close());
    const upstream = await startUpstream();
    ctx.closers.push(() => upstream.close());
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
      });
      ctx.closers.push(() => g.close());
      gates.push(g);
    }
    const [gate1, gate2] = gates as [GateHandle, GateHandle];
    const [seller1, seller2] = sellerRecs;
    const buyer: BuyerHandle = await startBuyer({
      grpc,
      lineId,
      signer: keyd.buyer.client.buyer(buyerKey.name),
      walletKeyFile: keyFileOf('CI_WALLET', env, paths.keysDir),
      facilitatorUrl: facilitator.url,
    });
    ctx.closers.push(() => buyer.wallet.destroy());
    const sender = sponsoredSender(grpc, facilitator.url);

    // Tabs left open by an earlier run that stopped early: seller 1's wallet closes them.
    step('cleanup of earlier tabs');
    const sellerWallets = new Map<string, KeyFileAccountSigner>();
    const sellerWallet = async (address: string): Promise<KeyFileAccountSigner> => {
      const known = sellerWallets.get(address);
      if (known !== undefined) return known;
      const name = nameOf(address);
      expectThat(name === 'CI_SELLER1_WALLET' || name === 'CI_SELLER2_WALLET', `tab seller wallet ${address} is not a CI seller wallet`);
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
    for (const tabId of line.openTabs) {
      const tab = await chain.tabOf(tabId);
      expectThat(tab !== null, `open tab ${tabId} is missing`);
      if (tab.status === 'Defaulted') {
        // An earlier run stopped between its default and its cure: cure it now from the buyer's
        // keyd lane state and the seller gate's receipt store (both kept in the state directory).
        const gate = gates.find((_, i) => BigInt(sellerRecs[i]!.tokenId) === tab.sellerToken);
        expectThat(gate !== undefined, `Defaulted tab ${tabId} is with seller ${tab.sellerToken}, which is not a CI seller`);
        let cured: Awaited<ReturnType<Tab['settle']>> = null;
        try {
          const attached = await buyer.client.attach(tabId, { url: gate.url, maxPricePerCall: PRICE });
          cured = await attached.settle({ through: 'current' });
        } catch (e) {
          throw new Error(
            `tab ${tabId} from an earlier run is Defaulted and could not be cured here (${e instanceof Error ? e.message : String(e)}). ` +
              'Cure it from the machine that ran it (its keyd state and gate store are in GP_STATE_DIR), or have the admin resolveDefault after review.',
          );
        }
        expectThat(cured !== null, `nothing to settle on Defaulted tab ${tabId}`);
        const facts = await chain.tx(cured.txHash);
        expectThat(facts.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabId), `the recovery settlement of tab ${tabId} logged no DefaultCured`);
        measure(ctx, facts, 'settleTab', `settleTab ${tabId}: cure of a default left by an earlier interrupted run, ${ccd(cured.amount)} CCD`, {
          sender: BUYER.wallet,
          tabId: tabId.toString(),
          amountMicroCcd: cured.amount.toString(),
        });
      }
      await closeBySeller(tabId, 'left open by an earlier run');
    }
    const standingClean = await chain.standingOf(standingKey);
    expectEqual(standingClean.openDefaults, 0, "CI_OWNER's open defaults after the cleanup");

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
    const h = openedA.handshake;
    const buyerPub = fromHex(BUYER.sessionPublicKey, 32);
    const seller1Pub = fromHex(seller1.sessionKey.publicKey, 32);
    expectThat(ed25519Verify(h.helloSig, helloSigningBytes(h.hello), buyerPub, { strict: true }), 'hello not signed by the line key');
    expectThat(ed25519Verify(h.acceptSig, acceptSigningBytes(h.accept), seller1Pub, { strict: true }), 'accept not signed by seller 1 key');
    expectThat(TabAgreementV1Codec.verify(h.agreement, h.openTab.buyerSig, buyerPub, { strict: true }), 'agreement not signed by the line key');
    expectThat(TabAgreementV1Codec.verify(h.agreement, h.openTab.sellerSig, seller1Pub, { strict: true }), 'agreement not signed by seller 1 key');
    expectThat(bytesEqual(h.agreement.handshakeHash, h.handshakeHash), 'agreement does not bind the handshake transcript');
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

    step('tab D: 403 past_due after grace');
    await sleep(Number(graceEnd) - Date.now() + 1_500);
    const pastDue = await tabD.fetch(`${gate1.url}/v1/quote?i=d-late`);
    const pastDueBody = (await pastDue.json()) as { error?: string };
    const pastDueAt = Date.now();
    expectEqual(pastDue.status, 403, 'status of a call after the grace period');
    expectEqual(pastDueBody.error, 'past_due', 'refusal after the grace period');
    const pastDueAfterGraceMs = pastDueAt - Number(graceEnd);

    step('tab D: reportDefault relayed by the gate');
    gate1.gate.start(5_000, (e) => log('reporter error', { error: e instanceof Error ? e.message : String(e) }));
    log('waiting for the report window', { opensAt: new Date(Number(reportOpens)).toISOString(), inSeconds: Math.round((Number(reportOpens) - Date.now()) / 1000) });
    const report = await until(
      'the relayed reportDefault',
      async () => gate1.reports.find((r) => r.tabId === tabD.tabId && r.kind === 'submitted'),
      Number(reportOpens) - Date.now() + 5 * 60_000,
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

    // 7. Cure -----------------------------------------------------------------------------------------
    step('tab D: cure');
    const cure = await tabD.settle({ through: 'current' });
    expectThat(cure !== null, 'nothing to settle on tab D');
    expectEqual(cure.amount, owedD, 'cure amount (every receipted call of tab D)');
    const cureFacts = await chain.tx(cure.txHash);
    expectThat(cureFacts.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === tabD.tabId), 'the settlement logged no DefaultCured');
    expectThat(
      cureFacts.transfers.length === 1 && cureFacts.transfers[0]!.to === seller1.agentWallet && cureFacts.transfers[0]!.amount === owedD,
      'the cure did not forward exactly the defaulted amount to seller 1 wallet',
    );
    expectEqual(await chain.bureauBalance(cureFacts.blockHash), 0n, 'tab_bureau balance after the cure');
    measure(ctx, cureFacts, 'settleTab', `settleTab ${tabD.tabId} cycle ${cure.cycle}: cure, ${ccd(owedD)} CCD to seller 1 wallet, DefaultCured${cure.acked ? ', acked' : ''}`, {
      sender: BUYER.wallet,
      tabId: tabD.tabId.toString(),
      amountMicroCcd: owedD.toString(),
    });
    const standing2 = await chain.standingOf(standingKey);
    expectEqual(standing2.openDefaults, 0, "CI_OWNER's open defaults after the cure");
    const goD = await chain.checkSpend(tabD.tabId, owedD);
    expectThat(goD.go, `check_spend after the cure: ${JSON.stringify(goD)}`);

    // 8. Close the run's tabs ------------------------------------------------------------------------
    step('close tabs');
    const closeA = await closeBySeller(tabA.tabId, 'tab A settled, end of run');
    const closeD = await closeBySeller(tabD.tabId, 'tab D cured, end of run');
    const lineAfter = await chain.lineOf(lineId);
    expectThat(lineAfter !== null && !lineAfter.openTabs.includes(tabA.tabId) && !lineAfter.openTabs.includes(tabD.tabId), 'the line still lists the closed tabs');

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
    const bundle = evidenceBundle({
      runId,
      label: runLabel('CI golden path on testnet (CI-flagged line and agents)', measurements),
      genesis,
      bureau: BUREAU,
      generatedAt: new Date().toISOString(),
      transactions: ctx.txs,
      lines: [{ lineId, openTx: lineRec.openLine.hash }],
      tabs: [
        { tabId: tabA.tabId, openTx: openAFacts.hash, settlements: [settleAFacts.hash] },
        { tabId: tabD.tabId, openTx: openDFacts.hash, settlements: [cureFacts.hash] },
      ],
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
        lineId,
        tabA: tabA.tabId,
        tabD: tabD.tabId,
        sellers: sellerRecs,
        txs: ctx.txs,
        m: measurements,
        report: { cycle: report.cycle, proven: report.proven },
        refusal: { curl, status: exchange.status, response: exchange.responseBody, url: exchange.url },
        setupCreated: created,
        lineReused,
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
    for (const close of ctx.closers.reverse()) {
      try {
        await close();
      } catch (e) {
        log('close failed', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}

function summaryMarkdown(o: {
  readonly runId: string;
  readonly startedAt: Date;
  readonly lineId: bigint;
  readonly tabA: bigint;
  readonly tabD: bigint;
  readonly sellers: readonly SellerRecord[];
  readonly txs: readonly TxMeasure[];
  readonly m: RunMeasurements;
  readonly report: { readonly cycle: number; readonly proven: bigint };
  readonly refusal: { readonly curl: string; readonly status: number; readonly response: string; readonly url: string };
  readonly setupCreated: readonly string[];
  readonly lineReused: boolean;
}): string {
  const rows = o.txs
    .map((t) => `| ${t.kind} | ${t.what.replace(/\|/g, '/')} | [${t.hash.slice(0, 8)}…](${explorerTx(t.hash)}) | ${t.energy} | ${ccd(t.feeMicroCcd)} | ${t.feePayer} |`)
    .join('\n');
  return `# Golden path run ${o.runId} (CI)

CI run on Concordium **testnet** against \`tab_bureau\` [${bureauText}](${explorerInstance(BUREAU)}). Everything here is
CI-flagged: the buyer is the CI probe agent ${BUYER.token}, the sellers are CI agents registered under
\`https://ci.opentab.invalid/...\`, and line ${o.lineId} was attested by the flagged CI attestor (\`ci = true\` on chain,
excluded from metrics). The default and its cure are a CI exercise of the protocol, not a customer's default.
Machine-readable record: \`${o.runId}.json\` (\`opentab-evidence/v1\`; \`opentab verify demo --bundle\` re-checks it).

- Started: ${o.startedAt.toISOString()}
- Setup: ${o.setupCreated.length === 0 ? 'both CI sellers reused' : `created ${o.setupCreated.join(', ')}`}; line ${o.lineId} ${o.lineReused ? 'reused' : 'opened in this run'}
- Sellers: ${o.sellers.map((s) => `${s.slug} token ${s.tokenId} (wallet [${s.agentWallet.slice(0, 8)}…](${explorerAccount(s.agentWallet)}))`).join('; ')}
- Tab A ${o.tabA}: ${o.m.calls} paid calls on ${o.m.lanes} lanes, settled on time with a CloseAck. Tab D ${o.tabD}: the default leg.

## Measurements

| What | Value |
|---|---|
| Burst | ${o.m.calls} calls on ${o.m.lanes} lanes in ${(o.m.burstMs / 1000).toFixed(2)} s (${(o.m.calls / (o.m.burstMs / 1000)).toFixed(1)} calls/s) |
| CI_WALLET next nonce before / after the burst | ${o.m.walletNonceBefore} / ${o.m.walletNonceAfter} |
| Sponsor cost per paid call (tab A: openTab + settleTab + closeTab fees / ${o.m.calls}) | ${(o.m.sponsorPerPaidCallMicroCcd / 1e6).toFixed(6)} CCD |
| 403 past_due: the first call after the grace period (sent 1.5 s after it ended) was answered, after the grace end | ${o.m.pastDueAfterGraceMs === null ? 'n/a' : `${(o.m.pastDueAfterGraceMs / 1000).toFixed(1)} s`} |
| Default reported | cycle ${o.report.cycle}, ${ccd(o.report.proven)} CCD proven by the buyer's own vouchers |
| 403 owner_defaulted at seller 2, after DefaultReported finalized | ${o.m.timeTo403Ms === null ? 'n/a' : `${(o.m.timeTo403Ms / 1000).toFixed(1)} s`} |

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

## DRP-1

Not run for this CI default. DRP-1 packs are built for a malpractice pattern across at least two owner accounts
(\`pattern_across_accounts\`); this CI default involves one owner (CI_OWNER), so the claimant route answers
\`no_malpractice_pattern\` by design. The claimant route also needs the seller's key to sign a \`DrpRequestV1\`, and
keyd has no typed \`signDrpRequest\` for seller keys yet. The default is cured in the same run, so it is not unpaid.
`;
}
