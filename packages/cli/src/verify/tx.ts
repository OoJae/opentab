/**
 * `opentab verify tx <hash>`: any OpenTab transaction, decoded from public chain data with the
 * codec, plus the checks of its kind. The kind is given (bundles) or inferred from the entrypoint:
 * registry calls must log their registry event, settleTab / openLine / openTab run the settlement,
 * line and tab verifiers, reportDefault re-proves the default from the buyer's own vouchers, and
 * anchors must come from the verifier's anchor account.
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  bytesEqual,
  type ContractAddress,
  contractAddressEqual,
  decodeBureauEvent,
  decodeCis8004Event,
  decodeCis8Event,
  decodeReportDefaultParams,
  ed25519Verify,
  encodeVoucherV1,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  vouchersHash,
} from '@opentab/codec';
import { agentBadge } from '@opentab/registry';
import { VerificationAuditRecordV1, VerificationRequestV1 } from '@concordium/web-sdk';
import type { BundleTx, TxKind } from '../bundle.js';
import { type Report, ReportBuilder } from '../report.js';
import type { ContractCall, TxRecord } from './chain.js';
import { attempt, bureauCall, bureauEvents, ccd, finalizedTx, lineOf, tabOf, type VerifyContext } from './common.js';
import { verifyLine } from './line.js';
import { verifySettlement } from './settlement.js';
import { verifyTab } from './tab.js';

const REGISTRY_ENTRYPOINTS: Partial<Record<TxKind, string>> = {
  registerAgent: 'CIS-8004.register',
  setAgentWallet: 'CIS-8004.setAgentWallet',
  setAgentURI: 'CIS-8004.setAgentURI',
  registerExternalKey: 'CIS-8.registerExternalKey',
};
const BUREAU_KINDS: readonly TxKind[] = ['registerSeller', 'openLine', 'openTab', 'settleTab', 'reportDefault', 'closeTab', 'closeLine'];

/** The call into the registry entrypoint of `kind` on its registry, if any (the outermost when several). */
function registryCall(tx: TxRecord, kind: TxKind): ContractCall | undefined {
  const name = REGISTRY_ENTRYPOINTS[kind];
  if (name === undefined) return undefined;
  const contract = kind === 'registerExternalKey' ? TESTNET_CIS8 : TESTNET_CIS8004;
  return tx.calls.findLast((c) => c.receiveName === name && contractAddressEqual(c.contract, contract));
}

/**
 * What the transaction moved, for `expect.amountMicroCcd`: the amount attached to the call of `kind`
 * itself (the bureau or registry entrypoint), or a transfer's amount. A node lists calls in trace
 * order, the outermost last, so nested registry reads can come before the bureau call. Null when
 * the transaction has no call of that kind.
 */
function movedAmount(ctx: VerifyContext, tx: TxRecord, kind: TxKind): bigint | null {
  if ((BUREAU_KINDS as readonly string[]).includes(kind)) return bureauCall(ctx, tx, kind)?.amount ?? null;
  if (REGISTRY_ENTRYPOINTS[kind] !== undefined) return registryCall(tx, kind)?.amount ?? null;
  if (kind === 'exactPayment') return tx.accountTransfer?.amount ?? null;
  return tx.accountTransfer?.amount ?? tx.calls.at(-1)?.amount ?? 0n;
}

/**
 * The kind a transaction's calls or type imply: the first known registry or bureau entrypoint among
 * its calls (nested calls are listed in trace order, the outermost last), else its type.
 */
