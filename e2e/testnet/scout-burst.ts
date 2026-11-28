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
 * Keys are read by path and never printed: `--key-dir` (keyd key files; default ~/.opentab/keyd),
 * `--wallet-key-file` (W_scout's export) and the seller wallets' exports for the closes
 * (`--meter-wallet-key-file`, `--free-wallet-key-file`). Avoid 03:15–03:45 UTC, when the nightly
 * shares the sponsor, and any Scout report run (it sends from W_scout).
 */
import { existsSync, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { GrpcClientChain, HttpFacilitator, OpenTabClient, type Tab } from '@opentab/client';
import { accountAddressToBase58, encodeCloseTabParams, testnetGenesis, toHex } from '@opentab/codec';
import { fetchTransport, registryAdapters } from '@opentab/handshake';
import { KeyFileAccountSigner } from '@opentab/keyd';
import { renderReport, verifyReceipts } from '@useopentab/cli';
import { Chain, type TxFacts } from './src/chain.js';
import { BUREAU } from './src/config.js';
import { receiptLog, type WireRecord } from './src/evidence.js';
import { log } from './src/expect.js';
import { assertTestnetGenesis, testnetNode } from './src/grpc.js';
import { againWhileKeydUnavailable, findKey, keysOf, startKeyd } from './src/keyd.js';
import { recordingFetch, sponsoredSender } from './src/services.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCOUT = { token: 1492n, lineId: 3n, wallet: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj' } as const;
const METER = { token: 1494n, origin: 'https://meter.useopentab.com' } as const;
const FACILITATOR = 'https://pay.useopentab.com';
const USAGE =
  'usage: scout-burst.ts [--execute] [--free-tab <id>] [--calls 400] [--lanes 16] [--limit-microccd 3000000] [--cycle-ms 3600000]\n' +
  '                      [--key-dir <dir>] [--wallet-key-file <file>] [--meter-wallet-key-file <file>] [--free-wallet-key-file <file>] [--out-dir <dir>]';

const home = (...p: string[]): string => path.join(os.homedir(), ...p);

function args() {
  const { values } = parseArgs({
    options: {
      execute: { type: 'boolean', default: false },
      'free-tab': { type: 'string' },
      calls: { type: 'string', default: '400' },
      lanes: { type: 'string', default: '16' },
      'limit-microccd': { type: 'string', default: '3000000' },
      'cycle-ms': { type: 'string', default: '3600000' },
      'key-dir': { type: 'string', default: home('.opentab', 'keyd') },
      'wallet-key-file': { type: 'string', default: home('opentab-keys', 'W_scout.export') },
      'meter-wallet-key-file': { type: 'string', default: home('opentab-keys', 'W_meter.export') },
      'free-wallet-key-file': { type: 'string', default: home('opentab-keys', 'W_notary.export') },
      'out-dir': { type: 'string', default: path.join(ROOT, 'scripts', 'evidence') },
    },
    strict: true,
  });
  const int = (name: string, v: string, min: number, max: number): number => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  return {
    execute: values.execute,
    freeTab: values['free-tab'] === undefined ? null : BigInt(int('free-tab', values['free-tab'], 0, Number.MAX_SAFE_INTEGER)),
    calls: int('calls', values.calls, 1, 2_000),
    lanes: int('lanes', values.lanes, 1, 16),
    limit: BigInt(int('limit-microccd', values['limit-microccd'], 1, 25_000_000)),
    cycleMs: BigInt(int('cycle-ms', values['cycle-ms'], 60_000, 86_400_000)),
    keyDir: values['key-dir'],
    walletKeyFile: values['wallet-key-file'],
    meterWalletKeyFile: values['meter-wallet-key-file'],
    freeWalletKeyFile: values['free-wallet-key-file'],
    outDir: path.resolve(values['out-dir']),
  };
}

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
  let o: ReturnType<typeof args>;
  try {
    o = args();
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }
  const grpc = testnetNode({ onRetry: (n, e) => process.stderr.write(`node read retried (${n}): ${e instanceof Error ? e.message : String(e)}\n`) });
  await assertTestnetGenesis(grpc);
  const genesis = testnetGenesis();
  const chain = new Chain(grpc);

  // Read-only checks first: the line, its room for Meter's owner, and the tab to free.
  const line = await chain.lineOf(SCOUT.lineId);
  check(line !== null, `line ${SCOUT.lineId} does not exist`);
  check(line.buyerToken === SCOUT.token && line.buyerWallet !== null && accountAddressToBase58(line.buyerWallet) === SCOUT.wallet, `line ${SCOUT.lineId} is not Scout's`);
  check(line.status === 'Active' && !line.ci, `line ${SCOUT.lineId} is ${line.status}${line.ci ? ' (CI)' : ''}`);
  // The per-seller room is per seller owner: Meter's owner O1 also owns Notary, so both count.
  const tabs: { readonly id: bigint; readonly view: NonNullable<Awaited<ReturnType<Chain['tabOf']>>> }[] = [];
  for (const id of line.openTabs) {
    const view = await chain.tabOf(id);
    if (view !== null) tabs.push({ id, view });
  }
  const meterTab = tabs.find((t) => t.view.sellerToken === METER.token);
  const meterOwner = meterTab === undefined ? null : accountAddressToBase58(meterTab.view.sellerOwner);
  const used = tabs.filter((t) => meterOwner === null || accountAddressToBase58(t.view.sellerOwner) === meterOwner).reduce((a, t) => a + t.view.limit, 0n);
  const freed = o.freeTab === null ? 0n : (tabs.find((t) => t.id === o.freeTab)?.view.limit ?? 0n);
  const room = line.perSellerMax - used + freed;
  const nonce = await chain.nextNonce(SCOUT.wallet);
  log('line', { lineId: SCOUT.lineId.toString(), openTabs: line.openTabs.map(String), usedForMeterOwner: used.toString(), freeTab: o.freeTab?.toString() ?? null, roomAfter: room.toString(), wantLimit: o.limit.toString(), walletNextNonce: nonce.toString() });
  if (o.freeTab !== null) {
    const t = tabs.find((x) => x.id === o.freeTab)?.view ?? null;
    check(t !== null && t.status === 'Active', `--free-tab ${o.freeTab} is not an Active tab of line ${SCOUT.lineId}`);
    check(meterOwner === null || accountAddressToBase58(t.sellerOwner) === meterOwner, `--free-tab ${o.freeTab} is not with Meter's owner: closing it frees no room for Meter`);
  }
  check(room >= o.limit, `room for Meter's owner on line ${SCOUT.lineId} would be ${room} microCCD, under the ${o.limit} asked; free a tab (--free-tab)`);
  for (const f of [o.walletKeyFile, o.meterWalletKeyFile, ...(o.freeTab === null ? [] : [o.freeWalletKeyFile])]) check(existsSync(f), `${f} does not exist`);
  check(existsSync(o.keyDir), `${o.keyDir} does not exist`);
  if (!o.execute) {
    log('dry run: nothing was signed or sent; --execute opens a tab (sponsored), pays Meter, settles and closes');
    return 0;
  }

  const runAt = new Date();
  const stamp = runAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  // Durable: if the run stops before its settlement, this keyd state holds the lanes to settle with.
  const stateDir = home('.opentab', 'scout-burst', stamp);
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
    const opened = await client.openTab({ url, sellerToken: METER.token, payTo: offer.payTo, limit: o.limit, cycleMs: o.cycleMs, maxLanes: o.lanes, maxPricePerCall: offer.maxPricePerCall });
    const tab = opened.tab;
    const openFacts = await chain.tx(opened.openTx.txHash);
    check(openFacts.sender === SCOUT.wallet, 'openTab was not sent by W_scout');
    txs.push({ hash: openFacts.hash, note: `burst tab ${tab.tabId}: Scout with Meter, opened by W_scout after the handshake` });
    log('opened', { tabId: tab.tabId.toString(), tx: openFacts.hash, pricePerCall: offer.maxPricePerCall.toString() });

    const nonceBefore = await chain.nextNonce(SCOUT.wallet);
    const t0 = Date.now();
    const statuses = await burst(tab, url, o.calls, o.lanes);
    const durationMs = Date.now() - t0;
    const nonceAfter = await chain.nextNonce(SCOUT.wallet);
    log('burst', { calls: statuses.length, ok: statuses.filter((s) => s === 200).length, other: [...new Set(statuses.filter((s) => s !== 200))], ms: durationMs, nonceBefore: nonceBefore.toString(), nonceAfter: nonceAfter.toString() });

    const settled = await tab.settle({ through: 'current' });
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
