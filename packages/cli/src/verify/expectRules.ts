/**
 * The verify kit's rules for one transaction of a bundle entry: the facts every report starts with,
 * the entrypoint each kind calls, the values a bundle can expect of it (sender, amount, tab, line;
 * an on-chain rejection with its code, and for a `Flagged` openLine an owner flagged at the block
 * before; a ladder step or none; a DRP-1 anchor and its root; an exact payment to an agent's registry
 * agentWallet; a setAgentURI's URI, hash and badge) and the order they run in (`verifyTxWith`).
 * `verifyTx` (tx.ts) runs them with every kind check; the web app's /verify page runs the same
 * functions through `opentab/browser`, so it cannot pass an expectation the CLI fails, with one
 * exception: a pinned badge (`expect.badgeValid`) is decided by the context's `badges` port, which
 * each verifier supplies. The CLI recomputes it from the card served now; the page takes its
 * indexer's verdict as of its last check, which can still say valid after the card's host stopped
 * serving it.
 *
 * Browser-safe: @opentab/codec and the verify kit's chain port only (no Node built-in, no
 * @opentab/registry).
 */
import {
  accountAddressToBase58,
  ascii,
  bureauErrorName,
  bytesEqual,
  type ContractAddress,
  contractAddressEqual,
  decodeBureauEvent,
  decodeCis8004Event,
  decodeCis8Event,
  decodeOpenLineParams,
  decodeSettleTabParams,
  isFlagged,
  type StandingKey,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
} from '@opentab/codec';
import type { BundleTx, TxKind } from '../bundle.js';
import { type Report, ReportBuilder } from '../report.js';
import type { ContractCall, TxRecord } from './chain.js';
import { attempt, bureauCall, bureauEvents, ccd, finalizedTx, HASH_RE, lineOf, type PinnedModule, standingOf, tabOf, verifyBureauModule, type VerifyContext } from './common.js';

type Expect = NonNullable<BundleTx['expect']>;

export const REGISTRY_ENTRYPOINTS: Partial<Record<TxKind, string>> = {
  registerAgent: 'CIS-8004.register',
  setAgentWallet: 'CIS-8004.setAgentWallet',
  setAgentURI: 'CIS-8004.setAgentURI',
  registerExternalKey: 'CIS-8.registerExternalKey',
};
export const BUREAU_KINDS: readonly TxKind[] = [
  'registerSeller',
  'openLine',
  'openTab',
  'settleTab',
  'reportDefault',
  'closeTab',
  'closeLine',
  'raiseLimit',
  'pruneExpired',
  'clearFlag',
  'resolveDefault',
];

/** The RegisterData prefix of a DRP-1 pack anchor (services/drp): `"OTDRP1" ‖ root`. */
const DRP_ANCHOR_PREFIX = ascii('OTDRP1');

/** The 32-byte root a DRP-1 anchor payload carries (lowercase hex), or null for any other payload. */
export function drpAnchorRoot(data: Uint8Array | null): string | null {
  if (data === null || data.length !== DRP_ANCHOR_PREFIX.length + 32) return null;
  if (!bytesEqual(data.subarray(0, DRP_ANCHOR_PREFIX.length), DRP_ANCHOR_PREFIX)) return null;
  return toHex(data.subarray(DRP_ANCHOR_PREFIX.length));
}

