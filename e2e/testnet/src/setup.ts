/**
 * Setup of the golden path, idempotent against the chain:
 *
 * - the two CI seller agents (owner CI_SELLER_OWNER, not CI_OWNER, because openTab refuses
 *   `SameOwner`): registered wallet-first through @opentab/onboard (register, setAgentWallet with the
 *   raw 162-byte proof as spike S1 did, the CIS-8 `ccdtab:session-v1` binding of a keyd key, and
 *   registerSeller with the CI policy);
 * - the CI line of agent 1307: openLine from CI_OWNER, attested by the flagged CI attestor through
 *   keyd, so `lineOf(..).ci` is true.
 *
 * Whatever already exists on chain and matches is reused (and reported as reused). CI has no owner
 * keys for setup: there the record must already describe a complete setup, which is re-checked.
 *
 * The optional legs add, the same way: CI seller 3 (a 100 CCD policy, cap step), the CI buyer agents
 * PROBE2 (owner CI_OWNER) and PROBE3 (owner CI_OWNER2), PROBE2's cap line and PROBE3's CI line.
 */
import { randomBytes } from 'node:crypto';
import { Transaction, TransactionHash } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  bytesEqual,
  type ConsentAttestationV1,
  ed25519KeyId,
  encodeCloseLineParams,
  encodeOpenLineParams,
  encodeRegisterSellerParams,
  externalKeyIdEqual,
  formatContractAddress,
  fromHex,
  type LineTermsV1,
  type LineView,
  policyHash,
  type SellerPolicy,
  sessionKeyHash,
  statementsHash,
  termsHash,
  testnetGenesis,
  toHex,
  TESTNET_CIS8004,
} from '@opentab/codec';
import { type AttestorSigner, KeyFileAccountSigner } from '@opentab/keyd';
import {
  createPlan,
  DirCardStore,
  explorerAgentToken,
  FilePlanStore,
  GrpcOnboardChain,
  HostedRegistryMcp,
  KeydSessionKeys,
  KeyFileOwnerSigner,
  KeyFileWalletProver,
  Onboarder,
  type Plan,
  planSummary,
  priceScheduleHash,
  SafeCardFetcher,
  submitUpdate,
} from '@opentab/onboard';
import { HostedRegistry, RegistryReader } from '@opentab/registry';
import type { Chain } from './chain.js';
import {
  type AccountName,
  ACCOUNTS,
  BUREAU,
  BUYER,
  type BuyerAgentDef,
  CAP_PRICES,
  CAP_SELLER_POLICY,
  CI_ATTESTOR,
  LINE_TERMS,
  type LineTerms,
  PRICES,
  SELLER_POLICY,
  SELLER3,
  type SellerDef,
} from './config.js';
import { explorerTx } from './evidence.js';
import { expectThat, log } from './expect.js';
import type { BuyerRecord, LineRecord, SellerRecord } from './record.js';

function sellerPolicyOf(p: typeof SELLER_POLICY | typeof CAP_SELLER_POLICY, prices: Readonly<Record<string, string>>): SellerPolicy {
  return {
    maxTabLimit: p.maxTabLimit,
    minBuyerTier: p.minBuyerTier,
    minBuyerK: p.minBuyerK,
    minCycleMs: p.minCycleMs,
    maxCycleMs: p.maxCycleMs,
    maxNewTabsPerDay: p.maxNewTabsPerDay,
    priceScheduleHash: fromHex(priceScheduleHash(prices), 32),
    admitBadgeInvalid: p.admitBadgeInvalid,
  };
}

/** The registered CI seller policy, with the price schedule hash of the gates' PRICES. */
export function ciSellerPolicy(): SellerPolicy {
  return sellerPolicyOf(SELLER_POLICY, PRICES);
}

/** Seller 3's policy (cap-step leg): tabs up to 100 CCD, priced by CAP_PRICES. */
export function capSellerPolicy(): SellerPolicy {
  return sellerPolicyOf(CAP_SELLER_POLICY, CAP_PRICES);
}

