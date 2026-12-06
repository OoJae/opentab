/**
 * The EVM line run's pure parts (evm-line.ts): its command line, the EVM-CI key and its line's
 * terms, whether the bureau runs a module that accepts EVM buyer keys, the state of the key's CIS-8
 * binding, which line a run reuses, the openLine messages of an EVM line, the buyer signatures an
 * on-chain parameter carries (checked in the EVM key's scheme), what a dry run reports, and the
 * state a run keeps between runs. Nothing here reads the chain, a key or the network; tests feed it
 * values.
 *
 * The scenario (spec draft 0.8 §1.2, §2.0): CI_OWNER binds EVM-CI, a keyd secp256k1 buyer key, in
 * CIS-8 as `eip155:84532` / `secp256k1-compressed` with an `ethereum-personal-sign` proof; a CI line
 * of agent 1307 pins it; a tab with CI seller 1 is agreed (EIP-191 by EVM-CI, ed25519 by the
 * seller), paid for three calls with EVM vouchers and settled with an EVM close and the seller's
 * ack; a second tab is left unpaid for a cycle, seller 1 reports it with the buyer's EVM-signed
 * vouchers, and the run cures it. Seller keys, CloseAckV1, ReportV1 and the CI attestor stay
 * ed25519.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  acceptSigningBytes,
  accountAddressFromBase58,
  accountAddressToBase58,
  type AgentView,
  type AnyHandshakeHello,
  BASE_SEPOLIA_CAIP2,
  bytesEqual,
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  type ConsentAttestationV1,
  decodeOpenTabParams,
  decodeReportDefaultParams,
  decodeSettleTabParams,
  decodeVoucherV1,
  ed25519Verify,
  encodeExternalKeyId,
  externalKeyIdEqual,
  type ExternalKeyId,
  fromHex,
  type HandshakeAccept,
  KEY_TYPE_SECP256K1_COMPRESSED,
  type LineTermsV1,
  type LineView,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  type Registration,
  secp256k1KeyId,
  sessionKeyHash,
  sessionKeyScheme,
  statementsHash,
  type TabAgreementV1,
  TabAgreementV1Codec,
  termsHash,
  testnetGenesis,
  toHex,
  verifyHello,
  verifySessionSignature,
  VoucherV1Codec,
} from '@opentab/codec';
import type { ReceiptLog } from '@useopentab/cli/bundle';
import { z } from 'zod';
import { ACCOUNTS, BUREAU, BUYER, CCD, type LineTerms } from '../config.js';
import { lineUsableFor } from '../setup.js';

export const USAGE = 'usage: evm-line.ts [--execute]   (without --execute: a dry run that reads the chain only, and signs and sends nothing on chain)';

export interface EvmLineArgs {
  readonly execute: boolean;
}

/** The parsed arguments, or null when they are not valid (no positionals, no other flag). */
export function parseEvmLineArgs(argv: readonly string[]): EvmLineArgs | null {
  try {
    const { values } = parseArgs({ args: [...argv], options: { execute: { type: 'boolean', default: false } }, strict: true, allowPositionals: false });
    return { execute: values.execute === true };
  } catch {
    return null;
  }
}

/**
 * EVM-CI: the line's buyer session key, a keyd secp256k1 key with the buyer role, bound in CIS-8 by
 * CI_OWNER (the owner of agent 1307). Its key file lives in a keyd key directory of its own
 * (`GP_EVM_KEY_DIR`), so the golden path's keyd never loads it.
 */
export const EVM_CI = {
  keyName: 'evm-ci',
  namespace: BASE_SEPOLIA_CAIP2,
  keyType: KEY_TYPE_SECP256K1_COMPRESSED,
  proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  owner: 'CI_OWNER',
} as const;

/**
 * The EVM line's terms: room for the run's two 1 CCD tabs with CI seller 1, far below CI_OWNER's
 * T0 cap beside line 0. Valid 30 days; a run reuses it while 6 hours remain, else opens another.
 */
export const EVM_LINE_TERMS: LineTerms = {
  lineLimit: 5n * CCD,
  perSellerMax: 5n * CCD,
  maxCycleMs: 86_400_000n,
  validForMs: 30n * 86_400_000n,
  minRemainingMs: 6n * 3_600_000n,
};

