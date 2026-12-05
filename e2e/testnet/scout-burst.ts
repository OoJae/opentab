/**
 * A burst of paid calls by Scout (agent 1492) on a fresh tab with the hosted Meter, for a hosted
 * evidence record (not CI): Scout's line 3 (production attestor), its session key (keyd) and its
 * wallet W_scout, against Meter's public gate https://meter.useopentab.com and the hosted
 * facilitator https://pay.useopentab.com. The buyer process runs where this script runs (the
 * operator's machine), not on Railway: the record says so.
 *
 *   pnpm exec tsx e2e/testnet/scout-burst.ts                         dry run: reads only, signs and sends nothing
 *   pnpm exec tsx e2e/testnet/scout-burst.ts --execute               the burst (see the steps)
 *   pnpm exec tsx e2e/testnet/scout-burst.ts --execute --free-tab 35 first close tab 35 by its seller wallet
 *   pnpm exec tsx e2e/testnet/scout-burst.ts --execute --settle 46 --state-dir ~/.opentab/scout-burst/<stamp>
 *                                                                    settle and close the burst tab of a run that stopped
 *
 * Steps with --execute: [close `--free-tab` by its seller's wallet, which frees its limit on the
 * line] → a local keyd on Scout's key directory with a fresh state directory, so it signs only for
 * the new tab (never point it at Scout's hosted tabs: two keyds would sign competing vouchers) →
 * Meter's offer → the handshake (Meter's badge and card checked) and a sponsored openTab from W_scout
 * → W_scout's next account nonce → `--calls` paid GETs on `--lanes` lanes → the nonce again (it must
 * not have moved) → settleTab of the current cycle, with Meter's CloseAck → closeTab by W_meter, so no
 * later settlement leaves the receipt log behind → the receipt log, checked with the verify kit's
 * offline rules, and a summary for the hosted spec, written to `--out-dir`.
 *
 * Once the tab is open the run always settles it: a burst that fails part-way still settles what was
 * receipted, and a failed settlement is made again (4 attempts, 15, 30 and 45 s apart). If it still
 * fails, the run prints the `--settle` command: the keyd state directory it names holds the tab's
 * lanes, and `--settle` attaches to the tab with it, settles it and closes it by W_meter (it leaves
 * the tab open when that state holds no receipted call of the tab: the wrong directory). An unsettled
 * burst tab is reported by Meter's gate once its report window opens (about 76 minutes after it
 * opened with the default one-hour cycle), and every seller then refuses Scout. `--settle` writes no
 * receipt log: the wire of the stopped run is gone.
 *
 * Keys are read by path and never printed: `--key-dir` (keyd key files; default ~/.opentab/keyd),
 * `--wallet-key-file` (W_scout's export) and the seller wallets' exports for the closes
 * (`--meter-wallet-key-file`, `--free-wallet-key-file`). Do not run it while the nightly golden path
 * runs (scheduled 03:17 UTC, but GitHub often starts it hours later; `gh run list --workflow
 * nightly-testnet.yml` shows whether one is running), nor during any Scout report run (it sends from
 * W_scout).
 */
import { existsSync, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GrpcClientChain, HttpFacilitator, OpenTabClient, type Tab } from '@opentab/client';
import { accountAddressToBase58, encodeCloseTabParams, testnetGenesis, toHex } from '@opentab/codec';
import { fetchTransport, registryAdapters } from '@opentab/handshake';
import { KeyFileAccountSigner } from '@opentab/keyd';
import { renderReport, verifyReceipts } from '@useopentab/cli';
import { Chain, type TxFacts } from './src/chain.js';
import { BUREAU } from './src/config.js';
import { receiptLog, type WireRecord } from './src/evidence.js';
import { log, sleep } from './src/expect.js';
import { assertTestnetGenesis, testnetNode } from './src/grpc.js';
import { againWhileKeydUnavailable, findKey, keysOf, startKeyd } from './src/keyd.js';
import { parseScoutBurstArgs, recoveryCommand, resumeCloseProblem, SCOUT_BURST_USAGE, settleWithRetry } from './src/scoutBurst.js';
import { recordingFetch, sponsoredSender } from './src/services.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCOUT = { token: 1492n, lineId: 3n, wallet: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj' } as const;
const METER = { token: 1494n, origin: 'https://meter.useopentab.com' } as const;
const FACILITATOR = 'https://pay.useopentab.com';
const home = (...p: string[]): string => path.join(os.homedir(), ...p);