/** The call into the registry entrypoint of `kind` on its registry, if any (the outermost when several). */
export function registryCall(tx: TxRecord, kind: TxKind): ContractCall | undefined {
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

/** The contract and entrypoint a transaction of `kind` calls, when it is a bureau or registry kind. */
function entrypointOf(ctx: VerifyContext, kind: TxKind): { readonly contract: ContractAddress; readonly receiveName: string } | null {
  if ((BUREAU_KINDS as readonly string[]).includes(kind)) return { contract: ctx.bureau, receiveName: `tab_bureau.${kind}` };
  const name = REGISTRY_ENTRYPOINTS[kind];
  if (name === undefined) return null;
  return { contract: kind === 'registerExternalKey' ? TESTNET_CIS8 : TESTNET_CIS8004, receiveName: name };
}

const codeText = (code: number): string => {
  const name = bureauErrorName(code);
  return `${code}${name === null ? '' : ` (${name})`}`;
};

/**
 * An expected rejection: finalized, failed, rejected by the entrypoint of `kind` with `code`. For an
 * openLine refused `Flagged`, the line owner's standing key (and for T1/T2 the subject key) must
 * have been flagged at the block before. Returns the record for the common checks, or null.
 */
export async function verifyRejected(ctx: VerifyContext, hash: string, kind: TxKind, code: number, rb: ReportBuilder): Promise<TxRecord | null> {
  if (!rb.check('transaction hash is well formed', HASH_RE.test(hash), hash)) return null;
  const found = await ctx.chain.transaction(hash);
  if (!rb.check('transaction is finalized', found.status === 'finalized', found.status) || found.status !== 'finalized') return null;
  const tx = found.tx;
  const want = codeText(code);
  if (!rb.check('transaction was rejected', !tx.ok, tx.ok ? `succeeded in block ${tx.blockHeight}` : (tx.rejectReason ?? 'rejected'))) {
    rb.check(`rejected with code ${want}`, false, 'not rejected');
    return tx;
  }
  const ep = entrypointOf(ctx, kind);
  const call = tx.rejectedCall ?? null;
  let ours = true;
  if (ep !== null) {
    ours = call !== null && contractAddressEqual(call.contract, ep.contract) && call.receiveName === ep.receiveName;
    const where = contractAddressEqual(ep.contract, ctx.bureau) ? 'this bureau' : `<${ep.contract.index},${ep.contract.subindex}>`;
    rb.check(
      `rejected by ${ep.receiveName} on ${where}`,
      ours,
      call === null ? (tx.rejectReason ?? 'no contract rejection') : `${call.receiveName} on <${call.contract.index},${call.contract.subindex}>`,
    );
  }
  rb.check(`rejected with code ${want}`, tx.rejectCode === code, tx.rejectCode === null ? (tx.rejectReason ?? 'no code') : codeText(tx.rejectCode));
  if (tx.rejectCode !== null) rb.fact('reject code', codeText(tx.rejectCode));
  if (kind === 'openLine' && ours && call !== null) {
    const p = attempt(rb, 'openLine parameter decodes', () => decodeOpenLineParams(call.parameter));
    if (p !== null) {
      const owner = accountAddressToBase58(p.terms.owner);
      rb.fact('buyer token', p.terms.buyerToken);
      rb.fact('line owner', owner);
      rb.fact('line limit', ccd(p.terms.lineLimit));
      rb.fact('tier', p.attestation.tier);
      if (bureauErrorName(code) === 'Flagged') {
        const keys: StandingKey[] = [{ kind: 'account', account: p.terms.owner }];
        if (p.attestation.tier > 0) keys.unshift({ kind: 'subject', subjectKey: p.attestation.subjectKey });
        const standings = await Promise.all(keys.map((k) => standingOf(ctx, k, tx.parentBlock)));
        const flagged = standings.some((s) => isFlagged(s, tx.blockTime));
        rb.check(
          'the line owner’s standing key was flagged at the block before',
          flagged,
          standings.map((s) => `open defaults ${s.openDefaults}, flagged until ${new Date(Number(s.flagUntil)).toISOString()}`).join('; '),
        );
      }
    }
  }
  return tx;
}

/** `expect.capStepped`: whether the settlement logged CapStepped for its tab's line, at the standing key's new k. */
export async function verifyCapStep(ctx: VerifyContext, tx: TxRecord, expected: boolean, rb: ReportBuilder): Promise<void> {
  const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx)) ?? [];
  const steps = events.filter((e) => e.type === 'CapStepped');
  if (!expected) {
    rb.check('logged no CapStepped', steps.length === 0, steps.length === 0 ? undefined : `${steps.length} CapStepped`);
    return;
  }
  const call = bureauCall(ctx, tx, 'settleTab');
  const params = call === undefined ? null : attempt(rb, 'settleTab parameter decodes', () => decodeSettleTabParams(call.parameter));
  const tab = params === null ? null : await tabOf(ctx, params.close.tabId, tx.blockHash);
  const step = tab === null ? undefined : steps.find((e) => e.type === 'CapStepped' && e.lineId === tab.lineId);
  if (!rb.check('logged CapStepped for the tab’s line', step?.type === 'CapStepped', steps.length === 0 ? 'none' : `${steps.length} CapStepped`) || step?.type !== 'CapStepped' || tab === null) return;
  rb.fact('cap step', `line ${step.lineId} to k = ${step.k}`);
  const line = await lineOf(ctx, tab.lineId, tx.blockHash);
  if (!rb.check('the tab’s line exists', line !== null) || line === null) return;
  const after = await standingOf(ctx, line.standingKey, tx.blockHash);
  rb.check('CapStepped.k = the standing key’s k after the block', after.k === step.k, `k = ${after.k}`);
}