/** Tab E: three paid calls with EVM vouchers, settled in cycle 0 (one-hour cycle) with an EVM close and seller 1's ack. */
export const EVM_TAB = { limit: 1n * CCD, cycleMs: 3_600_000n, maxLanes: 2, calls: 3 } as const;
/** Tab F: calls in cycle 0 of a one-minute cycle, never paid; seller 1 reports it, then the run cures it. */
export const EVM_DEFAULT_TAB = { limit: 1n * CCD, cycleMs: 60_000n, maxLanes: 1, calls: 3 } as const;

/** The CI seller whose tabs the run opens (its gate reports the default). */
export const EVM_SELLER = 'ci-seller-1';

/** `ab406c91…`: the short form of a module reference or hash in notes. */
export const short = (hex: string): string => `${hex.slice(0, 8)}…`;

// ---------------------------------------------------------------------------------------------
// The bureau's module

export interface ModuleFacts {
  /** The module the bureau instance runs now (`getInstanceInfo(..).sourceModule`). */
  readonly live: string;
  /** The module that accepts EVM buyer keys: `module.moduleRef` of docs/deployments/verifiable-build-v2.json. */
  readonly evmModule: string;
  /** The module docs/deployments/testnet.json records for the instance now (`moduleRef`), null when it names none. */
  readonly recorded: string | null;
}

export interface ModuleReadiness {
  readonly ready: boolean;
  /** Why a run cannot go ahead, or null. */
  readonly blocker: string | null;
  /** What the run found, for the dry run's notes. */
  readonly note: string;
}

/**
 * Whether the bureau runs the module that accepts EVM buyer keys, and whether the deployment record
 * says so too: `verify demo` checks each bureau transaction's block against the module
 * docs/deployments/testnet.json lists for it, so a run before that record names the upgrade would
 * write a record that does not verify.
 */
export function moduleReadiness(f: ModuleFacts): ModuleReadiness {
  const live = f.live.toLowerCase();
  const evm = f.evmModule.toLowerCase();
  const recorded = f.recorded?.toLowerCase() ?? null;
  const bureau = `<${BUREAU.index},${BUREAU.subindex}>`;
  if (live !== evm) {
    const blocker = `the bureau ${bureau} runs ${short(live)}, which refuses EVM keys; run after the upgrade to ${short(evm)} (docs/deployments/verifiable-build-v2.json)`;
    return { ready: false, blocker, note: blocker };
  }
  if (recorded !== live) {
    const blocker =
      `the bureau ${bureau} runs the EVM module ${short(evm)}, but docs/deployments/testnet.json records ${recorded === null ? 'no module' : short(recorded)}: ` +
      'record the upgrade first (scripts/testnet/upgrade-bureau.ts), since verify demo checks each block against that record';
    return { ready: false, blocker, note: blocker };
  }
  return { ready: true, blocker: null, note: `the bureau ${bureau} runs ${short(evm)}, the EVM module of verifiable-build-v2.json, as testnet.json records` };
}

// ---------------------------------------------------------------------------------------------
// The key and its CIS-8 binding

/** EVM-CI's key id from its 33-byte compressed public key. */
export function evmKeyId(publicKey: Uint8Array | string): ExternalKeyId {
  return secp256k1KeyId(typeof publicKey === 'string' ? fromHex(publicKey, 33) : publicKey, EVM_CI.namespace);
}

/** Whether `id` is an EVM buyer session key in EVM-CI's namespace. */
export function isEvmCiKeyId(id: ExternalKeyId): boolean {
  return sessionKeyScheme(id) === 'secp256k1' && id.namespace === EVM_CI.namespace;
}

export type Binding =
  /** Not registered in CIS-8: a run binds it. */
  | { readonly kind: 'unbound' }
  /** Active, owned by CI_OWNER, under exactly this key id: a run reuses it. */
  | { readonly kind: 'bound' }
  /** Registered to another account: no run can use the key. */
  | { readonly kind: 'taken'; readonly owner: string }
  | { readonly kind: 'revoked' }
  /** CIS-8 answered with a registration under another form of the key (spec §1.2: never trusted). */
  | { readonly kind: 'other-form' };

