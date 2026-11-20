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
import { ACCOUNTS, BUREAU, BUYER, CI_ATTESTOR, LINE_TERMS, PRICES, SELLER_POLICY, type SellerDef } from './config.js';
import { explorerTx } from './evidence.js';
import { expectThat, log } from './expect.js';
import type { LineRecord, SellerRecord } from './record.js';

/** The registered CI seller policy, with the price schedule hash of the gates' PRICES. */
export function ciSellerPolicy(): SellerPolicy {
  return {
    maxTabLimit: SELLER_POLICY.maxTabLimit,
    minBuyerTier: SELLER_POLICY.minBuyerTier,
    minBuyerK: SELLER_POLICY.minBuyerK,
    minCycleMs: SELLER_POLICY.minCycleMs,
    maxCycleMs: SELLER_POLICY.maxCycleMs,
    maxNewTabsPerDay: SELLER_POLICY.maxNewTabsPerDay,
    priceScheduleHash: fromHex(priceScheduleHash(PRICES), 32),
    admitBadgeInvalid: SELLER_POLICY.admitBadgeInvalid,
  };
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
  if (toHex(policyHash(seller.policy)) !== toHex(policyHash(ciSellerPolicy()))) return `seller ${token} is registered with another policy`;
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
  const policy = ciSellerPolicy();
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
  const genesis = testnetGenesis();
  const owner = accountAddressFromBase58(BUYER.owner);
  const terms: LineTermsV1 = {
    genesis,
    bureau: BUREAU,
    buyerToken: BUYER.token,
    owner,
    sessionKeyHash: sessionKeyHash(ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32))),
    lineLimit: LINE_TERMS.lineLimit,
    perSellerMax: LINE_TERMS.perSellerMax,
    maxCycleMs: LINE_TERMS.maxCycleMs,
    validUntil: nowMs + LINE_TERMS.validForMs,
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

/** Opens a new CI line from CI_OWNER, attested by the CI attestor through keyd. */
export async function openCiLine(o: {
  readonly chain: Chain;
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly attestor: AttestorSigner;
  readonly ownerKeyFile: string;
}): Promise<{ lineId: bigint; record: LineRecord; txHash: string }> {
  const nonce = randomBytes(8).readBigUInt64LE(0) >> 1n;
  const { terms, attestation } = ciLineMessages(BigInt(Date.now()), nonce);
  const attestationSig = await o.attestor.signAttestation(attestation);
  const parameter = encodeOpenLineParams({
    terms,
    sessionKey: ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32)),
    attestation,
    attestorKey: fromHex(CI_ATTESTOR.publicKey, 32),
    attestationSig,
  });
  const signer = await KeyFileOwnerSigner.fromFile(o.ownerKeyFile);
  try {
    const onboardChain = new GrpcOnboardChain(o.grpc, new RegistryReader(o.grpc));
    const sent = await submitUpdate(
      { sender: BUYER.owner, contract: BUREAU, receiveName: 'tab_bureau.openLine', parameter, amount: 0n },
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
        buyerToken: BUYER.token.toString(),
        owner: BUYER.owner,
        sessionPublicKey: BUYER.sessionPublicKey,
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

/** closeLine from CI_OWNER (releases the line's unused limit from CI_OWNER's standing). */
export async function closeCiLine(o: { readonly chain: Chain; readonly grpc: ConcordiumGRPCNodeClient; readonly ownerKeyFile: string; readonly lineId: bigint }): Promise<string> {
  const signer = await KeyFileOwnerSigner.fromFile(o.ownerKeyFile);
  try {
    const sent = await submitUpdate(
      { sender: BUYER.owner, contract: BUREAU, receiveName: 'tab_bureau.closeLine', parameter: encodeCloseLineParams(o.lineId), amount: 0n },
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