export function inferKind(tx: TxRecord): TxKind {
  for (const { receiveName } of tx.calls) {
    for (const [kind, name] of Object.entries(REGISTRY_ENTRYPOINTS)) if (name === receiveName) return kind as TxKind;
    const ep = receiveName.startsWith('tab_bureau.') ? receiveName.slice('tab_bureau.'.length) : '';
    if ((BUREAU_KINDS as readonly string[]).includes(ep)) return ep as TxKind;
  }
  if (tx.type === 'registerData' && tx.registeredData !== null) {
    try {
      VerificationRequestV1.decodeAnchor(tx.registeredData);
      return 'anchorVRA';
    } catch {
      try {
        VerificationAuditRecordV1.decodeAnchor(tx.registeredData);
        return 'anchorVAA';
      } catch {
        return 'other';
      }
    }
  }
  if (tx.type === 'transfer' || tx.type === 'transferWithMemo') return 'exactPayment';
  if (tx.type === 'deployModule' || tx.type === 'initContract') return tx.type;
  return 'other';
}

/** One logged event, decoded with the codec where the contract is known. */
function describeEvent(ctx: VerifyContext, contract: ContractAddress, e: Uint8Array): string {
  try {
    if (contractAddressEqual(contract, ctx.bureau)) return `tab_bureau ${JSON.stringify(eventJson(decodeBureauEvent(e)))}`;
    if (contractAddressEqual(contract, TESTNET_CIS8004)) return `CIS-8004 ${JSON.stringify(eventJson(decodeCis8004Event(e)))}`;
    if (contractAddressEqual(contract, TESTNET_CIS8)) return `CIS-8 ${JSON.stringify(eventJson(decodeCis8Event(e)))}`;
  } catch {
    return `undecodable event ${toHex(e).slice(0, 64)}`;
  }
  return `<${contract.index},${contract.subindex}> event ${toHex(e).slice(0, 64)}`;
}

/** Event fields that hold account addresses (shown in base58). */
const ACCOUNT_FIELDS = new Set(['ownerAccount', 'newWallet', 'owner', 'previous', 'next']);

/** Event fields as JSON-safe values (accounts base58, other bytes hex, bigints decimal). */
function eventJson(e: unknown, key = ''): unknown {
  if (e instanceof Uint8Array) return ACCOUNT_FIELDS.has(key) && e.length === 32 ? accountAddressToBase58(e) : toHex(e);
  if (typeof e === 'bigint') return e.toString();
  if (Array.isArray(e)) return e.map((x) => eventJson(x));
  if (e !== null && typeof e === 'object') return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, eventJson(v, k)]));
  return e;
}

async function verifyDefault(ctx: VerifyContext, tx: TxRecord, rb: ReportBuilder): Promise<void> {
  const call = bureauCall(ctx, tx, 'reportDefault');
  const params = call === undefined ? null : attempt(rb, 'reportDefault parameter decodes', () => decodeReportDefaultParams(call.parameter));
  if (params === null) return;
  const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx));
  const reported = events?.find((e) => e.type === 'DefaultReported' && e.tabId === params.tabId);
  rb.check(
    'DefaultReported.evidence_hash = H(the reported vouchers)',
    reported?.type === 'DefaultReported' && bytesEqual(reported.evidenceHash, vouchersHash(params.vouchers)),
  );
  const tab = await tabOf(ctx, params.tabId, tx.blockHash);
  const line = tab === null ? null : await lineOf(ctx, tab.lineId, tx.blockHash);
  if (!rb.check('the tab and its line exist', tab !== null && line !== null) || tab === null || line === null) return;
  const start = tab.openedAt + BigInt(params.cycle) * tab.cycleMs;
  const end = start + tab.cycleMs;
  let proven = 0n;
  params.vouchers.forEach(({ voucher, sig }, i) => {
    rb.check(
      `voucher ${i + 1} (lane ${voucher.lane}, seq ${voucher.seq}) signed by the line’s session key`,
      voucher.tabId === params.tabId && bytesEqual(voucher.genesis, ctx.genesis) && ed25519Verify(sig, encodeVoucherV1(voucher), line.sessionKey.publicKey),
    );
    rb.check(`voucher ${i + 1} belongs to the reported cycle`, voucher.issuedAt >= start && voucher.issuedAt < end);
    proven += voucher.ackedCumulative;
  });
  rb.fact('tab', params.tabId);
  rb.fact('cycle', params.cycle);
  rb.fact('proven by the buyer’s own vouchers', ccd(proven));
  rb.fact('tab status after', tab.status);
}