/** The policy a CI seller is registered with. */
export function sellerPolicyFor(def: SellerDef): SellerPolicy {
  return def.slug === SELLER3.slug ? capSellerPolicy() : ciSellerPolicy();
}

/** The price table of a CI seller's gate (its policy's price_schedule_hash is H(JCS(table))). */
export function pricesFor(def: SellerDef): Readonly<Record<string, string>> {
  return def.slug === SELLER3.slug ? CAP_PRICES : PRICES;
}

/** Why a recorded seller is not usable as it stands on chain, or null when it is. */
export async function sellerProblem(chain: Chain, rec: SellerRecord, def: SellerDef): Promise<string | null> {
  const token = BigInt(rec.tokenId);
  const agent = await chain.registry.agentOf(token);
  if (agent === null || agent.status !== 'Active') return `agent ${token} is not Active`;
  if (accountAddressToBase58(agent.ownerAccount) !== ACCOUNTS[def.owner]) return `agent ${token} is not owned by ${def.owner}`;
  if (agent.agentWallet === null || accountAddressToBase58(agent.agentWallet) !== ACCOUNTS[def.wallet]) return `agent ${token}'s wallet is not ${def.wallet}`;
  const keyId = ed25519KeyId(fromHex(rec.sessionKey.publicKey, 32));
  const reg = await chain.registry.ownerOfKey(keyId);
  if (reg === null || reg.status !== 'Active' || accountAddressToBase58(reg.owner) !== ACCOUNTS[def.owner]) return `the session key of ${def.slug} is not bound Active to ${def.owner}`;
  const seller = await chain.sellerOf(token);
  if (seller === null) return `seller ${token} is not registered with the bureau`;
  if (!externalKeyIdEqual(seller.sessionKey, keyId)) return `seller ${token} pins another session key`;
  if (!bytesEqual(seller.wallet, accountAddressFromBase58(ACCOUNTS[def.wallet]))) return `seller ${token}'s snapshot wallet is not ${def.wallet}`;
  if (toHex(policyHash(seller.policy)) !== toHex(policyHash(sellerPolicyFor(def)))) return `seller ${token} is registered with another policy`;
  return null;
}

/** Why a recorded CI buyer agent is not usable as it stands on chain, or null when it is. */
export async function buyerProblem(chain: Chain, rec: BuyerRecord, def: BuyerAgentDef): Promise<string | null> {
  const token = BigInt(rec.tokenId);
  const agent = await chain.registry.agentOf(token);
  if (agent === null || agent.status !== 'Active') return `agent ${token} is not Active`;
  if (accountAddressToBase58(agent.ownerAccount) !== ACCOUNTS[def.owner]) return `agent ${token} is not owned by ${def.owner}`;
  if (agent.agentWallet === null || accountAddressToBase58(agent.agentWallet) !== ACCOUNTS[def.wallet]) return `agent ${token}'s wallet is not ${def.wallet}`;
  const reg = await chain.registry.ownerOfKey(ed25519KeyId(fromHex(rec.sessionKey.publicKey, 32)));
  if (reg === null || reg.status !== 'Active' || accountAddressToBase58(reg.owner) !== ACCOUNTS[def.owner]) return `the session key of ${def.slug} is not bound Active to ${def.owner}`;
  return null;
}

export interface OnboardDeps {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly keyFile: (name: keyof typeof ACCOUNTS) => string;
  readonly sellerKeyDir: string;
  readonly planDir: string;
}

/**
 * Onboards one CI seller wallet-first (resumable from its plan file) and returns its record. Every
 * step is idempotent: a token, wallet, key or registration already on chain is recorded as done.
 */