/** The state of EVM-CI's CIS-8 binding, from `ownerOfKey(keyId)` as stored. */
export function bindingOf(reg: Registration | null, keyId: ExternalKeyId, owner: string = ACCOUNTS.CI_OWNER): Binding {
  if (reg === null) return { kind: 'unbound' };
  if (!externalKeyIdEqual(reg.externalKey, keyId)) return { kind: 'other-form' };
  if (reg.status !== 'Active') return { kind: 'revoked' };
  const holder = accountAddressToBase58(reg.owner);
  if (holder !== owner) return { kind: 'taken', owner: holder };
  return { kind: 'bound' };
}

/** What a run does about the binding, or why it cannot (null problem: it can go ahead). */
export function bindingStep(b: Binding): { readonly action: 'reuse' | 'bind' | null; readonly problem: string | null } {
  switch (b.kind) {
    case 'bound':
      return { action: 'reuse', problem: null };
    case 'unbound':
      return { action: 'bind', problem: null };
    case 'taken':
      return { action: null, problem: `EVM-CI is bound in CIS-8 to ${b.owner}, not CI_OWNER: make a new key (another GP_EVM_KEY_DIR)` };
    case 'revoked':
      return { action: null, problem: 'EVM-CI is revoked in CIS-8: make a new key (another GP_EVM_KEY_DIR)' };
    case 'other-form':
      return { action: null, problem: 'CIS-8 holds EVM-CI under another form of the key; the run never trusts that' };
  }
}

// ---------------------------------------------------------------------------------------------
// The EVM line

/** The line spec of agent 1307's EVM line (owner CI_OWNER, EVM-CI, {@link EVM_LINE_TERMS}). */
export const evmLineSpec = (keyId: ExternalKeyId) => ({ buyerToken: BUYER.token, owner: 'CI_OWNER' as const, sessionPublicKey: toHex(keyId.publicKey), terms: EVM_LINE_TERMS });

/** Whether `line` is a CI line of agent 1307 and CI_OWNER that pins `keyId` exactly (any status, any terms). */
export function isEvmLineOf(line: LineView | null, keyId: ExternalKeyId): line is LineView {
  return line !== null && line.ci && line.buyerToken === BUYER.token && accountAddressToBase58(line.owner) === BUYER.owner && externalKeyIdEqual(line.sessionKey, keyId);
}

/** Whether `line` is a usable EVM line for `keyId`: Active, CI, the run's terms, the exact key id, and time to spare. */
export function evmLineUsable(line: LineView | null, keyId: ExternalKeyId, nowMs: bigint, marginMs: bigint = EVM_LINE_TERMS.minRemainingMs): line is LineView {
  return isEvmLineOf(line, keyId) && lineUsableFor(line, evmLineSpec(keyId), nowMs, marginMs);
}

/** The EVM lines of agent 1307 and CI_OWNER among `lines` (any EVM key of EVM-CI's namespace), newest first. */
export function evmLinesAmong(lines: readonly { readonly lineId: bigint; readonly line: LineView }[]): { lineId: bigint; line: LineView }[] {
  return lines
    .filter((l) => l.line.ci && l.line.buyerToken === BUYER.token && accountAddressToBase58(l.line.owner) === BUYER.owner && isEvmCiKeyId(l.line.sessionKey))
    .map((l) => ({ lineId: l.lineId, line: l.line }))
    .sort((a, b) => (a.lineId < b.lineId ? 1 : a.lineId > b.lineId ? -1 : 0));
}

export interface LinePlan {
  /** The line a run reuses, or null when it opens one. */
  readonly reuse: bigint | null;
  /** Active EVM lines of the key a run closes once the new line is open (no open tab, not usable). */
  readonly closeAfterOpen: readonly bigint[];
  /** Why a run cannot go ahead, or null. */
  readonly problem: string | null;
}