/**
 * The verifier's anchor account that sends every CCDVRA and CCDVAA (docs/provenance.md, ANCHOR): the
 * account `verify line` and `verify demo` require of a line's identity-proof anchors by default.
 * Here rather than in config.ts so that the browser entry can pin it too.
 */
export const TESTNET_ANCHOR_ACCOUNT = '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo';

/**
 * Every module the testnet bureau `<13064,0>` has run (docs/deployments/testnet.json `moduleRef` and
 * `previousModuleRefs`, docs/deployments/verifiable-build.json), newest first. All three are pinned,
 * so a record of any day still checks; the note says which build each is.
 */
export const TESTNET_BUREAU_MODULES: readonly PinnedModule[] = [
  { ref: '1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0', note: 'the verifiable build with its source link, run since 26 Nov 2026' },
  { ref: '0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229', note: 'the same verifiable build before its source link, run from 20 to 26 Nov 2026' },
  { ref: 'cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d', note: 'a host build with no build info, so not checkable as a verifiable build, run from 18 to 20 Nov 2026' },
];

/**
 * The testnet accounts that may send a DRP-1 (`OTDRP1`) anchor (docs/provenance.md): ANCHOR_DRP,
 * the deployed Bureau's own anchor account, and ANCHOR, which anchored the CI packs of 20 Nov 2026
 * before the Bureau had an account of its own.
 */
export const TESTNET_DRP_ANCHOR_ACCOUNTS: readonly string[] = [
  '3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49',
  '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo',
];

/**
 * A DRP-1 anchor (`anchorDRP`): a RegisterData of exactly `"OTDRP1" ‖ root` from one of
 * `ctx.drpAnchorAccounts` (only `ctx.anchorAccount` when that is absent); reports the root.
 */
export function verifyDrpAnchor(ctx: VerifyContext, tx: TxRecord, rb: ReportBuilder): void {
  const data = tx.registeredData;
  rb.check('is a RegisterData', tx.type === 'registerData' && data !== null, tx.type);
  const accepted = ctx.drpAnchorAccounts ?? [ctx.anchorAccount];
  rb.check('sent by a DRP-1 anchor account', accepted.includes(tx.sender), tx.sender);
  const root = drpAnchorRoot(data);
  rb.check('payload is "OTDRP1" ‖ a 32-byte root', root !== null, data === null ? 'no data' : `${data.length} bytes`);
  if (root !== null) rb.fact('DRP-1 root', root);
}

/** `expect.drpRoot`: the DRP-1 anchor carries exactly this root. */
export function verifyDrpRoot(tx: TxRecord, expected: string, rb: ReportBuilder): void {
  const root = drpAnchorRoot(tx.registeredData);
  rb.check('anchors the expected DRP-1 root', root === expected, root ?? 'no DRP-1 root');
}