export async function onboardSeller(def: SellerDef, deps: OnboardDeps): Promise<{ record: SellerRecord; plan: Plan }> {
  const store = new FilePlanStore(path.join(deps.planDir, `${def.slug}.plan.json`));
  const policy = sellerPolicyFor(def);
  const plan =
    (await store.load()) ??
    createPlan(
      {
        name: def.name,
        description: `OpenTab CI seller agent on testnet (${def.slug}), used by the golden-path run. Not a service.`,
        skills: [],
        role: 'seller',
        owner: ACCOUNTS[def.owner],
        agentWallet: ACCOUNTS[def.wallet],
        publicBaseUrl: 'https://ci.opentab.invalid',
        sessionKey: { name: def.keyName, role: 'seller' },
        register: { uri: def.agentUri, metadataHash: null },
        seller: {
          policy: {
            maxTabLimit: policy.maxTabLimit.toString(),
            minBuyerTier: policy.minBuyerTier,
            minBuyerK: policy.minBuyerK,
            minCycleMs: policy.minCycleMs.toString(),
            maxCycleMs: policy.maxCycleMs.toString(),
            maxNewTabsPerDay: policy.maxNewTabsPerDay,
            priceScheduleHash: toHex(policy.priceScheduleHash),
            admitBadgeInvalid: policy.admitBadgeInvalid,
          },
        },
        steps: ['register', 'setAgentWallet', 'sessionKey', 'role'],
      },
      { bureau: BUREAU },
    );
  await store.save(plan);
  const reader = new RegistryReader(deps.grpc);
  const onboardChain = new GrpcOnboardChain(deps.grpc, reader);
  const hosted = new HostedRegistry();
  const cards = await mkdtemp(path.join(tmpdir(), 'gp-cards-'));
  const signer = await KeyFileOwnerSigner.fromFile(deps.keyFile(def.owner));
  const walletProver = await KeyFileWalletProver.fromFile(deps.keyFile(def.wallet));
  try {
    const onboarder = new Onboarder({
      chain: onboardChain,
      mcp: new HostedRegistryMcp(hosted),
      signer,
      walletProver,
      keys: new KeydSessionKeys(deps.sellerKeyDir),
      cards: new DirCardStore(cards),
      fetchCard: new SafeCardFetcher(),
      store,
      maxAttempts: 3,
      log: (e) => log('onboard', { seller: def.slug, step: e.step, message: e.message, ...(e.txHash === undefined ? {} : { tx: explorerTx(e.txHash) }) }),
    });
    const result = await onboarder.run((await store.load()) ?? plan);
    log('onboard result', { seller: def.slug, state: result.state, summary: planSummary(result.plan) });
    expectThat(result.state === 'complete', `onboarding ${def.slug} ended in state ${result.state}`);
    const p = result.plan;
    expectThat(p.tokenId !== null && p.sessionKey !== null, `onboarding ${def.slug} recorded no token or key`);
    const tx = (h: string | null) => (h === null ? null : { hash: h, explorer: explorerTx(h) });
    return {
      plan: p,
      record: {
        slug: def.slug,
        name: def.name,
        tokenId: p.tokenId,
        tokenExplorer: explorerAgentToken(TESTNET_CIS8004, BigInt(p.tokenId)),
        owner: ACCOUNTS[def.owner],
        agentWallet: ACCOUNTS[def.wallet],
        agentUri: def.agentUri,
        sessionKey: { keyName: def.keyName, publicKey: p.sessionKey.publicKey },
        policyHash: toHex(policyHash(policy)),
        priceScheduleHash: toHex(policy.priceScheduleHash),
        transactions: {
          register: tx(p.steps.register.txHash),
          setAgentWallet: tx(p.steps.setAgentWallet.txHash),
          registerExternalKey: tx(p.steps.sessionKey.txHash),
          registerSeller: tx(p.steps.role.txHash),
        },
      },
    };
  } finally {
    signer.destroy();
    walletProver.destroy();
    await hosted.close();
    await rm(cards, { recursive: true, force: true });
  }
}

/**
 * Onboards one CI buyer agent of the optional legs wallet-first (register, setAgentWallet with the
 * raw proof, a keyd `ccdtab:session-v1` key bound in CIS-8 by its owner), resumable from its plan
 * file. It has no role step: the runner opens its lines with the CI attestor.
 */