/**
 * Which EVM line a run uses: the newest usable one of `keyId`, else a new one. An EVM line of the
 * key that is not usable any more and has no open tab is closed after the new one opens (its limit
 * stays reserved under CI_OWNER until then); one with open tabs stops the run, since only the line
 * a run uses gets its earlier tabs cleaned up.
 */
export function linePlan(lines: readonly { readonly lineId: bigint; readonly line: LineView }[], keyId: ExternalKeyId, nowMs: bigint): LinePlan {
  const mine = evmLinesAmong(lines).filter((l) => isEvmLineOf(l.line, keyId));
  const usable = mine.find((l) => evmLineUsable(l.line, keyId, nowMs));
  if (usable !== undefined) return { reuse: usable.lineId, closeAfterOpen: [], problem: null };
  const stale = mine.filter((l) => l.line.status === 'Active');
  const busy = stale.find((l) => l.line.openTabs.length > 0);
  if (busy !== undefined) {
    return {
      reuse: null,
      closeAfterOpen: [],
      problem: `EVM line ${busy.lineId} is not usable any more (valid until ${new Date(Number(busy.line.validUntil)).toISOString()}) and still has open tabs ${busy.line.openTabs.join(',')}: close them first`,
    };
  }
  return { reuse: null, closeAfterOpen: stale.map((l) => l.lineId), problem: null };
}

/**
 * The LineTermsV1 and the CI ConsentAttestationV1 of a new EVM line: as the golden path's CI line
 * (setup.ts `lineMessagesFor`), with `session_key_hash` = H(serialize(EVM-CI's key id)). No identity
 * proof is anchored for a CI line.
 */
export function evmLineMessages(keyId: ExternalKeyId, nowMs: bigint, nonce: bigint, terms: LineTerms = EVM_LINE_TERMS): { terms: LineTermsV1; attestation: ConsentAttestationV1 } {
  const genesis = testnetGenesis();
  const owner = accountAddressFromBase58(BUYER.owner);
  const lineTerms: LineTermsV1 = {
    genesis,
    bureau: BUREAU,
    buyerToken: BUYER.token,
    owner,
    sessionKeyHash: sessionKeyHash(keyId),
    lineLimit: terms.lineLimit,
    perSellerMax: terms.perSellerMax,
    maxCycleMs: terms.maxCycleMs,
    validUntil: nowMs + terms.validForMs,
    nonce,
    expiry: nowMs + 15n * 60_000n,
  };
  const zero = new Uint8Array(32);
  const attestation: ConsentAttestationV1 = {
    genesis,
    bureau: BUREAU,
    owner,
    termsHash: termsHash(lineTerms),
    vraTx: zero,
    vaaTx: zero,
    statementsHash: statementsHash([]),
    tier: 0,
    subjectKey: zero,
    validUntil: nowMs + 15n * 60_000n,
  };
  return { terms: lineTerms, attestation };
}

/**
 * Why the bureau would refuse openLine for CI_OWNER now, or null: an owner with an open default is
 * flagged (`Flagged`), and every credential of the owner must outlast the new line (`PolicyValidity`).
 */
export function openLineProblem(o: { readonly flagged: boolean; readonly expiries: readonly bigint[]; readonly validUntil: bigint }): string | null {
  const day = (ms: bigint): string => new Date(Number(ms)).toISOString().slice(0, 10);
  if (o.flagged) return 'CI_OWNER has an open default and is flagged, so the bureau would refuse openLine (Flagged): cure it first (e2e/testnet/README.md)';
  if (o.expiries.length === 0) return 'CI_OWNER has no credential on chain; the bureau would refuse openLine';
  const first = o.expiries.reduce((m, e) => (e < m ? e : m));
  if (first <= o.validUntil) return `a credential of CI_OWNER expires ${day(first)}, before the new EVM line would (${day(o.validUntil)}); the bureau would refuse openLine (PolicyValidity)`;
  return null;
}

/**
 * Why CI_OWNER's open defaults stop a run, or null. The Defaulted tabs of the EVM line a run reuses
 * are cured by its cleanup step. Any other open default (one left on line 0, say) stays open through
 * the run: tab F's report would renew CI_OWNER's flag, and tab F's cure would leave the flag on while
 * that default is open, so seller 1 would refuse the handshakes of all CI_OWNER's lines
 * (owner_defaulted) until the flag runs out.
 */
