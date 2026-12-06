/**
 * Records the read-only answers test/fixtures/recorded-2026-12-05.json holds: Scout's (1492)
 * tab_bureau lines, tabs and transactions at the end of the 30-day window ending 2026-12-05T00:00Z,
 * the agents and the consent key at that block, the indexer's transaction lists, and the Base
 * Sepolia registry answers. Sends nothing.
 *
 *   pnpm --filter @opentab/erc8004-export exec tsx scripts/record-fixtures.ts
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BlockHash,
  ContractAddress,
  ContractEvent,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  ReturnValue,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { decodeLineOfResult, decodeTabOfResult, encodeAgentOfParams, encodeLineOfParams, encodeStandingOfParams, encodeTabOfParams, toHex } from '@opentab/codec';
import { IndexerClient } from '@opentab/indexer-client';
import { closeGrpcClient, createTestnetGrpcClient } from '@opentab/registry';
import { encodeGetMetadataParams } from '../src/ccd.js';
import { GrpcCcdReads } from '../src/ccdGrpc.js';
import { windowAt } from '../src/collect.js';
import { BUREAU, CONSENT_KEY, DEFAULT_RPC_URL, IDENTITY_REGISTRY, REPUTATION_REGISTRY } from '../src/constants.js';
import { encodeCall } from '../src/abi.js';
import { httpEvmRpc } from '../src/rpc.js';

const TO_MS = BigInt(Date.parse('2026-12-05T00:00:00Z'));
const BUYER = 1492n;
const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
const ccd = new GrpcCcdReads(grpc);
const buf = (b: Uint8Array): ArrayBuffer => Uint8Array.from(b).buffer;

async function invoke(contract: { index: bigint; subindex: bigint }, method: string, param: Uint8Array, block: string): Promise<string | null> {
  const res = await grpc.invokeContract(
    { contract: ContractAddress.create(contract.index, contract.subindex), method: ReceiveName.fromString(method), parameter: Parameter.fromBuffer(buf(param)), energy: Energy.create(500_000n) },
    BlockHash.fromHexString(block),
  );
  if (res.tag === 'failure' || res.returnValue === undefined) return null;
  return toHex(Uint8Array.from(ReturnValue.toBuffer(res.returnValue)));
}

const { window, toBlock } = await windowAt(ccd, TO_MS);
const blocks = [];
for (const h of [window.fromHeight - 1n, window.fromHeight, window.toHeight, window.toHeight + 1n]) blocks.push(await ccd.blockAtHeight(h));
const lines: Record<string, string | null> = {};
const buyerLines = new Set<bigint>();
for (let id = 0n, absent = 0; absent < 3; id++) {
  const hex = await invoke(BUREAU, 'tab_bureau.lineOf', encodeLineOfParams(id), toBlock.hash);
  lines[id.toString()] = hex;
  const view = hex === null ? null : decodeLineOfResult(Uint8Array.from(Buffer.from(hex, 'hex')));
  if (view === null) absent++;
  else {
    absent = 0;
    if (view.buyerToken === BUYER) buyerLines.add(id);
  }
}
const tabs: Record<string, string | null> = {};
const buyerTabs: bigint[] = [];
for (let id = 0n, absent = 0; absent < 3; id++) {
  const hex = await invoke(BUREAU, 'tab_bureau.tabOf', encodeTabOfParams(id), toBlock.hash);
  tabs[id.toString()] = hex;
  const view = hex === null ? null : decodeTabOfResult(Uint8Array.from(Buffer.from(hex, 'hex')));
  if (view === null) absent++;
  else {
    absent = 0;
    if (buyerLines.has(view.lineId)) buyerTabs.push(id);
  }
}
const indexer = new IndexerClient({ baseUrl: 'https://index.useopentab.com', timeoutMs: 20_000 });
const located: Record<string, string[]> = {};
const txs: Record<string, unknown> = {};
for (const tab of buyerTabs) {
  const rec = await indexer.tab(tab);
  located[tab.toString()] = [...new Set(rec.events.map((e) => e.txHash))];
  for (const hash of located[tab.toString()]!) {
    if (txs[hash] !== undefined) continue;
    const status = await grpc.getBlockItemStatus(TransactionHash.fromHexString(hash));
    if (status.status !== TransactionStatusEnum.Finalized) throw new Error(`${hash} not finalized`);
    const { summary, blockHash } = status.outcome;
    const info = await grpc.getBlockInfo(blockHash);
    const events: string[] = [];
    const entrypoints: string[] = [];
    let ok = true;
    if (isKnown(summary) && summary.type === TransactionSummaryType.AccountTransaction) {
      if (summary.transactionType === TransactionKindString.Failed) ok = false;
      if (summary.transactionType === TransactionKindString.Update) {
        for (const ev of summary.events) {
          if (!isKnown(ev) || (ev.tag !== TransactionEventTag.Updated && ev.tag !== TransactionEventTag.Interrupted)) continue;
          if (ev.address.index !== BUREAU.index || ev.address.subindex !== BUREAU.subindex) continue;
          if (ev.tag === TransactionEventTag.Updated) entrypoints.push(ReceiveName.toString(ev.receiveName));
          for (const e of ev.events) events.push(toHex(Uint8Array.from(ContractEvent.toBuffer(e))));
        }
      }
    }
    txs[hash] = { blockHash: BlockHash.toHexString(blockHash), blockHeight: info.blockHeight.toString(), blockTime: info.blockSlotTime.getTime().toString(), ok, entrypoints, events };
  }
}
const CIS8004 = { index: 12802n, subindex: 0n };
const agents: Record<string, string | null> = {};
for (const t of [1492n, 1494n, 1495n]) agents[t.toString()] = await invoke(CIS8004, 'CIS-8004.agentOf', encodeAgentOfParams(t), toBlock.hash);
const metadata = await invoke(CIS8004, 'CIS-8004.getMetadata', encodeGetMetadataParams(BUYER, CONSENT_KEY), toBlock.hash);
const lineView = decodeLineOfResult(Uint8Array.from(Buffer.from(lines['3']!, 'hex')))!;
const standing = await invoke(BUREAU, 'tab_bureau.standingOf', encodeStandingOfParams(lineView.standingKey), toBlock.hash);
const rpc = httpEvmRpc(DEFAULT_RPC_URL);
const call = (to: string) => rpc.request('eth_call', [{ to, data: `0x${toHex(encodeCall('getVersion'))}` }, 'latest']);
const base = { chainId: await rpc.request('eth_chainId', []), identityGetVersion: await call(IDENTITY_REGISTRY), reputationGetVersion: await call(REPUTATION_REGISTRY), blockNumber: await rpc.request('eth_blockNumber', []) };
const out = {
  description: "Read-only answers recorded on 2026-12-05 from grpc.testnet.concordium.com, index.useopentab.com and sepolia.base.org (scripts/record-fixtures.ts): Scout's (1492) tab_bureau lines, tabs and transactions at the end of the 30-day window ending 2026-12-05T00:00:00Z.",
  window: { fromMs: window.fromMs.toString(), toMs: window.toMs.toString(), fromHeight: window.fromHeight.toString(), toHeight: window.toHeight.toString(), toBlock: window.toBlock },
  blocks: blocks.map((b) => ({ height: b.height.toString(), hash: b.hash, timeMs: b.timeMs.toString() })),
  lines,
  tabs,
  located,
  txs,
  agents,
  consentMetadata: metadata,
  standingKey: lineView.standingKey,
  standing,
  base,
};
writeFileSync(join(import.meta.dirname, '..', 'test', 'fixtures', 'recorded-2026-12-05.json'), `${JSON.stringify(out, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? toHex(v) : v), 2)}\n`);
closeGrpcClient(grpc);
console.log(`recorded ${Object.keys(lines).length} lines, ${Object.keys(tabs).length} tabs, ${Object.keys(txs).length} transactions`);