/**
 * `expect.payeeAgent`: the transaction is a CCD transfer to an account, and that account is the
 * registry agentWallet of agent `tokenId` at the block before (the state the payment was made in).
 */
export async function verifyPayeeAgent(ctx: VerifyContext, tx: TxRecord, tokenId: bigint, rb: ReportBuilder): Promise<void> {
  const transfer = tx.accountTransfer;
  if (!rb.check('is a CCD transfer to an account', transfer !== null, tx.type) || transfer === null) return;
  const read = ctx.chain.registryAgent?.bind(ctx.chain);
  if (!rb.check(`agent ${tokenId}'s registry wallet can be read`, read !== undefined, 'this verifier reads no CIS-8004 registry') || read === undefined) return;
  const agent = await read(tokenId, tx.parentBlock);
  const wallet = agent?.agentWallet === null || agent === null ? null : accountAddressToBase58(agent.agentWallet);
  rb.fact('payee agent', tokenId);
  rb.fact('its registry agentWallet at the block before', wallet ?? 'none');
  rb.check(`pays agent ${tokenId}'s registry agentWallet`, wallet !== null && wallet === transfer.to, transfer.to);
}

/** The `URIUpdated` a setAgentURI logged on the testnet CIS-8004 registry, if any. */
export function uriUpdatedOf(tx: TxRecord): { tokenId: bigint; agentUri: string | null; metadataHash: string | null } | null {
  for (const e of registryCall(tx, 'setAgentURI')?.events ?? []) {
    try {
      const ev = decodeCis8004Event(e);
      if (ev.type === 'URIUpdated') return { tokenId: ev.tokenId, agentUri: ev.agentUri, metadataHash: ev.metadataHash === null ? null : toHex(ev.metadataHash) };
    } catch {
      // Not an event of the registry's that this kit decodes.
    }
  }
  return null;
}

/** `expect.agentToken`, `agentUri`, `metadataHash`: the URIUpdated names exactly these. */
export function verifyUriPin(tx: TxRecord, expect: Pick<Expect, 'agentToken' | 'agentUri' | 'metadataHash'>, rb: ReportBuilder): void {
  const ev = uriUpdatedOf(tx);
  if (!rb.check('logged URIUpdated on CIS-8004 <12802,0>', ev !== null) || ev === null) return;
  if (expect.agentToken !== undefined) rb.check('pins the expected agent', ev.tokenId.toString() === expect.agentToken, `token ${ev.tokenId}`);
  if (expect.agentUri !== undefined) rb.check('pins the expected agent_uri', ev.agentUri === expect.agentUri, ev.agentUri ?? 'none');
  if (expect.metadataHash !== undefined) rb.check('pins the expected card hash', ev.metadataHash === expect.metadataHash, ev.metadataHash ?? 'none');
}

/**
 * `expect.badgeValid`: the badge this setAgentURI pinned, decided by `ctx.badges` (the CLI recomputes
 * it from the card served at the pinned URI and the agent at the block; the web app asks its indexer).
 */
export async function verifyPinnedBadge(ctx: VerifyContext, tx: TxRecord, expected: boolean, rb: ReportBuilder): Promise<void> {
  const ev = uriUpdatedOf(tx);
  const name = expected ? 'the pinned badge is valid' : 'the pinned badge is not valid';
  if (ev === null || ev.agentUri === null || ev.metadataHash === null) {
    rb.check(name, false, 'the transaction pinned no URI and hash');
    return;
  }
  if (ctx.badges === undefined) {
    rb.check(name, false, 'not checked: this verifier has no badge check (run opentab verify demo)');
    return;
  }
  const verdict = await ctx.badges({ tokenId: ev.tokenId, agentUri: ev.agentUri, metadataHash: ev.metadataHash, txHash: tx.hash, blockHash: tx.blockHash, blockTime: tx.blockTime });
  rb.fact('badge verdict', `${verdict.valid ? 'valid' : 'not valid'} (${verdict.source})`);
  rb.check(name, verdict.valid === expected, verdict.detail);
}