export function ownerDefaultsProblem(o: { readonly openDefaults: number; readonly onEvmLine: number }): string | null {
  const outside = o.openDefaults - o.onEvmLine;
  if (outside <= 0) return null;
  const one = outside === 1;
  return (
    `CI_OWNER has ${outside} open default${one ? '' : 's'} outside the EVM line: tab F's report would flag CI_OWNER again, and its cure would ` +
    `leave the flag on while ${one ? 'that default stays' : 'those stay'} open, so seller 1 would refuse the handshakes of all CI_OWNER's lines ` +
    `(owner_defaulted); cure ${one ? 'it' : 'them'} first (the golden path's cleanup step cures line 0's, e2e/testnet/README.md)`
  );
}

// ---------------------------------------------------------------------------------------------
// Buyer signatures on chain, in the EVM key's scheme

/**
 * The problems with the signatures of an openTab parameter: the agreement signed by the line's EVM
 * key (EIP-191, 64 bytes) and by the seller's ed25519 key. Empty when both hold.
 */
export function openTabSignatureProblems(parameter: Uint8Array, keyId: ExternalKeyId, sellerKey: Uint8Array): string[] {
  const p = decodeOpenTabParams(parameter);
  const out: string[] = [];
  if (p.buyerSig.length !== 64 || !TabAgreementV1Codec.verifySession(p.agreement, p.buyerSig, keyId)) out.push('the agreement is not signed EIP-191 by the line’s EVM key');
  if (!TabAgreementV1Codec.verify(p.agreement, p.sellerSig, sellerKey, { strict: true })) out.push('the agreement is not signed by the seller’s key');
  return out;
}

/** The problems with a settleTab parameter: the close signed by the line's EVM key, and its ack (when any) by the seller's key. */
export function settleSignatureProblems(parameter: Uint8Array, keyId: ExternalKeyId, sellerKey: Uint8Array): string[] {
  const p = decodeSettleTabParams(parameter);
  const out: string[] = [];
  if (p.buyerSig.length !== 64 || !CloseVoucherV1Codec.verifySession(p.close, p.buyerSig, keyId)) out.push('the close is not signed EIP-191 by the line’s EVM key');
  if (p.ackSig !== null && !CloseAckV1Codec.verify(closeAckFor(p.close), p.ackSig, sellerKey, { strict: true })) out.push('the close ack is not signed by the seller’s key');
  return out;
}

/** The problems with a reportDefault parameter's vouchers: each must be signed EIP-191 by the line's EVM key. */
export function reportSignatureProblems(parameter: Uint8Array, keyId: ExternalKeyId): { readonly vouchers: number; readonly problems: string[] } {
  const p = decodeReportDefaultParams(parameter);
  const problems = p.vouchers
    .map((v, i) => (v.sig.length === 64 && VoucherV1Codec.verifySession(v.voucher, v.sig, keyId) ? null : `voucher ${i} (lane ${v.voucher.lane}, seq ${v.voucher.seq}) is not signed EIP-191 by the line’s EVM key`))
    .filter((x): x is string => x !== null);
  if (p.vouchers.length === 0) problems.push('the report carries no voucher');
  return { vouchers: p.vouchers.length, problems };
}

/** The call of `tab_bureau.<entrypoint>` in a finalized transaction (the outermost when several), or null. */
export function bureauParameter(tx: { readonly calls: readonly { readonly contract: { index: bigint; subindex: bigint }; readonly receiveName: string; readonly parameter: Uint8Array }[] }, entrypoint: string): Uint8Array | null {
  const call = tx.calls.findLast((c) => c.contract.index === BUREAU.index && c.contract.subindex === BUREAU.subindex && c.receiveName === `tab_bureau.${entrypoint}`);
  return call?.parameter ?? null;
}

/**
 * The problems with a receipt log of the EVM line: it must name EVM-CI's whole key id
 * (`buyerKeyId`, which the log format requires for a 33-byte key), and every voucher must be signed
 * EIP-191 by it. The verify kit's offline rules check the rest (the receipts, the chain of lanes).
 */