export async function onboardBuyer(def: BuyerAgentDef, deps: Omit<OnboardDeps, 'sellerKeyDir'> & { readonly buyerKeyDir: string }): Promise<BuyerRecord> {
  const store = new FilePlanStore(path.join(deps.planDir, `${def.slug}.plan.json`));
  const plan =
    (await store.load()) ??
    createPlan(
      {
        name: def.name,
        description: `OpenTab CI buyer agent on testnet (${def.slug}), used by the golden path's optional legs. Not a service.`,
        skills: [],
        role: 'buyer',
        owner: ACCOUNTS[def.owner],
        agentWallet: ACCOUNTS[def.wallet],
        publicBaseUrl: 'https://ci.opentab.invalid',
        sessionKey: { name: def.keyName, role: 'buyer' },
        register: { uri: def.agentUri, metadataHash: null },
        steps: ['register', 'setAgentWallet', 'sessionKey'],
      },
      { bureau: BUREAU },
    );
  await store.save(plan);
  const reader = new RegistryReader(deps.grpc);
  const hosted = new HostedRegistry();
  const cards = await mkdtemp(path.join(tmpdir(), 'gp-cards-'));
  const signer = await KeyFileOwnerSigner.fromFile(deps.keyFile(def.owner));
  const walletProver = await KeyFileWalletProver.fromFile(deps.keyFile(def.wallet));
  try {
    const onboarder = new Onboarder({
      chain: new GrpcOnboardChain(deps.grpc, reader),
      mcp: new HostedRegistryMcp(hosted),
      signer,
      walletProver,
      keys: new KeydSessionKeys(deps.buyerKeyDir),
      cards: new DirCardStore(cards),
      fetchCard: new SafeCardFetcher(),
      store,
      maxAttempts: 3,
      log: (e) => log('onboard', { buyer: def.slug, step: e.step, message: e.message, ...(e.txHash === undefined ? {} : { tx: explorerTx(e.txHash) }) }),
    });
    const result = await onboarder.run((await store.load()) ?? plan);
    log('onboard result', { buyer: def.slug, state: result.state, summary: planSummary(result.plan) });
    expectThat(result.state === 'complete', `onboarding ${def.slug} ended in state ${result.state}`);
    const p = result.plan;
    expectThat(p.tokenId !== null && p.sessionKey !== null, `onboarding ${def.slug} recorded no token or key`);
    const tx = (h: string | null) => (h === null ? null : { hash: h, explorer: explorerTx(h) });
    return {
      slug: def.slug,
      name: def.name,
      tokenId: p.tokenId,
      tokenExplorer: explorerAgentToken(TESTNET_CIS8004, BigInt(p.tokenId)),
      owner: ACCOUNTS[def.owner],
      agentWallet: ACCOUNTS[def.wallet],
      agentUri: def.agentUri,
      sessionKey: { keyName: def.keyName, publicKey: p.sessionKey.publicKey },
      transactions: {
        register: tx(p.steps.register.txHash),
        setAgentWallet: tx(p.steps.setAgentWallet.txHash),
        registerExternalKey: tx(p.steps.sessionKey.txHash),
      },
    };
  } finally {
    signer.destroy();
    walletProver.destroy();
    await hosted.close();
    await rm(cards, { recursive: true, force: true });
  }
}

/** Who a CI line is for: the agent, its owner and session key, and the terms. */
export interface LineSpec {
  readonly buyerToken: bigint;
  readonly owner: AccountName;
  readonly sessionPublicKey: string;
  readonly terms: LineTerms;
}

/** Line 0's spec: the probe agent 1307 of CI_OWNER. */
export const MAIN_LINE: LineSpec = { buyerToken: BUYER.token, owner: 'CI_OWNER', sessionPublicKey: BUYER.sessionPublicKey, terms: LINE_TERMS };