/** One paid call, made again while keyd refuses its voucher `unavailable` (a node hiccup). */
function paidCall(tab: Tab, url: string): Promise<number> {
  return againWhileKeydUnavailable(async () => {
    const res = await tab.fetch(url);
    await res.arrayBuffer();
    return res.status;
  });
}

/** `count` calls with `workers` concurrent callers; the first runs alone so keyd reads the new tab once. */
async function burst(tab: Tab, url: string, count: number, workers: number): Promise<number[]> {
  const statuses = [await paidCall(tab, url)];
  let next = 1;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        statuses.push(await paidCall(tab, url));
      }
    }),
  );
  return statuses;
}

function check(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

async function main(): Promise<number> {
  let o: ReturnType<typeof parseScoutBurstArgs>;
  try {
    o = parseScoutBurstArgs(process.argv.slice(2), { home: os.homedir(), root: ROOT });
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n${SCOUT_BURST_USAGE}\n`);
    return 2;
  }
  const grpc = testnetNode({ onRetry: (n, e) => process.stderr.write(`node read retried (${n}): ${e instanceof Error ? e.message : String(e)}\n`) });
  await assertTestnetGenesis(grpc);
  const genesis = testnetGenesis();
  const chain = new Chain(grpc);

  // Read-only checks first: the line, its room for Meter's owner, and the tab to free (or settle).
  const line = await chain.lineOf(SCOUT.lineId);
  check(line !== null, `line ${SCOUT.lineId} does not exist`);
  check(line.buyerToken === SCOUT.token && line.buyerWallet !== null && accountAddressToBase58(line.buyerWallet) === SCOUT.wallet, `line ${SCOUT.lineId} is not Scout's`);
  check(!line.ci, `line ${SCOUT.lineId} is a CI line`);
  // A tab of a stopped run can be settled on a line that is no longer Active; a new burst needs one.
  check(o.settle !== null || line.status === 'Active', `line ${SCOUT.lineId} is ${line.status}`);
  // The per-seller room is per seller owner: Meter's owner O1 also owns Notary, so both count.
  const tabs: { readonly id: bigint; readonly view: NonNullable<Awaited<ReturnType<Chain['tabOf']>>> }[] = [];
  for (const id of line.openTabs) {
    const view = await chain.tabOf(id);
    if (view !== null) tabs.push({ id, view });
  }
  const nonce = await chain.nextNonce(SCOUT.wallet);
  if (o.settle !== null) {
    const t = tabs.find((x) => x.id === o.settle)?.view ?? null;
    check(t !== null && t.status !== 'Closed', `--settle ${o.settle} is not an open tab of line ${SCOUT.lineId}`);
    check(t.sellerToken === METER.token, `--settle ${o.settle} is with seller ${t.sellerToken}, not Meter (${METER.token})`);
    log('tab to settle', { tabId: o.settle.toString(), status: t.status, settledTotal: t.settledTotal.toString(), stateDir: o.stateDir, walletNextNonce: nonce.toString() });
  } else {
    const meterTab = tabs.find((t) => t.view.sellerToken === METER.token);
    const meterOwner = meterTab === undefined ? null : accountAddressToBase58(meterTab.view.sellerOwner);
    const used = tabs.filter((t) => meterOwner === null || accountAddressToBase58(t.view.sellerOwner) === meterOwner).reduce((a, t) => a + t.view.limit, 0n);
    const freed = o.freeTab === null ? 0n : (tabs.find((t) => t.id === o.freeTab)?.view.limit ?? 0n);
    const room = line.perSellerMax - used + freed;
    log('line', { lineId: SCOUT.lineId.toString(), openTabs: line.openTabs.map(String), usedForMeterOwner: used.toString(), freeTab: o.freeTab?.toString() ?? null, roomAfter: room.toString(), wantLimit: o.limit.toString(), walletNextNonce: nonce.toString() });
    if (o.freeTab !== null) {
      const t = tabs.find((x) => x.id === o.freeTab)?.view ?? null;
      check(t !== null && t.status === 'Active', `--free-tab ${o.freeTab} is not an Active tab of line ${SCOUT.lineId}`);
      check(meterOwner === null || accountAddressToBase58(t.sellerOwner) === meterOwner, `--free-tab ${o.freeTab} is not with Meter's owner: closing it frees no room for Meter`);
    }
    check(room >= o.limit, `room for Meter's owner on line ${SCOUT.lineId} would be ${room} microCCD, under the ${o.limit} asked; free a tab (--free-tab)`);
  }
  for (const f of [o.walletKeyFile, o.meterWalletKeyFile, ...(o.freeTab === null ? [] : [o.freeWalletKeyFile])]) check(existsSync(f), `${f} does not exist`);
  check(existsSync(o.keyDir), `${o.keyDir} does not exist`);
  if (o.stateDir !== null) check(existsSync(o.stateDir), `--state-dir ${o.stateDir} does not exist`);
  if (!o.execute) {
    log(
      o.settle === null
        ? 'dry run: nothing was signed or sent; --execute opens a tab (sponsored), pays Meter, settles and closes'
        : `dry run: nothing was signed or sent; --execute settles tab ${o.settle} from the lanes in ${o.stateDir} and closes it by W_meter`,
    );
    return 0;
  }

  const runAt = new Date();
  const stamp = runAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  // Durable: if the run stops before its settlement, this keyd state holds the lanes to settle with
  // (`--settle <tabId> --state-dir <it>`). A resumed settlement reuses the stopped run's.
  const stateDir = o.stateDir ?? home('.opentab', 'scout-burst', stamp);
  const socketDir = path.join('/tmp', `otsb-${process.pid}`);
  const keyd = await startKeyd({ label: 'scout', keyDir: o.keyDir, stateDir, socketPath: path.join(socketDir, 'k.sock') });
  const wallet = await KeyFileAccountSigner.fromFile(o.walletKeyFile);
  const sender = sponsoredSender(grpc, FACILITATOR);
  const txs: { readonly hash: string; readonly note: string }[] = [];
  try {
    check(wallet.address === SCOUT.wallet, 'the wallet key file is not W_scout');
    const key = findKey(await keysOf(keyd), toHex(line.sessionKey.publicKey));
    check(key !== null, "keyd holds no key for line 3's pinned session key");

    const closeBySeller = async (tabId: bigint, file: string, why: string): Promise<TxFacts> => {
      const view = await chain.tabOf(tabId);
      check(view !== null, `tab ${tabId} does not exist`);
      const seller = await KeyFileAccountSigner.fromFile(file);
      try {
        check(seller.address === accountAddressToBase58(view.sellerWallet), `${path.basename(file)} is not tab ${tabId}'s seller wallet`);
        const sent = await sender.submit(seller, 'closeTab', encodeCloseTabParams(tabId));
        const facts = await chain.tx(sent.txHash);
        check(facts.ok && facts.bureauEvents.some((e) => e.type === 'TabClosed' && e.tabId === tabId), `closeTab ${tabId} logged no TabClosed`);
        txs.push({ hash: facts.hash, note: why });
        log('closed', { tabId: tabId.toString(), tx: facts.hash });
        return facts;
      } finally {
        seller.destroy();
      }
    };
    if (o.freeTab !== null) await closeBySeller(o.freeTab, o.freeWalletKeyFile, `tab ${o.freeTab} closed by its seller wallet, freeing room on line 3 for the burst tab`);

    const wire: WireRecord[] = [];
    const handshake = registryAdapters({ client: grpc, bureau: BUREAU });
    const client = new OpenTabClient({
      genesis,
      bureau: BUREAU,
      buyerToken: SCOUT.token,
      lineId: SCOUT.lineId,
      signer: keyd.client.buyer(key.name),
      wallet,
      chain: new GrpcClientChain(grpc, { bureau: BUREAU }),
      facilitator: new HttpFacilitator({ baseUrl: FACILITATOR, timeoutMs: 180_000 }),
      handshakeChain: handshake.chain,
      cards: handshake.cards,
      badges: handshake.badges,
      handshakeTransport: fetchTransport(),
      handshakeBinding: 'http',
      fetch: recordingFetch(wire),
    });
    const url = `${METER.origin}/v1/agents/${SCOUT.token}`;
    const offer = await client.discover(url);
    check(offer.sellerToken === METER.token, `the offer names seller ${offer.sellerToken}`);
    const settleRetried = (tab: Tab) => settleWithRetry(() => tab.settle({ through: 'current' }), { tabId: tab.tabId, stateDir, log, sleep });

    if (o.settle !== null) {
      // A burst tab a stopped run left open: attach with the lanes its keyd state kept, settle, close.
      const tab = await client.attach(o.settle, { url, maxPricePerCall: offer.maxPricePerCall });
      log('attached', { tabId: tab.tabId.toString(), receiptedTotal: tab.status().receiptedTotal.toString(), settledTotal: tab.status().settledTotal.toString() });
      const settled = await settleRetried(tab);
      const problem = resumeCloseProblem({ tabId: tab.tabId, stateDir, settled: settled !== null, receiptedTotal: tab.status().receiptedTotal });
      check(problem === null, problem ?? '');
      if (settled === null) log('nothing left to settle on the tab', { tabId: tab.tabId.toString(), receiptedTotal: tab.status().receiptedTotal.toString() });
      else {
        const facts = await chain.tx(settled.txHash);
        check(facts.sender === SCOUT.wallet && facts.bureauEvents.some((e) => e.type === 'TabSettled' && e.tabId === tab.tabId), 'settleTab logged no TabSettled from W_scout');
        txs.push({ hash: facts.hash, note: `burst tab ${tab.tabId}: settleTab after the burst run stopped, from W_scout` });
        log('settled', { tx: facts.hash, amount: settled.amount.toString(), acked: settled.acked, cured: facts.bureauEvents.some((e) => e.type === 'DefaultCured') });
      }
      await closeBySeller(tab.tabId, o.meterWalletKeyFile, `burst tab ${tab.tabId} closed by W_meter after its settlement`);
      log('done (no receipt log: the stopped run\'s wire is gone)', { transactions: txs });
      return 0;
    }

    const opened = await client.openTab({ url, sellerToken: METER.token, payTo: offer.payTo, limit: o.limit, cycleMs: o.cycleMs, maxLanes: o.lanes, maxPricePerCall: offer.maxPricePerCall });
    const tab = opened.tab;
    log('opened', { tabId: tab.tabId.toString(), tx: opened.openTx.txHash, pricePerCall: offer.maxPricePerCall.toString(), stateDir, ifStopped: recoveryCommand(tab.tabId, stateDir) });
    // From here the tab is open: whatever fails, the run settles what was receipted before it stops.
    let failure: unknown = null;
    let statuses: number[] = [];
    let durationMs = 0;
    let nonceBefore = 0n;
    let nonceAfter = 0n;
    try {
      const openFacts = await chain.tx(opened.openTx.txHash);
      check(openFacts.sender === SCOUT.wallet, 'openTab was not sent by W_scout');
      txs.push({ hash: openFacts.hash, note: `burst tab ${tab.tabId}: Scout with Meter, opened by W_scout after the handshake` });
      nonceBefore = await chain.nextNonce(SCOUT.wallet);
      const t0 = Date.now();
      statuses = await burst(tab, url, o.calls, o.lanes);
      durationMs = Date.now() - t0;
      nonceAfter = await chain.nextNonce(SCOUT.wallet);
      log('burst', { calls: statuses.length, ok: statuses.filter((s) => s === 200).length, other: [...new Set(statuses.filter((s) => s !== 200))], ms: durationMs, nonceBefore: nonceBefore.toString(), nonceAfter: nonceAfter.toString() });
    } catch (e) {
      failure = e;
      log('burst failed; settling what was receipted', { tabId: tab.tabId.toString(), error: e instanceof Error ? e.message : String(e) });
    }

    const settled = await settleRetried(tab);
    if (failure !== null) {
      if (settled !== null) log('settled after the failed burst', { tx: settled.txHash, amount: settled.amount.toString() });
      await closeBySeller(tab.tabId, o.meterWalletKeyFile, `burst tab ${tab.tabId} closed by W_meter after a failed burst`);
      throw failure;
    }
    check(settled !== null, 'nothing settled');
    const settleFacts = await chain.tx(settled.txHash);
    check(settleFacts.sender === SCOUT.wallet && settleFacts.bureauEvents.some((e) => e.type === 'TabSettled' && e.tabId === tab.tabId), 'settleTab logged no TabSettled from W_scout');
    txs.push({ hash: settleFacts.hash, note: `burst tab ${tab.tabId}: settleTab of the burst, one transaction from W_scout` });
    log('settled', { tx: settleFacts.hash, amount: settled.amount.toString(), acked: settled.acked });

    const closeFacts = await closeBySeller(tab.tabId, o.meterWalletKeyFile, `burst tab ${tab.tabId} closed by W_meter after its settlement, so the receipt log stays complete`);

    const view = await chain.tabOf(tab.tabId);
    check(view !== null, 'the burst tab vanished');
    const receipts = receiptLog({ wire, genesis, bureau: BUREAU, tabId: tab.tabId, buyerKey: line.sessionKey.publicKey, sellerKey: view.sellerKey });
    const offline = await verifyReceipts(receipts, null, genesis);
    if (!offline.ok) process.stdout.write(`${renderReport(offline)}\n`);
    check(offline.ok, "the burst's receipt log does not pass the verify kit's offline rules");

    await fsp.mkdir(o.outDir, { recursive: true });
    const base = `${runAt.toISOString().slice(0, 10)}-scout-burst-tab${tab.tabId}`;
    const receiptsFile = path.join(o.outDir, `${base}.receipts.json`);
    await fsp.writeFile(receiptsFile, `${JSON.stringify(receipts)}\n`);
    const summary = {
      tabId: tab.tabId.toString(),
      calls: receipts.calls.length,
      statuses: Object.fromEntries([...new Set(statuses)].map((s) => [s, statuses.filter((x) => x === s).length])),
      lanes: o.lanes,
      durationMs,
      nonceBefore: nonceBefore.toString(),
      nonceAfter: nonceAfter.toString(),
      settledMicroCcd: settled.amount.toString(),
      receiptsFile: path.relative(ROOT, receiptsFile),
      transactions: txs,
      closeTx: closeFacts.hash,
      startedAt: runAt.toISOString(),
    };
    const summaryFile = path.join(o.outDir, `${base}.summary.json`);
    await fsp.writeFile(summaryFile, `${JSON.stringify(summary, null, 2)}\n`);
    log('done', { receipts: path.relative(ROOT, receiptsFile), summary: path.relative(ROOT, summaryFile) });
    return nonceAfter === nonceBefore && receipts.calls.length === o.calls ? 0 : 1;
  } finally {
    wallet.destroy();
    await keyd.stop();
    await fsp.rm(socketDir, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  process.stderr.write(`scout-burst: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