export function receiptLogEvmProblems(log: ReceiptLog, keyId: ExternalKeyId): string[] {
  const out: string[] = [];
  if (log.buyerKey !== toHex(keyId.publicKey)) out.push('the receipt log names another buyer key');
  if (log.buyerKeyId !== toHex(encodeExternalKeyId(keyId))) out.push('the receipt log does not name EVM-CI’s whole key id (buyerKeyId)');
  for (const [i, c] of log.calls.entries()) {
    const sig = fromHex(c.voucherSig);
    if (sig.length !== 64 || !verifySessionSignature(keyId, sig, fromHex(c.voucher))) out.push(`call ${i}: the voucher is not signed EIP-191 by EVM-CI`);
  }
  return out;
}

/** The `issued_at` of each voucher in a receipt log, in log order. */
export function voucherTimesOf(log: ReceiptLog): bigint[] {
  return log.calls.map((c) => decodeVoucherV1(fromHex(c.voucher)).issuedAt);
}

/** The parts of a handshake the checks read (@opentab/handshake `HandshakeOutcome`). */
export interface HandshakeParts {
  readonly hello: AnyHandshakeHello;
  readonly helloSig: Uint8Array;
  readonly accept: HandshakeAccept;
  readonly acceptSig: Uint8Array;
  readonly agreement: TabAgreementV1;
  readonly openTab: { readonly buyerSig: Uint8Array; readonly sellerSig: Uint8Array };
  readonly handshakeHash: Uint8Array;
}

/**
 * The problems with a handshake on the EVM line: the hello names EVM-CI by `iss.sessionKeyId` and
 * is signed EIP-191 by it, the accept by the seller's key, the agreement by both (each in its key's
 * scheme), and the agreement binds the transcript.
 */
export function handshakeProblems(h: HandshakeParts, keyId: ExternalKeyId, sellerKey: Uint8Array): string[] {
  const out: string[] = [];
  if (!verifyHello(h.hello, h.helloSig, keyId)) out.push('the hello does not name EVM-CI by iss.sessionKeyId, or is not signed EIP-191 by it');
  if (!ed25519Verify(h.acceptSig, acceptSigningBytes(h.accept), sellerKey, { strict: true })) out.push('the accept is not signed by the seller’s key');
  if (!TabAgreementV1Codec.verifySession(h.agreement, h.openTab.buyerSig, keyId)) out.push('the agreement is not signed EIP-191 by EVM-CI');
  if (!TabAgreementV1Codec.verify(h.agreement, h.openTab.sellerSig, sellerKey, { strict: true })) out.push('the agreement is not signed by the seller’s key');
  if (!bytesEqual(h.agreement.handshakeHash, h.handshakeHash)) out.push('the agreement does not bind the handshake transcript');
  return out;
}