/** Whether `line` is a usable CI line of `spec` (agent, owner, key and terms) with `marginMs` to spare. */
export function lineUsableFor(line: LineView | null, spec: LineSpec, nowMs: bigint, marginMs: bigint = spec.terms.minRemainingMs): line is LineView {
  return (
    line !== null &&
    line.status === 'Active' &&
    line.ci &&
    line.buyerToken === spec.buyerToken &&
    accountAddressToBase58(line.owner) === ACCOUNTS[spec.owner] &&
    toHex(line.sessionKey.publicKey) === spec.sessionPublicKey &&
    line.lineLimit === spec.terms.lineLimit &&
    line.perSellerMax === spec.terms.perSellerMax &&
    line.validUntil > nowMs + marginMs
  );
}

/** Whether `line` is a usable CI line of the probe agent for a run that may last `marginMs`. */
export function lineUsable(line: LineView | null, nowMs: bigint, marginMs: bigint = LINE_TERMS.minRemainingMs): line is LineView {
  return (
    line !== null &&
    line.status === 'Active' &&
    line.ci &&
    line.buyerToken === BUYER.token &&
    accountAddressToBase58(line.owner) === BUYER.owner &&
    toHex(line.sessionKey.publicKey) === BUYER.sessionPublicKey &&
    line.validUntil > nowMs + marginMs
  );
}

/**
 * Why `--renew-line` cannot replace the CI line now, or null when it can: CI never opens a line; an
 * Active CI line with open tabs would be left behind, since the run closes only old lines without
 * open tabs and its cleanup runs on the new line only (this holds for a line too close to its end
 * to be used as well as for the usable one); and the bureau refuses `openLine` (PolicyValidity)
 * unless every credential of the owner outlasts the new line.
 */
export function renewalProblem(o: {
  readonly ci: boolean;
  /** Every CI line of the probe agent on chain ({@link ciLines}): the lines the run would replace. */
  readonly lines: readonly { readonly lineId: bigint; readonly line: LineView }[];
  readonly nowMs: bigint;
  /** valid_to of each of the owner's credentials (ms), as the chain reports them. */
  readonly expiries: readonly bigint[];
  /** valid_until of the new line (ms). */
  readonly validUntil: bigint;
}): string | null {
  const day = (ms: bigint): string => new Date(Number(ms)).toISOString().slice(0, 10);
  if (o.ci) return '--renew-line runs locally only: CI holds no CI_OWNER setup key and never opens a line';
  for (const { lineId, line } of o.lines) {
    if (line.status !== 'Active' || line.openTabs.length === 0) continue;
    const tabs = line.openTabs.join(',');
    const until = new Date(Number(line.validUntil)).toISOString();
    if (lineUsable(line, o.nowMs)) return `line ${lineId} still has open tabs ${tabs}: run once without --renew-line first, so its cleanup closes them`;
    return (
      `line ${lineId} still has open tabs ${tabs}, and it is too close to its end (valid until ${until}) for a run to close them: ` +
      'close them before renewing (a Defaulted one needs its cure or resolve-default first, e2e/testnet/README.md)'
    );
  }
  if (o.expiries.length === 0) return 'CI_OWNER has no credential on chain; the bureau would refuse openLine';
  const first = o.expiries.reduce((m, e) => (e < m ? e : m));
  if (first <= o.validUntil) return `a credential of CI_OWNER expires ${day(first)}, before the new line would (${day(o.validUntil)}); the bureau would refuse openLine (PolicyValidity)`;
  return null;
}

/** The probe's CI lines on chain (line ids are sequential and never deleted), newest first. */
export async function ciLines(chain: Chain, from = 0n, max = 500n): Promise<{ lineId: bigint; line: LineView }[]> {
  const out: { lineId: bigint; line: LineView }[] = [];
  for (let id = from; id < from + max; id++) {
    const line = await chain.lineOf(id);
    if (line === null) break;
    if (line.buyerToken === BUYER.token && accountAddressToBase58(line.owner) === BUYER.owner) out.push({ lineId: id, line });
  }
  return out.reverse();
}