/** Kinds whose own report (verify settlement, line, tab) checks the bureau's module at their block. */
const OWN_REPORT_KINDS: ReadonlySet<TxKind> = new Set(['settleTab', 'openLine', 'openTab']);

/** The checks of a transaction's own kind, run after it is found finalized and succeeded. */
export type KindChecks = (ctx: VerifyContext, tx: TxRecord, kind: TxKind, rb: ReportBuilder) => Promise<void>;

/**
 * One transaction, alone or as a bundle entry (`entry` fixes the kind and the expected values): an
 * expected rejection (`expect.rejectCode`), else finalized and succeeded with `kindChecks` for its
 * kind (`inferKind` names the kind without an entry), a bureau kind's module checked against
 * `ctx.bureauModules` when the context pins them; then `expect.capStepped`, `expect.drpRoot`,
 * `expect.payeeAgent`, the setAgentURI pin (`agentToken`, `agentUri`, `metadataHash`) and
 * `expect.badgeValid`, and the sender, amount, tab and line expectations. `verifyTx` passes every kind check of the
 * verify kit; the web app's /verify page passes the ones it can run in a browser.
 */
export async function verifyTxWith(
  ctx: VerifyContext,
  hash: string,
  entry: Pick<BundleTx, 'kind' | 'expect' | 'label'> | undefined,
  kindChecks: KindChecks,
  inferKind: (tx: TxRecord) => TxKind,
): Promise<Report> {
  // The label is the record's own description, which nothing checks: shown as a claim.
  const rb = new ReportBuilder(`tx ${hash}${entry?.label === undefined || entry.label === '' ? '' : ` (claimed: ${entry.label})`}`);
  const rejectCode = entry?.expect?.rejectCode;
  if (entry !== undefined && rejectCode !== undefined) {
    const tx = await verifyRejected(ctx, hash, entry.kind, rejectCode, rb);
    if (tx === null) return rb.build();
    if (BUREAU_KINDS.includes(entry.kind)) await verifyBureauModule(ctx, tx, rb);
    describeTx(ctx, tx, entry.kind, rb);
    expectations(ctx, tx, entry.kind, entry.expect, rb);
    return rb.build();
  }
  const tx = await finalizedTx(ctx, hash, rb);
  if (tx === null) return rb.build();
  const kind = entry?.kind ?? inferKind(tx);
  // settleTab, openLine and openTab: verifyTx's kind checks add the settlement, line or tab report,
  // which checks the module at the same block.
  if (BUREAU_KINDS.includes(kind) && !OWN_REPORT_KINDS.has(kind)) await verifyBureauModule(ctx, tx, rb);
  describeTx(ctx, tx, kind, rb);
  await kindChecks(ctx, tx, kind, rb);
  const expect = entry?.expect;
  if (expect?.capStepped !== undefined) await verifyCapStep(ctx, tx, expect.capStepped, rb);
  if (expect?.drpRoot !== undefined) verifyDrpRoot(tx, expect.drpRoot, rb);
  if (expect?.payeeAgent !== undefined) await verifyPayeeAgent(ctx, tx, BigInt(expect.payeeAgent), rb);
  if (expect?.agentToken !== undefined || expect?.agentUri !== undefined || expect?.metadataHash !== undefined) verifyUriPin(tx, expect, rb);
  if (expect?.badgeValid !== undefined) await verifyPinnedBadge(ctx, tx, expect.badgeValid, rb);
  expectations(ctx, tx, kind, expect, rb);
  return rb.build();
}

/** The facts every transaction report starts with. */
export function describeTx(ctx: VerifyContext, tx: TxRecord, kind: TxKind, rb: ReportBuilder): void {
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
}

/** The bundle's sender, amount, tab and line expectations. */
export function expectations(ctx: VerifyContext, tx: TxRecord, kind: TxKind, expect: BundleTx['expect'], rb: ReportBuilder): void {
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
}