/** Why agent 1307 cannot be the EVM line's buyer, or null: Active, owned by CI_OWNER, agentWallet CI_WALLET. */
export function buyerAgentProblem(agent: AgentView | null): string | null {
  if (agent === null || agent.status !== 'Active') return `agent ${BUYER.token} is not Active`;
  if (accountAddressToBase58(agent.ownerAccount) !== BUYER.owner) return `agent ${BUYER.token} is not owned by CI_OWNER`;
  if (agent.agentWallet === null || accountAddressToBase58(agent.agentWallet) !== BUYER.wallet) return `agent ${BUYER.token}'s agentWallet is not CI_WALLET`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// The dry run's report

export interface KeyFacts {
  /** The key file's path (never opened by a dry run). */
  readonly file: string;
  readonly exists: boolean;
  /** EVM-CI's key id when a run recorded it (the state file) or a line on chain pins it; null when unknown. */
  readonly keyId: ExternalKeyId | null;
  /** Where the key id came from. */
  readonly source: 'state' | 'line' | null;
}

/** Everything the dry run read, for {@link evmReadiness}. */
export interface EvmSurvey {
  readonly ci: boolean;
  readonly buyerProblem: string | null;
  readonly sellerProblem: string | null;
  readonly module: ModuleReadiness;
  readonly key: KeyFacts;
  /** null when the key id is not known. */
  readonly binding: Binding | null;
  /** null when the key id is not known. */
  readonly line: LinePlan | null;
  /** Why the bureau would refuse the openLine a run would send ({@link openLineProblem}); null when none, or when a run reuses a line. */
  readonly openLine: string | null;
  /** Why CI_OWNER's open defaults stop a run ({@link ownerDefaultsProblem}), or null. */
  readonly ownerDefaults: string | null;
  /** Each file a run reads by path (key files and keyd key directories), with whether it exists. */
  readonly files: readonly { readonly what: string; readonly file: string; readonly exists: boolean; readonly needed: boolean }[];
  readonly balances: readonly { readonly name: string; readonly balance: bigint; readonly min: bigint; readonly forWhat: string }[];
  /** The local signing check with a throwaway key: what it checked, and what failed. */
  readonly signing: { readonly checked: readonly string[]; readonly problems: readonly string[] };
  /** CIS-8's answer to a dry run of registerExternalKey with the throwaway key's proof. */
  readonly cis8DryRun: { readonly ok: true; readonly usedEnergy: bigint } | { readonly ok: false; readonly reason: string };
}

const ccdText = (micro: bigint): string => `${micro / CCD}.${(micro % CCD).toString().padStart(6, '0')}`;

/** What would stop an `--execute` run (blockers) and what it would do (notes). */
export function evmReadiness(s: EvmSurvey): { readonly blockers: string[]; readonly notes: string[] } {
  const blockers: string[] = [];
  const notes: string[] = [];
  if (s.ci) blockers.push('the EVM line runs locally only: CI holds no CI_OWNER key and never binds a key or opens a line');
  if (s.buyerProblem !== null) blockers.push(s.buyerProblem);
  else notes.push(`agent ${BUYER.token} is Active, owned by CI_OWNER, with agentWallet CI_WALLET`);
  if (s.sellerProblem !== null) blockers.push(`${EVM_SELLER}: ${s.sellerProblem}`);
  else notes.push(`${EVM_SELLER} is registered with the bureau as recorded`);
  if (s.module.blocker !== null) blockers.push(s.module.blocker);
  else notes.push(s.module.note);

  const k = s.key;
  const keyText = k.keyId === null ? null : `${k.keyId.namespace} / ${k.keyId.keyType} ${short(toHex(k.keyId.publicKey))}`;
  if (!k.exists && k.keyId === null) notes.push(`EVM-CI: no keyd key at ${k.file}; --execute would create it (keyd secp256k1 buyer key, ${EVM_CI.namespace})`);
  else if (!k.exists) blockers.push(`EVM-CI: ${keyText} is known (${k.source === 'line' ? 'a line pins it' : 'the run state records it'}) but its key file ${k.file} is missing`);
  else if (k.keyId === null) notes.push(`EVM-CI: keyd key file ${k.file} exists (not opened by the dry run); its public key is not recorded yet, so --execute reads it and checks the binding then`);
  else notes.push(`EVM-CI: keyd key ${k.file} exists (not opened), ${keyText} (from ${k.source === 'line' ? 'its line on chain' : 'the run state'})`);

  if (s.binding !== null) {
    const step = bindingStep(s.binding);
    if (step.problem !== null) blockers.push(step.problem);
    else if (step.action === 'reuse') notes.push('CIS-8: EVM-CI is bound Active to CI_OWNER; a run reuses the binding');
    else notes.push(`CIS-8: EVM-CI is not bound; --execute would bind it from CI_OWNER (an ${EVM_CI.proofScheme} proof, signed with the key file as opentab-keyd cis8-proof does)`);
  } else if (k.keyId === null) notes.push(`CIS-8: --execute would bind the new key from CI_OWNER (${EVM_CI.proofScheme})`);

  if (s.line !== null) {
    if (s.line.problem !== null) blockers.push(s.line.problem);
    else if (s.line.reuse !== null) notes.push(`EVM line ${s.line.reuse} would be reused`);
    else {
      notes.push(
        `no usable EVM line; --execute would open one from CI_OWNER, attested by the CI attestor (${ccdText(EVM_LINE_TERMS.lineLimit)} CCD, valid ${EVM_LINE_TERMS.validForMs / 86_400_000n} days)` +
          (s.line.closeAfterOpen.length === 0 ? '' : `, then close the stale EVM lines ${s.line.closeAfterOpen.join(', ')}`),
      );
    }
  } else notes.push('EVM line: --execute would open one for the new key');
  if (s.openLine !== null) blockers.push(s.openLine);
  if (s.ownerDefaults !== null) blockers.push(s.ownerDefaults);

  for (const f of s.files) {
    if (!f.needed) continue;
    if (f.exists) notes.push(`${f.what}: ${f.file} exists (not opened)`);
    else blockers.push(`${f.what}: ${f.file} is missing`);
  }
  for (const b of s.balances) {
    const text = `${b.name} holds ${ccdText(b.balance)} CCD (${b.forWhat}; at least ${ccdText(b.min)} CCD)`;
    if (b.balance < b.min) blockers.push(text);
    else notes.push(text);
  }
  if (s.signing.problems.length > 0) blockers.push(...s.signing.problems.map((p) => `local signing: ${p}`));
  else notes.push(`local signing with a throwaway EVM key: ${s.signing.checked.join('; ')}`);
  if (s.cis8DryRun.ok) notes.push(`CIS-8 accepts an ${EVM_CI.proofScheme} binding: registerExternalKey from CI_OWNER with the throwaway key's proof dry-runs at ${s.cis8DryRun.usedEnergy} NRG`);
  else blockers.push(`CIS-8 refused the dry run of registerExternalKey with the throwaway key's ${EVM_CI.proofScheme} proof: ${s.cis8DryRun.reason}`);
  return { blockers, notes };
}

// ---------------------------------------------------------------------------------------------
// The run's state (public values only), kept in <GP_STATE_DIR>/evm-line/state.json

export const EVM_STATE_FORMAT = 'opentab-evm-line-state/v1';

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const txRef = z.object({ hash: hex32, explorer: z.string().url() }).strict();

export const evmStateSchema = z
  .object({
    format: z.literal(EVM_STATE_FORMAT),
    keyName: z.string().max(64),
    keyId: z.object({ namespace: z.string().regex(/^eip155:[1-9][0-9]{0,31}$/), keyType: z.literal(KEY_TYPE_SECP256K1_COMPRESSED), publicKey: z.string().regex(/^0[23][0-9a-f]{64}$/) }).strict(),
    address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    /** The registerExternalKey that bound it, when this machine's run sent it (null: bound earlier or elsewhere). */
    binding: txRef.nullable(),
    /** The EVM line this machine's run opened. */
    line: z.object({ lineId: z.string().regex(/^(0|[1-9][0-9]{0,19})$/), openLine: txRef, validUntil: z.string().max(64) }).strict().nullable(),
    updatedAt: z.string().max(64),
  })
  .strict();
export type EvmLineState = z.infer<typeof evmStateSchema>;

/** The key id a state records. */
export const keyIdOfState = (s: EvmLineState): ExternalKeyId => secp256k1KeyId(fromHex(s.keyId.publicKey, 33), s.keyId.namespace);

/** Reads the state; null when the file does not exist. */
export async function readEvmState(file: string): Promise<EvmLineState | null> {
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const parsed = evmStateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${file} is not a valid ${EVM_STATE_FORMAT} state: ${parsed.error.issues[0]?.path.join('.') ?? ''} ${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

/** Writes the state (validated) atomically, in a 0700 directory. */
export async function writeEvmState(file: string, state: EvmLineState): Promise<void> {
  const body = `${JSON.stringify(evmStateSchema.parse(state), null, 2)}\n`;
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  await fsp.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(tmp, file);
}

/** `YYYY-MM-DD-evm-line-HHMMSSZ`: the date leads the file name. */
export function evmRunIdFor(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-evm-line-${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

/** Each sender's estimate: a bureau transaction costs about 15 to 50 CCD in fees at testnet rates (README "Duration and cost"). */
export const FEE_ESTIMATE = 50n * CCD;
