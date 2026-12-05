/**
 * `opentab tab status <id>` (chain view) and `opentab tab settle <id>` (the buyer settles the
 * finished cycles through @opentab/client: lane resync from the seller, CloseVoucherV1, CloseAckV1,
 * one sponsored settleTab through the facilitator).
 */
import { accountAddressToBase58, cycleEnd, fromHex, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { keydPath, setVariable } from '../config.js';
import { CliError } from '../errors.js';
import { type Report, ReportBuilder } from '../report.js';
import { ccd, tabOf, type VerifyContext } from '../verify/common.js';
import type { CommandEnv } from './env.js';

export interface SettleRequest {
  readonly tabId: bigint;
  /** The seller's origin (where `GET /tab/:id` and `POST /tab/:id/close` live). */
  readonly origin: string;
  /** The buyer wallet's key export (it sends settleTab). */
  readonly walletKeyFile: string;
  /** keyd's buyer key for the line. */
  readonly keyName: string;
  readonly maxPricePerCall: bigint;
  readonly through: 'auto' | 'previous' | 'current';
}

export interface SettleOutcome {
  readonly cycle: number;
  readonly total: bigint;
  readonly amount: bigint;
  readonly acked: boolean;
  readonly txHash: string;
  /** Why the seller's ack is missing, when `acked` is false. */
  readonly noAck?: string;
  /** True when the facilitator would not sponsor the settleTab and the agent wallet paid its fee. */
  readonly selfPaid?: boolean;
}

/** Settles a tab; null when nothing is due. */
export interface TabSettler {
  settle(req: SettleRequest): Promise<SettleOutcome | null>;
}

export async function tabStatus(env: CommandEnv, tabId: bigint): Promise<Report> {
  const chain = await env.verifyChain();
  const ctx: VerifyContext = { chain, bureau: env.config.bureau, anchorAccount: env.config.anchorAccount, drpAnchorAccounts: env.config.drpAnchorAccounts, genesis: fromHex(TESTNET_GENESIS_HEX, 32) };
  const rb = new ReportBuilder(`tab ${tabId}`);
  const tab = await tabOf(ctx, tabId);
  if (!rb.check('tab exists', tab !== null) || tab === null) return rb.build();
  const now = BigInt(env.io.now());
  const cycle = now < tab.openedAt ? 0 : Number((now - tab.openedAt) / tab.cycleMs);
  rb.fact('status', tab.status);
  rb.fact('line', tab.lineId);
  rb.fact('seller token', tab.sellerToken);
  rb.fact('seller wallet (snapshot)', accountAddressToBase58(tab.sellerWallet));
  rb.fact('limit', ccd(tab.limit));
  rb.fact('settled total', ccd(tab.settledTotal));
  rb.fact('cycle now', `${cycle} (ends ${new Date(Number(cycleEnd(tab.openedAt, cycle, tab.cycleMs))).toISOString()})`);
  rb.fact('last settled cycle', tab.lastSettledCycle);
  rb.fact('last settlement', tab.lastSettledAt === null ? null : `${new Date(Number(tab.lastSettledAt)).toISOString()}${tab.lastOnTime ? ', on time' : ', late'}${tab.lastAcked ? ', acked' : ''}`);
  rb.fact('lanes used', `${tab.lanes.filter((l) => l.seq > 0n).length} of ${tab.maxLanes}`);
  if (tab.reportedTotal > 0n) rb.fact('reported in default', ccd(tab.reportedTotal));
  return rb.build();
}

export async function tabSettle(env: CommandEnv, req: SettleRequest): Promise<Report> {
  if (env.config.facilitatorUrl === null) throw new CliError('usage', `${setVariable(env.io.env, 'OPENTAB_FACILITATOR_URL')}: the facilitator sponsors settleTab`);
  // keyd signs the close: never another keyd than the shell names (config.ts keydPath).
  keydPath(env.io.env, 'OPENTAB_KEYD_SOCKET', env.config.keydSocket);
  const rb = new ReportBuilder(`settle tab ${req.tabId}`);
  const s = await env.settler().settle(req);
  if (s === null) {
    rb.check('nothing due', true, 'no receipted amount beyond the settled total');
    return rb.build();
  }
  rb.check('settled', true, s.txHash);
  rb.fact('cycle', s.cycle);
  rb.fact('total', ccd(s.total));
  rb.fact('paid to the seller wallet', ccd(s.amount));
  rb.fact('seller acked', s.acked);
  if (s.noAck !== undefined) rb.fact('why no ack', s.noAck);
  if (s.selfPaid === true) rb.fact('fee', 'paid by the agent wallet (the facilitator did not sponsor this settlement)');
  rb.fact('verify', `opentab verify settlement ${s.txHash}`);
  return rb.build();
}