async function verifyKind(ctx: VerifyContext, tx: TxRecord, kind: TxKind, rb: ReportBuilder): Promise<void> {
  const registryName = REGISTRY_ENTRYPOINTS[kind];
  if (registryName !== undefined) {
    const isCis8 = kind === 'registerExternalKey';
    const contract = isCis8 ? TESTNET_CIS8 : TESTNET_CIS8004;
    const call = registryCall(tx, kind);
    if (!rb.check(`calls ${registryName} on <${contract.index},${contract.subindex}>`, call !== undefined) || call === undefined) return;
    if (isCis8) {
      const ev = call.events.map((e) => attempt(rb, 'CIS-8 event decodes', () => decodeCis8Event(e))).find((e) => e?.type === 'ExternalKeyRegistered');
      rb.check('logged ExternalKeyRegistered for the sender', ev?.type === 'ExternalKeyRegistered' && accountAddressToBase58(ev.owner) === tx.sender);
      if (ev?.type === 'ExternalKeyRegistered') rb.fact('key', `${ev.externalKey.namespace} ${toHex(ev.externalKey.publicKey)}`);
      return;
    }
    const events = call.events.map((e) => {
      try {
        return decodeCis8004Event(e);
      } catch {
        return null;
      }
    });
    if (kind === 'registerAgent') {
      const ev = events.find((e) => e?.type === 'Registered');
      if (rb.check('logged Registered to the sender', ev?.type === 'Registered' && accountAddressToBase58(ev.ownerAccount) === tx.sender) && ev?.type === 'Registered') {
        rb.fact('token', ev.tokenId);
        rb.fact('badge', agentBadge(ev.tokenId));
      }
    } else if (kind === 'setAgentWallet') {
      const ev = events.find((e) => e?.type === 'AgentWalletSet');
      rb.check('logged AgentWalletSet', ev?.type === 'AgentWalletSet' && ev.newWallet !== null);
      if (ev?.type === 'AgentWalletSet' && ev.newWallet !== null) {
        rb.check('agent wallet differs from the owner (sender)', !bytesEqual(ev.newWallet, accountAddressFromBase58(tx.sender)));
        rb.fact('agent wallet', accountAddressToBase58(ev.newWallet));
      }
    } else {
      const ev = events.find((e) => e?.type === 'URIUpdated');
      rb.check('logged URIUpdated', ev?.type === 'URIUpdated');
      if (ev?.type === 'URIUpdated') rb.fact('agent_uri', ev.agentUri);
    }
    return;
  }
  if ((BUREAU_KINDS as readonly string[]).includes(kind)) {
    if (!rb.check(`calls tab_bureau.${kind} on this bureau`, bureauCall(ctx, tx, kind) !== undefined)) return;
    const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx)) ?? [];
    if (kind === 'settleTab') rb.child(await verifySettlement(ctx, tx.hash));
    if (kind === 'openLine') {
      const opened = events.find((e) => e.type === 'LineOpened');
      if (rb.check('logged LineOpened', opened?.type === 'LineOpened') && opened?.type === 'LineOpened') rb.child(await verifyLine(ctx, opened.lineId, tx.hash));
    }
    if (kind === 'openTab') {
      const opened = events.find((e) => e.type === 'TabOpened');
      if (rb.check('logged TabOpened', opened?.type === 'TabOpened') && opened?.type === 'TabOpened') rb.child(await verifyTab(ctx, opened.tabId, tx.hash));
    }
    if (kind === 'registerSeller') rb.check('logged SellerRegistered', events.some((e) => e.type === 'SellerRegistered'));
    if (kind === 'reportDefault') await verifyDefault(ctx, tx, rb);
    return;
  }
  if (kind === 'anchorVRA' || kind === 'anchorVAA') {
    const data = tx.registeredData;
    rb.check('is a RegisterData', tx.type === 'registerData' && data !== null, tx.type);
    rb.check('sent by the verifier’s anchor account', tx.sender === ctx.anchorAccount, tx.sender);
    if (data !== null) {
      const decoded = attempt(rb, `${kind === 'anchorVRA' ? 'CCDVRA' : 'CCDVAA'} payload decodes`, () =>
        kind === 'anchorVRA' ? VerificationRequestV1.decodeAnchor(data) : VerificationAuditRecordV1.decodeAnchor(data),
      );
      if (decoded !== null) rb.fact('anchor hash', toHex(decoded.hash));
    }
    return;
  }
  if (kind === 'exactPayment') {
    rb.check('is a CCD transfer', tx.accountTransfer !== null, tx.type);
    if (tx.accountTransfer !== null) rb.fact('paid', `${ccd(tx.accountTransfer.amount)} → ${tx.accountTransfer.to}`);
    return;
  }
  if (kind === 'deployModule' || kind === 'initContract') rb.check(`is a ${kind}`, tx.type === kind, tx.type);
}