/** The LineTermsV1 and the CI ConsentAttestationV1 of a new CI line. No identity proof is anchored for a CI line. */
export function ciLineMessages(nowMs: bigint, nonce: bigint): { terms: LineTermsV1; attestation: ConsentAttestationV1 } {
  return lineMessagesFor(MAIN_LINE, nowMs, nonce);
}

/** {@link ciLineMessages} for any CI line `spec`. */
export function lineMessagesFor(spec: LineSpec, nowMs: bigint, nonce: bigint): { terms: LineTermsV1; attestation: ConsentAttestationV1 } {
  const genesis = testnetGenesis();
  const owner = accountAddressFromBase58(ACCOUNTS[spec.owner]);
  const terms: LineTermsV1 = {
    genesis,
    bureau: BUREAU,
    buyerToken: spec.buyerToken,
    owner,
    sessionKeyHash: sessionKeyHash(ed25519KeyId(fromHex(spec.sessionPublicKey, 32))),
    lineLimit: spec.terms.lineLimit,
    perSellerMax: spec.terms.perSellerMax,
    maxCycleMs: spec.terms.maxCycleMs,
    validUntil: nowMs + spec.terms.validForMs,
    nonce,
    expiry: nowMs + 15n * 60_000n,
  };
  const zero = new Uint8Array(32);
  const attestation: ConsentAttestationV1 = {
    genesis,
    bureau: BUREAU,
    owner,
    termsHash: termsHash(terms),
    vraTx: zero,
    vaaTx: zero,
    statementsHash: statementsHash([]),
    tier: 0,
    subjectKey: zero,
    validUntil: nowMs + 15n * 60_000n,
  };
  return { terms, attestation };
}

/** The openLine parameter of a new CI line for `spec`, attested by the CI attestor through keyd. */
export async function ciOpenLineParameter(spec: LineSpec, attestor: AttestorSigner, nowMs: bigint): Promise<{ parameter: Uint8Array; terms: LineTermsV1 }> {
  const nonce = randomBytes(8).readBigUInt64LE(0) >> 1n;
  const { terms, attestation } = lineMessagesFor(spec, nowMs, nonce);
  const attestationSig = await attestor.signAttestation(attestation);
  const parameter = encodeOpenLineParams({
    terms,
    sessionKey: ed25519KeyId(fromHex(spec.sessionPublicKey, 32)),
    attestation,
    attestorKey: fromHex(CI_ATTESTOR.publicKey, 32),
    attestationSig,
  });
  return { parameter, terms };
}

/** Opens a new CI line from CI_OWNER (or `spec`'s owner), attested by the CI attestor through keyd. */
export async function openCiLine(o: {
  readonly chain: Chain;
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly attestor: AttestorSigner;
  readonly ownerKeyFile: string;
  readonly spec?: LineSpec;
}): Promise<{ lineId: bigint; record: LineRecord; txHash: string }> {
  const spec = o.spec ?? MAIN_LINE;
  const owner = ACCOUNTS[spec.owner];
  const { parameter, terms } = await ciOpenLineParameter(spec, o.attestor, BigInt(Date.now()));
  const signer = await KeyFileOwnerSigner.fromFile(o.ownerKeyFile);
  try {
    const onboardChain = new GrpcOnboardChain(o.grpc, new RegistryReader(o.grpc));
    const sent = await submitUpdate(
      { sender: owner, contract: BUREAU, receiveName: 'tab_bureau.openLine', parameter, amount: 0n },
      { chain: onboardChain, signer },
    );
    expectThat(sent.kind === 'sent', 'openLine was not sent');
    const facts = await o.chain.tx(sent.outcome.txHash);
    const opened = facts.bureauEvents.find((e) => e.type === 'LineOpened');
    expectThat(opened?.type === 'LineOpened', 'openLine logged no LineOpened');
    const line = await o.chain.lineOf(opened.lineId);
    expectThat(line !== null && line.ci, `line ${opened.lineId} is not flagged CI on chain`);
    return {
      lineId: opened.lineId,
      txHash: sent.outcome.txHash,
      record: {
        lineId: opened.lineId.toString(),
        buyerToken: spec.buyerToken.toString(),
        owner,
        sessionPublicKey: spec.sessionPublicKey,
        attestorPublicKey: CI_ATTESTOR.publicKey,
        ci: true,
        lineLimit: terms.lineLimit.toString(),
        perSellerMax: terms.perSellerMax.toString(),
        maxCycleMs: terms.maxCycleMs.toString(),
        validUntil: new Date(Number(terms.validUntil)).toISOString(),
        termsHash: toHex(termsHash(terms)),
        openLine: { hash: sent.outcome.txHash, explorer: explorerTx(sent.outcome.txHash) },
      },
    };
  } finally {
    signer.destroy();
  }
}