/** Verifies one transaction; `entry` (from a bundle) fixes the expected kind and values. */
export async function verifyTx(ctx: VerifyContext, hash: string, entry?: Pick<BundleTx, 'kind' | 'expect' | 'label'>): Promise<Report> {
  const rb = new ReportBuilder(`tx ${hash}${entry?.label === undefined ? '' : ` (${entry.label})`}`);
  const tx = await finalizedTx(ctx, hash, rb);
  if (tx === null) return rb.build();
  const kind = entry?.kind ?? inferKind(tx);
  rb.fact('kind', kind);
  rb.fact('type', tx.type);
  rb.fact('block', `${tx.blockHeight} (${tx.blockHash})`);
  rb.fact('time', new Date(Number(tx.blockTime)).toISOString());
  rb.fact('sender', tx.sender);
  rb.fact('sponsor', tx.sponsor);
  rb.fact('fee', ccd(tx.costMicroCcd));
  tx.calls.forEach((c, i) => rb.fact(`call ${i + 1}`, `${c.receiveName} on <${c.contract.index},${c.contract.subindex}>${c.amount > 0n ? ` with ${ccd(c.amount)}` : ''}`));
  tx.transfers.forEach((t, i) => rb.fact(`transfer ${i + 1}`, `${ccd(t.amount)} from <${t.from.index},${t.from.subindex}> to ${t.to}`));
  [...tx.calls, ...tx.interruptedEvents]
    .flatMap((c) => c.events.map((e) => describeEvent(ctx, c.contract, e)))
    .forEach((e, i) => rb.fact(`event ${i + 1}`, e));
  await verifyKind(ctx, tx, kind, rb);
  const expect = entry?.expect;
  if (expect?.sender !== undefined) rb.check('sent by the expected account', tx.sender === expect.sender, tx.sender);
  if (expect?.amountMicroCcd !== undefined) {
    const amount = movedAmount(ctx, tx, kind);
    rb.check('moved the expected amount', amount !== null && amount.toString() === expect.amountMicroCcd, amount === null ? `no ${kind} call` : ccd(amount));
  }
  if (expect?.tabId !== undefined || expect?.lineId !== undefined) {
    const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx)) ?? [];
    const ids = events.flatMap((e) => ('tabId' in e ? [`tab:${e.tabId}`] : []).concat('lineId' in e ? [`line:${e.lineId}`] : []));
    if (expect.tabId !== undefined) rb.check('names the expected tab', ids.includes(`tab:${expect.tabId}`));
    if (expect.lineId !== undefined) rb.check('names the expected line', ids.includes(`line:${expect.lineId}`));
  }
  return rb.build();
}