/** closeLine from CI_OWNER, or `owner` (releases the line's unused limit from the owner's standing). */
export async function closeCiLine(o: {
  readonly chain: Chain;
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly ownerKeyFile: string;
  readonly lineId: bigint;
  readonly owner?: AccountName;
}): Promise<string> {
  const signer = await KeyFileOwnerSigner.fromFile(o.ownerKeyFile);
  try {
    const sent = await submitUpdate(
      { sender: ACCOUNTS[o.owner ?? 'CI_OWNER'], contract: BUREAU, receiveName: 'tab_bureau.closeLine', parameter: encodeCloseLineParams(o.lineId), amount: 0n },
      { chain: new GrpcOnboardChain(o.grpc, new RegistryReader(o.grpc)), signer },
    );
    expectThat(sent.kind === 'sent', 'closeLine was not sent');
    return sent.outcome.txHash;
  } finally {
    signer.destroy();
  }
}

export const bureauText = formatContractAddress(BUREAU);

/**
 * Spike S3's sponsored half: re-registers a CI seller (same key, wallet and policy, so nothing
 * changes) through the facilitator's sponsor-first `POST /sponsor/build`, signed by the seller owner
 * as sender and sent with both signatures. `registerSeller` checks the sender's credentials with
 * `ctx.policies()`, so this proves that check inside a sponsored (Protocol 10, version 1) transaction.
 */
export async function sponsoredRegisterSeller(o: {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly facilitatorUrl: string;
  readonly ownerKeyFile: string;
  readonly seller: SellerRecord;
}): Promise<string> {
  const parameter = encodeRegisterSellerParams({
    sellerToken: BigInt(o.seller.tokenId),
    sessionKey: ed25519KeyId(fromHex(o.seller.sessionKey.publicKey, 32)),
    policy: ciSellerPolicy(),
  });
  const res = await fetch(`${o.facilitatorUrl}/sponsor/build`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sender: o.seller.owner,
      contract: { index: BUREAU.index.toString(), subindex: BUREAU.subindex.toString() },
      entrypoint: 'registerSeller',
      parameter: toHex(parameter),
    }),
  });
  const body = (await res.json()) as { sponsoredTransaction?: unknown; sponsor?: string; error?: string; message?: string };
  expectThat(res.status === 200 && body.sponsoredTransaction !== undefined, `/sponsor/build answered ${res.status} ${body.error ?? ''} ${body.message ?? ''}`);
  expectThat(body.sponsor === ACCOUNTS.SPONSOR, `the build names sponsor ${body.sponsor}`);
  const signable = Transaction.signableFromJSON(body.sponsoredTransaction as Parameters<typeof Transaction.signableFromJSON>[0]);
  const owner = await KeyFileAccountSigner.fromFile(o.ownerKeyFile);
  try {
    expectThat(owner.address === o.seller.owner, 'the owner key file is not the seller owner');
    const finalized = Transaction.finalize(Transaction.addSignature(signable, await owner.signAsSender(signable)));
    return TransactionHash.toHexString(await o.grpc.sendTransaction(finalized));
  } finally {
    owner.destroy();
  }
}
