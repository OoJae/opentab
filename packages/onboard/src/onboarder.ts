/**
 * The onboarding state machine. Steps run in order and each one is idempotent:
 *
 * 1. `register`: CIS-8004 `register` from the owner (codec parameter, cross-checked with MCP
 *    `build_register`), then the token id from the `Registered` event.
 * 2. `setAgentWallet`: the 162-byte message from the codec (cross-checked with MCP
 *    `set_agent_wallet_canonical_bytes`), the wallet's raw ed25519 proof, sent by the owner;
 *    refused when the wallet is the owner.
 * 3. `sessionKey`: a keyd key for the role, its CIS-8 canonical binding signature, and
 *    `registerExternalKey` from the owner: an ed25519 key with a `solana-ed25519` proof, or a
 *    buyer's EVM key (secp256k1, `eip155:<chain id>`, spec §1.2) with an `ethereum-personal-sign` one.
 * 4. `badge`: the local badge block (cross-checked with MCP `build_agent_badge` with
 *    `agent_wallet` = W), the content-addressed card (signed by the session key through keyd's `signCard` when
 *    the plan's `signCard` is set, spec §2.12), `setAgentURI`; done once the hosted card passes the
 *    local badge recomputation and the hosted check-badge, `pending_hosting` until then.
 * 5. `role`: `registerSeller` for sellers; the openLine consent URL for buyers (the human step).
 *
 * Every transaction is dry-run first with execution energy = used + 20 %, recorded in the plan
 * (hash and signed bytes) before it is sent, followed to finalization and checked against the
 * events it must log. Without an owner signer the step stops at `awaiting_signature` with the
 * payload a Browser Wallet page signs; the run resumes with the hash of the sent transaction.
 */
import {
  accountAddressFromBase58,
  bureauErrorName,
  bytesEqual,
  type ContractAddress,
  cis8CanonicalMessage,
  cis8EvmCanonicalMessage,
  contractAddressEqual,
  decodeBureauEvent,
  decodeCis8004Event,
  decodeCis8Event,
  ed25519KeyId,
  decodeExternalKeyId,
  encodeCis8EvmRegisterParams,
  encodeExternalKeyId,
  encodeRegisterExternalKeyParams,
  encodeRegisterSellerParams,
  encodeSetAgentWalletParams,
  evmAddress,
  type ExternalKeyId,
  externalKeyIdEqual,
  fromHex,
  isEip155Namespace,
  isSecp256k1PublicKey,
  isStrictEd25519PublicKey,
  KEY_TYPE_ED25519,
  KEY_TYPE_SECP256K1_COMPRESSED,
  parseContractAddress,
  policyHash,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  PROOF_SCHEME_SOLANA_ED25519,
  type SellerPolicy,
  setAgentWalletMessage,
  secp256k1KeyId,
  sha256,
  singleKeyAccountSignatures,
  toHex,
  verifyCis8Canonical,
  verifyCis8EvmProof,
} from '@opentab/codec';
import { agentBadge, type AgentView, checkCardSignatures, evaluateBadge } from '@opentab/registry';
import { badgeDifferences, badgeFromMcpCard, badgeIssues, localBadge, type Badge } from './badge.js';
import { buildAgentCard, type BuiltCard, signBuiltCard } from './card.js';
import { encodeRegisterAgentParams, encodeSetAgentUriParams, RECEIVE } from './cis8004.js';
import { consentUrl } from './consent.js';
import { errorCode, errorMessage, OnboardError } from './errors.js';
import { explorerTx } from './explorer.js';
import { energyWithMargin, unsignedPayload } from './tx.js';
import { McpBuilders } from './mcp.js';
import { type Plan, type PlanStore, planBureau, STEP_NAMES, type StepName, type StepRecord, type UnsignedPayload } from './plan.js';
import type {
  CardFetcher,
  CardStore,
  ContractUpdate,
  OnboardChain,
  OnboardLog,
  OwnerSigner,
  RegistryMcp,
  SessionKeyInfo,
  SessionKeyRequest,
  SessionKeys,
  TxOutcome,
  WalletProver,
} from './ports.js';

export interface OnboarderDeps {
  readonly chain: OnboardChain;
  /** The hosted registry MCP; null runs on the codec alone (cross-checks are noted as skipped). */
  readonly mcp: RegistryMcp | null;
  /** Owner transaction signer (key-file mode); null emits unsigned payloads instead. */
  readonly signer: OwnerSigner | null;
  /** The wallet's proof signer (key-file mode); null asks for the signature over the message. */
  readonly walletProver: WalletProver | null;
  readonly keys: SessionKeys;
  readonly cards: CardStore;
  readonly fetchCard: CardFetcher;
  readonly store: PlanStore;
  readonly now?: () => number;
  readonly log?: OnboardLog;
  /** Wait for finalization, ms. Default 120 s. */
  readonly finalizationTimeoutMs?: number;
  /** Transactions a step may build before it refuses (`too_many_attempts`). Default 3. */
  readonly maxAttempts?: number;
  /** Transaction expiry, seconds ahead. Default 600. */
  readonly expirySeconds?: number;
  /** setAgentWallet proof deadline, ms ahead. Default 10 min. */
  readonly walletDeadlineMs?: number;
}

/** Input from outside the run: the hash of a transaction a wallet sent, or the wallet's proof. */
export interface ExternalInput {
  readonly step: StepName;
  /** The hash of the transaction the companion page sent for an `awaiting_signature` step. */
  readonly txHash?: string;
  /** The agent wallet's raw ed25519 signature (hex) over the 162-byte message the step printed. */
  readonly walletSignatureHex?: string;
}

export type RunState = 'complete' | 'awaiting_signature' | 'pending_hosting' | 'awaiting_owner' | 'failed';

export interface RunResult {
  readonly state: RunState;
  readonly plan: Plan;
  /** The step the run stopped at (absent when complete). */
  readonly step?: StepName;
  readonly payload?: UnsignedPayload;
  /** For a wallet proof: the 162-byte message (hex) the wallet must sign. */
  readonly walletMessageHex?: string;
  readonly consentUrl?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

/** The card fields of a plan: what `buildAgentCard` takes, less the badge. */
export function planCardInput(plan: Plan): Parameters<typeof buildAgentCard>[0] {
  const { spec } = plan;
  return {
    name: spec.name,
    description: spec.description,
    skills: spec.skills,
    publicBaseUrl: spec.publicBaseUrl,
    agentWallet: spec.agentWallet,
    ccdTab: { role: spec.role, bureau: planBureau(plan), staged: spec.staged, ...(spec.handshakeBindings === undefined ? {} : { handshakeBindings: spec.handshakeBindings }) },
    services: spec.services,
  };
}

/**
 * The badged card a plan pins: built from the plan and `badge`, and, when the plan says
 * `signCard`, signed by its session key through keyd (spec §2.12). The signed card is returned
 * only when it carries exactly one signature that verifies with the key id the plan bound
 * (`plan.sessionKey`). Deterministic: the same plan and badge give the same bytes.
 */
export async function planBadgedCard(plan: Plan, badge: Badge, keys: Pick<SessionKeys, 'signCard'>): Promise<BuiltCard> {
  const built = buildAgentCard({ ...planCardInput(plan), badge });
  const { spec, sessionKey } = plan;
  if (spec.signCard !== true) return built;
  if (sessionKey === null) throw new OnboardError('step_blocked', 'bind the session key before signing the card');
  const signed = signBuiltCard(built, await keys.signCard(spec.sessionKey.name, built.card));
  const scan = checkCardSignatures(signed.card);
  const entry = scan.status === 'signed' && scan.problems.length === 0 && scan.foreign.length === 0 && scan.verified.length === 1 ? scan.verified[0] : undefined;
  if (entry === undefined || toHex(encodeExternalKeyId(entry.ref.keyId)) !== sessionKey.keyIdHex) {
    throw new OnboardError('card_invalid', 'the card signature does not verify with the bound session key');
  }
  return signed;
}

type Halt = { readonly halt: Exclude<RunState, 'complete' | 'failed'> };
const AWAITING: Halt = { halt: 'awaiting_signature' };

function clonePlan(plan: Plan): Plan {
  return JSON.parse(JSON.stringify(plan)) as Plan;
}

function sameContract(a: ContractAddress, b: ContractAddress): boolean {
  return contractAddressEqual(a, b);
}

export class Onboarder {
  readonly #d: OnboarderDeps;
  readonly #mcp: McpBuilders | null;
  readonly #now: () => number;
  #plan!: Plan;
  #external: ExternalInput | undefined;
  /** True while a sent transaction's outcome is unknown. */
  #inFlight = false;

  constructor(deps: OnboarderDeps) {
    this.#d = deps;
    this.#mcp = deps.mcp === null ? null : new McpBuilders(deps.mcp);
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Runs the plan's steps in order until one halts (awaiting a signature, hosting or the owner) or
   * fails. The plan is saved after every change; run it again to resume.
   */
  async run(plan: Plan, opts: { readonly external?: ExternalInput } = {}): Promise<RunResult> {
    this.#plan = clonePlan(plan);
    this.#external = opts.external;
    await this.#d.chain.assertTestnet();
    for (const name of STEP_NAMES) {
      const rec = this.#plan.steps[name];
      if (rec.status === 'done' || rec.status === 'skipped') continue;
      this.#inFlight = false;
      try {
        const halt = await this.#runStep(name);
        if (halt !== null) return this.#halted(name, halt.halt);
      } catch (err) {
        const code = errorCode(err);
        const message = errorMessage(err);
        // A transaction whose outcome is still unknown stays `submitted`: the next run follows it
        // instead of building a second one.
        if (!(rec.status === 'submitted' && this.#inFlight)) rec.status = 'failed';
        rec.error = { code, message: message.slice(0, 2048) };
        await this.#save(rec);
        this.#log(name, `failed: ${code}: ${message}`);
        return { state: 'failed', plan: clonePlan(this.#plan), step: name, error: { code, message } };
      }
    }
    return { state: 'complete', plan: clonePlan(this.#plan) };
  }

  /** Sets a failed or halted step back to `pending` (keeping its notes) so the next run retries it. */
  static resetStep(plan: Plan, name: StepName): Plan {
    const next = clonePlan(plan);
    const rec = next.steps[name];
    if (rec.status === 'skipped') throw new OnboardError('step_blocked', `${name} is not part of this plan`);
    if (rec.status === 'submitted') throw new OnboardError('step_blocked', `${name} has a transaction in flight (${rec.txHash ?? ''}); resume it instead`);
    Object.assign(rec, { status: 'pending', attempts: 0, error: null, unsigned: null, pending: null });
    return next;
  }

  #halted(step: StepName, state: Halt['halt']): RunResult {
    const rec = this.#plan.steps[step];
    return {
      state,
      plan: clonePlan(this.#plan),
      step,
      ...(rec.unsigned === null ? {} : { payload: rec.unsigned }),
      ...(rec.data.walletMessage === undefined || rec.unsigned !== null ? {} : { walletMessageHex: rec.data.walletMessage }),
      ...(rec.data.consentUrl === undefined ? {} : { consentUrl: rec.data.consentUrl }),
    };
  }

  async #runStep(name: StepName): Promise<Halt | null> {
    switch (name) {
      case 'register':
        return this.#register();
      case 'setAgentWallet':
        return this.#setAgentWallet();
      case 'sessionKey':
        return this.#sessionKey();
      case 'badge':
        return this.#badge();
      case 'role':
        return this.#role();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Steps

  async #register(): Promise<Halt | null> {
    const plan = this.#plan;
    const rec = plan.steps.register;
    const { spec } = plan;
    if (plan.tokenId !== null) return this.#finish(rec, 'done');
    let uri: string;
    let hashHex: string | null;
    if (spec.register !== null) {
      uri = spec.register.uri;
      hashHex = spec.register.metadataHash;
    } else {
      const card = plan.cards.initial ?? (await this.#storeCard(this.#initialCard(), 'initial'));
      uri = card.url;
      hashHex = card.sha256;
    }
    const parameter = encodeRegisterAgentParams({
      agentUri: uri,
      metadataHash: hashHex === null ? null : fromHex(hashHex, 32),
      externalReference: null,
      initialMetadata: [],
    });
    const outcome = await this.#transact('register', async () => {
      await this.#crossCheck(rec, 'build_register', parameter, (m) => m.buildRegister({ sender: spec.owner, agentUri: uri, metadataHashHex: hashHex }));
      return { sender: spec.owner, contract: this.#cis8004(), receiveName: RECEIVE.register, parameter, amount: 0n };
    });
    if ('halt' in outcome) return outcome;
    const owner = accountAddressFromBase58(spec.owner);
    const registered = this.#cis8004Events(outcome).find((e) => e.type === 'Registered');
    if (registered === undefined || registered.type !== 'Registered') throw new OnboardError('tx_unexpected', 'register logged no Registered event');
    if (!bytesEqual(registered.ownerAccount, owner)) throw new OnboardError('tx_unexpected', 'the agent was registered to another account');
    plan.tokenId = registered.tokenId.toString();
    rec.data.tokenId = plan.tokenId;
    rec.data.badge = agentBadge(registered.tokenId);
    this.#log('register', `token ${plan.tokenId} (badge ${rec.data.badge})`, outcome.txHash);
    return this.#finish(rec, 'done');
  }

  async #setAgentWallet(): Promise<Halt | null> {
    const plan = this.#plan;
    const rec = plan.steps.setAgentWallet;
    const { spec } = plan;
    if (spec.agentWallet === spec.owner) throw new OnboardError('wallet_is_owner', 'the agent wallet must be a different account from the owner');
    const tokenId = this.#tokenId();
    if (rec.status !== 'submitted' && !this.#sentByOwner(rec, 'setAgentWallet')) {
      const agent = await this.#agent(tokenId);
      if (agent.agentWallet === spec.agentWallet) {
        return this.#doneOnChain(rec, 'agentWallet already set on chain');
      }
    }
    const outcome = await this.#transact('setAgentWallet', async () => {
      const parameter = await this.#walletParameter(rec, tokenId);
      return parameter === null ? null : { sender: spec.owner, contract: this.#cis8004(), receiveName: RECEIVE.setAgentWallet, parameter, amount: 0n };
    });
    if ('halt' in outcome) return outcome;
    const wallet = accountAddressFromBase58(spec.agentWallet);
    const set = this.#cis8004Events(outcome).find((e) => e.type === 'AgentWalletSet' && e.tokenId === tokenId);
    if (set === undefined || set.type !== 'AgentWalletSet' || set.newWallet === null || !bytesEqual(set.newWallet, wallet)) {
      throw new OnboardError('tx_unexpected', 'setAgentWallet logged no AgentWalletSet event for the agent wallet');
    }
    const after = await this.#agent(tokenId);
    if (after.agentWallet !== spec.agentWallet) throw new OnboardError('tx_unexpected', 'agentOf does not show the agent wallet after setAgentWallet');
    if (after.agentWallet === after.ownerAccount) throw new OnboardError('wallet_is_owner', 'agentOf shows the owner as the agent wallet');
    this.#log('setAgentWallet', `agentWallet ${spec.agentWallet}`, outcome.txHash);
    return this.#finish(rec, 'done');
  }

  /** The setAgentWallet parameter, or null while the wallet's signature is awaited. */
  async #walletParameter(rec: StepRecord, tokenId: bigint): Promise<Uint8Array | null> {
    const { spec } = this.#plan;
    const ext = this.#externalFor('setAgentWallet');
    const awaited = rec.data.walletMessage !== undefined && rec.data.walletDeadline !== undefined && this.#d.walletProver === null;
    if (awaited && BigInt(rec.data.walletDeadline ?? '0') > BigInt(this.#now() + 60_000)) {
      // Still the message the wallet was asked to sign: use its signature, or keep waiting for it.
      if (ext?.walletSignatureHex === undefined) return null;
      if (!/^[0-9a-fA-F]{128}$/.test(ext.walletSignatureHex)) throw new OnboardError('invalid_input', 'the wallet signature must be 64 bytes of hex');
      return encodeSetAgentWalletParams({
        tokenId,
        newWallet: accountAddressFromBase58(spec.agentWallet),
        deadline: BigInt(rec.data.walletDeadline ?? '0'),
        signature: singleKeyAccountSignatures(fromHex(ext.walletSignatureHex.toLowerCase(), 64)),
      });
    }
    const nonce = await this.#d.chain.agentWalletNonce(tokenId);
    if (nonce === null) throw new OnboardError('tx_unexpected', `agent ${tokenId} has no wallet nonce`);
    const deadline = BigInt(this.#now() + (this.#d.walletDeadlineMs ?? 600_000));
    const owner = accountAddressFromBase58(spec.owner);
    // Bound to the plan's network, not to a builder's default.
    const network = { contract: this.#cis8004(), genesis: this.#genesis() };
    const message = setAgentWalletMessage({ tokenId, owner, newWallet: accountAddressFromBase58(spec.agentWallet), walletSetNonce: nonce, deadline, ...network });
    await this.#crossCheck(rec, 'set_agent_wallet_canonical_bytes', message, async (m) => {
      const r = await m.setAgentWalletBytes({ tokenId, newWallet: spec.agentWallet, deadline });
      if (r.owner !== spec.owner || r.nonce !== nonce) throw new OnboardError('mcp_mismatch', 'MCP reads another owner or wallet nonce');
      return r.bytesHex;
    });
    if (this.#d.walletProver === null) {
      rec.data.walletMessage = toHex(message);
      rec.data.walletDeadline = deadline.toString();
      rec.data.walletNonce = nonce.toString();
      rec.data.signer = 'wallet';
      return null;
    }
    if (this.#d.walletProver.address !== spec.agentWallet) throw new OnboardError('invalid_input', 'the wallet key file is not the agent wallet');
    const proof = await this.#d.walletProver.prove({ tokenId, owner, walletSetNonce: nonce, deadline, ...network });
    if (!bytesEqual(proof.message, message) || proof.newWallet !== spec.agentWallet) {
      throw new OnboardError('tx_unexpected', 'the wallet proof is not over the expected 162-byte message');
    }
    await this.#crossCheck(rec, 'build_set_agent_wallet', proof.parameter, (m) =>
      m.buildSetAgentWallet({ tokenId, newWallet: spec.agentWallet, deadline, signatureHex: toHex(proof.signature), sender: spec.owner }),
    );
    return proof.parameter;
  }

  async #sessionKey(): Promise<Halt | null> {
    const plan = this.#plan;
    const rec = plan.steps.sessionKey;
    const { spec } = plan;
    const key = await this.#d.keys.ensure(spec.sessionKey.name, spec.sessionKey.role, sessionKeyRequest(spec.sessionKey));
    if (spec.sessionKey.expectedPublicKey !== null && toHex(key.publicKey) !== spec.sessionKey.expectedPublicKey) {
      throw new OnboardError('key_mismatch', `key ${spec.sessionKey.name} is not the expected public key`);
    }
    const evm = spec.sessionKey.keyType === 'secp256k1';
    const keyId = evm ? evmSessionKeyId(spec.sessionKey.name, key, spec.sessionKey.namespace) : ed25519SessionKeyId(spec.sessionKey.name, key);
    const scheme = evm ? PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN : PROOF_SCHEME_SOLANA_ED25519;
    plan.sessionKey = { publicKey: toHex(key.publicKey), keyIdHex: toHex(encodeExternalKeyId(keyId)) };
    rec.data.publicKey = toHex(key.publicKey);
    rec.data.namespace = keyId.namespace;
    if (evm) {
      rec.data.keyType = keyId.keyType;
      rec.data.evmAddress = evmAddress(keyId.publicKey);
    }
    if (rec.status !== 'submitted' && !this.#sentByOwner(rec, 'sessionKey')) {
      const bound = await this.#d.chain.ownerOfKey(keyId);
      if (bound?.status === 'Active') {
        if (bound.owner !== spec.owner) throw new OnboardError('key_taken', `the key is bound to ${bound.owner}, not the owner`);
        return this.#doneOnChain(rec, 'key already bound to the owner');
      }
    }
    const outcome = await this.#transact('sessionKey', async () => {
      const owner = accountAddressFromBase58(spec.owner);
      const proofInput = { account: owner, externalKey: keyId, contract: this.#cis8(), genesis: this.#genesis() };
      const input = { ...proofInput, proofScheme: scheme };
      // The EVM form checks the key id is an eip155 secp256k1-compressed one; the bytes are the same.
      const canonical = evm ? cis8EvmCanonicalMessage(proofInput) : cis8CanonicalMessage(input);
      await this.#crossCheck(rec, 'build_cis8_canonical_bytes', canonical, (m) =>
        m.cis8CanonicalBytes({ account: spec.owner, namespace: keyId.namespace, keyType: keyId.keyType, publicKeyHex: toHex(keyId.publicKey), proofScheme: scheme }),
      );
      const signature = await this.#d.keys.signCis8(spec.sessionKey.name, canonical);
      // An EVM proof is r‖s‖v over the EIP-191 digest; it must also recover this very key.
      const verified = evm ? verifyCis8EvmProof(proofInput, signature) : verifyCis8Canonical(input, signature);
      if (!verified) throw new OnboardError('key_mismatch', `the key did not sign the CIS-8 canonical bytes (${scheme})`);
      const parameter = evm
        ? encodeCis8EvmRegisterParams(keyId, signature)
        : encodeRegisterExternalKeyParams({ externalKey: keyId, proof: { scheme, signature }, metadata: [] });
      await this.#crossCheck(rec, 'build_cis8_register', parameter, (m) =>
        m.buildCis8Register({
          sender: spec.owner,
          namespace: keyId.namespace,
          keyType: keyId.keyType,
          publicKeyHex: toHex(keyId.publicKey),
          scheme,
          signatureHex: toHex(signature),
        }),
      );
      return { sender: spec.owner, contract: this.#cis8(), receiveName: RECEIVE.registerExternalKey, parameter, amount: 0n };
    });
    if ('halt' in outcome) return outcome;
    const owner = accountAddressFromBase58(spec.owner);
    const logged = this.#cis8Events(outcome).find((e) => e.type === 'ExternalKeyRegistered' && externalKeyIdEqual(e.externalKey, keyId));
    if (logged === undefined || logged.type !== 'ExternalKeyRegistered' || !bytesEqual(logged.owner, owner)) {
      throw new OnboardError('tx_unexpected', 'registerExternalKey logged no ExternalKeyRegistered event for this key and owner');
    }
    const bound = await this.#d.chain.ownerOfKey(keyId);
    if (bound?.status !== 'Active' || bound.owner !== spec.owner) throw new OnboardError('tx_unexpected', 'ownerOfKey does not show the key Active for the owner');
    const what = evm ? `EVM key ${rec.data.evmAddress ?? ''} (${rec.data.publicKey})` : `key ${rec.data.publicKey}`;
    this.#log('sessionKey', `${keyId.namespace} ${what} bound`, outcome.txHash);
    return this.#finish(rec, 'done');
  }

  async #badge(): Promise<Halt | null> {
    const plan = this.#plan;
    const rec = plan.steps.badge;
    const { spec } = plan;
    const tokenId = this.#tokenId();
    let card = plan.cards.badged;
    if (card === null) {
      const agent = await this.#agent(tokenId);
      if (agent.agentWallet !== spec.agentWallet) throw new OnboardError('step_blocked', 'set the agent wallet before the badge (agentOf shows another wallet)');
      const badge = await this.#buildBadge(rec, tokenId);
      card = await this.#storeCard(await this.#badgedCard(badge), 'badged');
    }
    if (rec.status !== 'pending_hosting') {
      const agent = rec.status === 'submitted' || this.#sentByOwner(rec, 'badge') ? null : await this.#agent(tokenId);
      if (agent === null || agent.agentUri !== card.url || agent.metadataHash !== card.sha256) {
        const target = card;
        const parameter = encodeSetAgentUriParams({ tokenId, agentUri: target.url, metadataHash: fromHex(target.sha256, 32) });
        const outcome = await this.#transact('badge', async () => {
          await this.#crossCheck(rec, 'build_set_agent_uri', parameter, (m) =>
            m.buildSetAgentUri({ tokenId, agentUri: target.url, metadataHashHex: target.sha256, sender: spec.owner }),
          );
          return { sender: spec.owner, contract: this.#cis8004(), receiveName: RECEIVE.setAgentURI, parameter, amount: 0n };
        });
        if ('halt' in outcome) return outcome;
        const updated = this.#cis8004Events(outcome).find((e) => e.type === 'URIUpdated' && e.tokenId === tokenId);
        if (
          updated === undefined ||
          updated.type !== 'URIUpdated' ||
          updated.agentUri !== target.url ||
          updated.metadataHash === null ||
          toHex(updated.metadataHash) !== target.sha256
        ) {
          throw new OnboardError('tx_unexpected', 'setAgentURI logged no URIUpdated event with the card URL and hash');
        }
        this.#log('badge', `agent_uri ${target.url}`, outcome.txHash);
      }
    }
    return this.#checkHosted(rec, tokenId, card);
  }

  async #buildBadge(rec: StepRecord, tokenId: bigint): Promise<Badge> {
    const { spec } = this.#plan;
    const subject = { tokenId, owner: spec.owner, agentWallet: spec.agentWallet };
    const local = localBadge(subject);
    if (this.#mcp === null) {
      this.#note(rec, 'build_agent_badge skipped: no MCP; using the local badge block');
    } else {
      let mcpCardJson: string | null = null;
      try {
        mcpCardJson = await this.#mcp.buildAgentBadge({
          cardJson: new TextDecoder().decode(this.#initialCard().bytes),
          owner: spec.owner,
          tokenId,
          agentWallet: spec.agentWallet,
        });
      } catch (err) {
        if (err instanceof OnboardError) throw err;
        this.#note(rec, `build_agent_badge skipped: ${errorMessage(err)}; using the local badge block`);
      }
      if (mcpCardJson !== null) {
        const fromMcp = badgeFromMcpCard(mcpCardJson);
        const diffs = badgeDifferences(fromMcp, local);
        if (diffs.length > 0) throw new OnboardError('mcp_mismatch', `MCP badge differs from the local block in ${diffs.join(', ')}`);
        // The card carries the local block, so the same plan always builds the same bytes (and,
        // signed, the same signature): a card rendered ahead of a re-pin is the card pinned. The
        // MCP block is the cross-check; text outside the checked fields may differ.
        const same = JSON.stringify(fromMcp) === JSON.stringify(local);
        this.#note(rec, same ? 'build_agent_badge matches the local badge block' : 'build_agent_badge matches the local badge block on every checked field; its text differs, and the local block is used');
      }
    }
    const issues = badgeIssues(local, subject);
    if (issues.length > 0) throw new OnboardError('badge_invalid', issues.join('; '));
    return local;
  }

  async #checkHosted(rec: StepRecord, tokenId: bigint, card: { sha256: string; url: string }): Promise<Halt | null> {
    const { spec } = this.#plan;
    rec.data.cardUrl = card.url;
    rec.data.cardSha256 = card.sha256;
    const fetched = await this.#d.fetchCard.fetch(card.url);
    const served = fetched.ok ? toHex(sha256(fetched.body)) : null;
    if (!fetched.ok || served !== card.sha256) {
      rec.data.hosting = fetched.ok ? `served bytes hash ${served ?? ''}, expected ${card.sha256}` : fetched.error;
      return this.#finish(rec, 'pending_hosting', { halt: 'pending_hosting' });
    }
    const agent = await this.#d.chain.agentOf(tokenId);
    const verdict = evaluateBadge(tokenId, agent, { ok: true, uri: card.url, body: fetched.body });
    if (!verdict.badgeValid || !verdict.walletMatches || agent?.agentWallet !== spec.agentWallet) {
      throw new OnboardError('badge_invalid', `local badge recomputation fails: ${verdict.issues.join('; ')}`);
    }
    if (this.#d.mcp !== null) {
      let hosted: { badgeValid: boolean; issues: readonly string[] } | null = null;
      try {
        hosted = await this.#d.mcp.checkBadge(agentBadge(tokenId));
      } catch (err) {
        this.#note(rec, `hosted check-badge skipped: ${errorMessage(err)}`);
      }
      if (hosted !== null && !hosted.badgeValid) {
        rec.data.hosting = `hosted check-badge: badge_valid false (${hosted.issues.join('; ').slice(0, 512)})`;
        return this.#finish(rec, 'pending_hosting', { halt: 'pending_hosting' });
      }
      if (hosted !== null) rec.data.hostedBadgeValid = 'true';
    }
    delete rec.data.hosting;
    rec.data.badgeValid = 'true';
    this.#log('badge', `badge_valid for ${agentBadge(tokenId)}`);
    return this.#finish(rec, 'done');
  }

  async #role(): Promise<Halt | null> {
    const plan = this.#plan;
    const rec = plan.steps.role;
    const { spec } = plan;
    const tokenId = this.#tokenId();
    if (spec.role === 'buyer') {
      const key = this.#boundKey('bind the session key before opening a line');
      // An EVM key's link names its namespace; an ed25519 key's link is as it always was.
      const namespace = key.keyId.keyType === KEY_TYPE_SECP256K1_COMPRESSED ? { sessionKeyNamespace: key.keyId.namespace } : {};
      rec.data.consentUrl = consentUrl(spec.webBaseUrl, { tokenId, owner: spec.owner, sessionKeyHex: key.publicKey, bureau: planBureau(plan), ...namespace }, this.#now());
      this.#log('role', `the owner opens the line at ${rec.data.consentUrl}`);
      return this.#finish(rec, 'awaiting_owner', { halt: 'awaiting_owner' });
    }
    if (spec.role !== 'seller' || spec.seller === null) return this.#finish(rec, 'skipped');
    const key = this.#boundKey('bind the seller session key before registerSeller');
    if (key.keyId.keyType !== KEY_TYPE_ED25519) throw new OnboardError('key_mismatch', 'a seller session key is ed25519; the plan names another key type');
    const keyId = ed25519KeyId(fromHex(key.publicKey, 32));
    const p = spec.seller.policy;
    const policy: SellerPolicy = {
      maxTabLimit: BigInt(p.maxTabLimit),
      minBuyerTier: p.minBuyerTier,
      minBuyerK: p.minBuyerK,
      minCycleMs: BigInt(p.minCycleMs),
      maxCycleMs: BigInt(p.maxCycleMs),
      maxNewTabsPerDay: p.maxNewTabsPerDay,
      priceScheduleHash: fromHex(p.priceScheduleHash, 32),
      admitBadgeInvalid: p.admitBadgeInvalid,
    };
    const bureau = planBureau(plan);
    const wantHash = policyHash(policy);
    rec.data.policyHash = toHex(wantHash);
    if (rec.status !== 'submitted' && !this.#sentByOwner(rec, 'role')) {
      const existing = await this.#d.chain.sellerOf(bureau, tokenId);
      if (
        existing !== null &&
        bytesEqual(existing.owner, accountAddressFromBase58(spec.owner)) &&
        bytesEqual(existing.wallet, accountAddressFromBase58(spec.agentWallet)) &&
        externalKeyIdEqual(existing.sessionKey, keyId) &&
        bytesEqual(policyHash(existing.policy), wantHash)
      ) {
        return this.#doneOnChain(rec, 'seller already registered with this key, wallet and policy');
      }
    }
    const parameter = encodeRegisterSellerParams({ sellerToken: tokenId, sessionKey: keyId, policy });
    const outcome = await this.#transact('role', async () => ({
      sender: spec.owner,
      contract: bureau,
      receiveName: RECEIVE.registerSeller,
      parameter,
      amount: 0n,
    }));
    if ('halt' in outcome) return outcome;
    const logged = outcome.contractEvents
      .filter((l) => sameContract(l.contract, bureau))
      .flatMap((l) => l.events.map(tryDecode(decodeBureauEvent)))
      .find((e) => e?.type === 'SellerRegistered' && e.tokenId === tokenId);
    if (logged?.type !== 'SellerRegistered' || !bytesEqual(logged.policyHash, wantHash)) {
      throw new OnboardError('tx_unexpected', 'registerSeller logged no SellerRegistered event with this policy');
    }
    const seller = await this.#d.chain.sellerOf(bureau, tokenId);
    if (seller === null || !bytesEqual(seller.wallet, accountAddressFromBase58(spec.agentWallet))) {
      throw new OnboardError('tx_unexpected', 'sellerOf does not show the agent wallet as the seller snapshot');
    }
    this.#log('role', `seller ${tokenId} registered`, outcome.txHash);
    return this.#finish(rec, 'done');
  }

  // -------------------------------------------------------------------------------------------
  // Transactions

  /**
   * Builds (`build` returns null while a wallet proof is awaited), dry-runs, signs or emits, sends
   * and follows one transaction for `name`. Resumes a recorded transaction instead of building a
   * new one.
   */
  async #transact(name: StepName, build: () => Promise<ContractUpdate | null>): Promise<TxOutcome | Halt> {
    const rec = this.#plan.steps[name];
    if (rec.status === 'awaiting_signature' && rec.unsigned !== null) {
      const ext = this.#externalFor(name)?.txHash;
      if (ext === undefined) return AWAITING;
      if (!/^[0-9a-f]{64}$/.test(ext)) throw new OnboardError('invalid_input', 'the transaction hash must be 64 lowercase hex digits');
      Object.assign(rec, { txHash: ext, explorer: explorerTx(ext), status: 'submitted', unsigned: null, pending: null });
      await this.#save(rec);
    }
    if (rec.status === 'submitted' && rec.txHash !== null) {
      const followed = await this.#follow(name);
      if (followed !== null) return followed;
    }
    if (rec.attempts >= (this.#d.maxAttempts ?? 3)) {
      throw new OnboardError('too_many_attempts', `${name} has built ${rec.attempts} transactions; reset the step after checking the chain`);
    }
    const update = await build();
    if (update === null) {
      rec.status = 'awaiting_signature';
      await this.#save(rec);
      return AWAITING;
    }
    const dry = await this.#d.chain.dryRun(update);
    if (!dry.ok) {
      const named = dry.rejectCode === null ? null : bureauErrorName(dry.rejectCode);
      const code = dry.rejectCode === null ? '' : ` code ${dry.rejectCode}${named === null ? '' : ` ${named}`}`;
      throw new OnboardError('dry_run_failed', `${update.receiveName} dry run rejected: ${dry.reason}${code}`);
    }
    const energy = energyWithMargin(dry.usedEnergy);
    rec.data.energy = energy.toString();
    if (this.#d.signer === null) {
      rec.unsigned = unsignedPayload(update, energy);
      rec.data.signer = 'owner';
      rec.status = 'awaiting_signature';
      await this.#save(rec);
      this.#log(name, `awaiting the owner's signature for ${update.receiveName}`);
      return AWAITING;
    }
    if (this.#d.signer.address !== update.sender) throw new OnboardError('invalid_input', `the owner key file is ${this.#d.signer.address}, not ${update.sender}`);
    const nonce = await this.#d.chain.nextNonce(update.sender);
    const expiry = BigInt(Math.floor(this.#now() / 1000) + (this.#d.expirySeconds ?? 600));
    const signed = await this.#d.signer.signUpdate(update, { energy, nonce, expiry });
    Object.assign(rec, {
      status: 'submitted',
      attempts: rec.attempts + 1,
      txHash: signed.txHash,
      explorer: explorerTx(signed.txHash),
      blockHash: null,
      pending: { transactionHex: signed.blockItemHex, expiry: expiry.toString() },
      error: null,
    });
    await this.#save(rec);
    this.#log(name, `sending ${update.receiveName}`, signed.txHash);
    this.#inFlight = true;
    const sent = await this.#d.chain.send(signed.blockItemHex);
    if (sent !== signed.txHash) throw new OnboardError('tx_unexpected', `the node returned hash ${sent}, expected ${signed.txHash}`);
    const outcome = await this.#follow(name);
    if (outcome === null) throw new OnboardError('tx_expired', `${name}: the transaction did not reach the node`);
    return outcome;
  }

  /**
   * Follows the recorded transaction to finalization. Returns null when it never reached the node
   * and has expired (the step then builds a new one); resends it when it is unknown but unexpired.
   */
  async #follow(name: StepName): Promise<TxOutcome | null> {
    const rec = this.#plan.steps[name];
    const hash = rec.txHash;
    if (hash === null) return null;
    this.#inFlight = true;
    const status = await this.#d.chain.status(hash);
    if (status === 'absent') {
      const pending = rec.pending;
      if (pending === null) {
        this.#inFlight = false;
        throw new OnboardError('tx_failed', `transaction ${hash} is not known to the node`);
      }
      if (BigInt(Math.floor(this.#now() / 1000)) >= BigInt(pending.expiry)) {
        this.#inFlight = false;
        this.#note(rec, `transaction ${hash} expired before it reached the node; building a new one`);
        Object.assign(rec, { status: 'pending', txHash: null, explorer: null, pending: null });
        await this.#save(rec);
        return null;
      }
      await this.#d.chain.send(pending.transactionHex);
    }
    const outcome = await this.#d.chain.waitForFinalization(hash, this.#d.finalizationTimeoutMs ?? 120_000);
    this.#inFlight = false;
    rec.blockHash = outcome.blockHash;
    rec.pending = null;
    if (!outcome.ok) {
      const named = outcome.rejectCode === null ? null : bureauErrorName(outcome.rejectCode);
      throw new OnboardError(
        'tx_failed',
        `transaction ${hash} was rejected: ${outcome.rejectReason ?? 'unknown'}${outcome.rejectCode === null ? '' : ` code ${outcome.rejectCode}`}${named === null ? '' : ` ${named}`}`,
      );
    }
    if (outcome.sender !== this.#plan.spec.owner) throw new OnboardError('tx_unexpected', `transaction ${hash} was sent by ${outcome.sender}, not the owner`);
    await this.#save(rec);
    return outcome;
  }

  // -------------------------------------------------------------------------------------------
  // Helpers

  /**
   * Compares `local` with what an MCP builder returns. A transport failure is noted and skipped;
   * an answer that differs (or does not parse) fails the step (`mcp_mismatch`).
   */
  async #crossCheck(rec: StepRecord, tool: string, local: Uint8Array, call: (m: McpBuilders) => Promise<string>): Promise<void> {
    if (this.#mcp === null) {
      this.#note(rec, `${tool} cross-check skipped: no MCP`);
      return;
    }
    let remote: string;
    try {
      remote = await call(this.#mcp);
    } catch (err) {
      if (err instanceof OnboardError) throw err;
      this.#note(rec, `${tool} cross-check skipped: ${errorMessage(err)}`);
      return;
    }
    if (remote !== toHex(local)) throw new OnboardError('mcp_mismatch', `${tool} returned other bytes than the codec`);
    this.#note(rec, `${tool} matches the codec byte for byte`);
  }

  #initialCard(): BuiltCard {
    return buildAgentCard(this.#cardInput());
  }

  #cardWith(badge: Badge): BuiltCard {
    return buildAgentCard({ ...this.#cardInput(), badge });
  }

  async #badgedCard(badge: Badge): Promise<BuiltCard> {
    return planBadgedCard(this.#plan, badge, this.#d.keys);
  }

  #cardInput(): Parameters<typeof buildAgentCard>[0] {
    return planCardInput(this.#plan);
  }

  async #storeCard(card: BuiltCard, which: 'initial' | 'badged'): Promise<{ sha256: string; url: string; stored: string }> {
    const stored = await this.#d.cards.put(card.sha256, card.bytes);
    const ref = { sha256: card.sha256, url: card.url, stored };
    this.#plan.cards[which] = ref;
    await this.#saveAll();
    return ref;
  }

  async #agent(tokenId: bigint): Promise<AgentView> {
    const agent = await this.#d.chain.agentOf(tokenId);
    if (agent === null) throw new OnboardError('tx_unexpected', `agent ${tokenId} does not exist`);
    if (agent.ownerAccount !== this.#plan.spec.owner) throw new OnboardError('not_owner', `agent ${tokenId} is owned by ${agent.ownerAccount}`);
    if (agent.status !== 'Active') throw new OnboardError('step_blocked', `agent ${tokenId} is revoked`);
    return agent;
  }

  #tokenId(): bigint {
    if (this.#plan.tokenId === null) throw new OnboardError('step_blocked', 'register the agent first');
    return BigInt(this.#plan.tokenId);
  }

  #cis8004(): ContractAddress {
    return parseContractAddress(this.#plan.cis8004);
  }

  #cis8(): ContractAddress {
    return parseContractAddress(this.#plan.cis8);
  }

  #genesis(): Uint8Array {
    return fromHex(this.#plan.genesis, 32);
  }

  /**
   * The plan's bound session key and its key id, checked again (an edited plan): an ed25519 key
   * of small order or not a canonical point is refused, and so is an EVM key that is not a 33-byte
   * point under an eip155 namespace, or a key id that does not name the plan's public key.
   */
  #boundKey(unbound: string): NonNullable<Plan['sessionKey']> & { readonly keyId: ExternalKeyId } {
    const key = this.#plan.sessionKey;
    if (key === null) throw new OnboardError('step_blocked', unbound);
    let keyId: ExternalKeyId;
    try {
      keyId = decodeExternalKeyId(fromHex(key.keyIdHex));
    } catch {
      throw new OnboardError('key_mismatch', 'the plan’s session key id does not decode');
    }
    const publicKey = fromHex(key.publicKey);
    if (!bytesEqual(keyId.publicKey, publicKey)) throw new OnboardError('key_mismatch', 'the plan’s session key id names another public key');
    if (keyId.keyType === KEY_TYPE_SECP256K1_COMPRESSED) {
      if (publicKey.length !== 33 || !isSecp256k1PublicKey(publicKey) || !isEip155Namespace(keyId.namespace)) {
        throw new OnboardError('key_mismatch', 'the plan’s EVM session key is not a 33-byte secp256k1 key under an eip155 namespace');
      }
      return { ...key, keyId };
    }
    if (keyId.keyType !== KEY_TYPE_ED25519 || publicKey.length !== 32 || isEip155Namespace(keyId.namespace)) {
      throw new OnboardError('key_mismatch', 'the plan’s session key is neither a 32-byte ed25519 key nor a 33-byte EVM key under an eip155 namespace');
    }
    if (!isStrictEd25519PublicKey(publicKey)) throw new OnboardError('key_mismatch', 'the plan’s session key is of small order or not a canonical point');
    return { ...key, keyId };
  }

  #cis8004Events(o: TxOutcome) {
    const c = this.#cis8004();
    return o.contractEvents.filter((l) => sameContract(l.contract, c)).flatMap((l) => l.events.map(tryDecode(decodeCis8004Event))).filter((e) => e !== null);
  }

  #cis8Events(o: TxOutcome) {
    const c = this.#cis8();
    return o.contractEvents.filter((l) => sameContract(l.contract, c)).flatMap((l) => l.events.map(tryDecode(decodeCis8Event))).filter((e) => e !== null);
  }

  #externalFor(step: StepName): ExternalInput | undefined {
    return this.#external?.step === step ? this.#external : undefined;
  }

  /**
   * True when this run carries the hash of the transaction the step's unsigned payload asked the
   * owner to send (`external: { step, txHash }`). The step then follows that transaction and checks
   * its events like one it sent itself, instead of finding the change already on chain and finishing
   * without it: the hash a person pastes is checked, and the plan keeps it.
   */
  #sentByOwner(rec: StepRecord, step: StepName): boolean {
    return rec.status === 'awaiting_signature' && rec.unsigned !== null && this.#externalFor(step)?.txHash !== undefined;
  }

  /**
   * Finishes a step whose change is already on chain, without a transaction of this run. A hash
   * kept from a failed attempt (one rejected, or a pasted hash whose events did not fit) did not
   * make that change, so the plan does not show it as the step's transaction; a note keeps it.
   */
  async #doneOnChain(rec: StepRecord, note: string): Promise<Halt | null> {
    if (rec.status === 'failed' && rec.txHash !== null) {
      this.#note(rec, `transaction ${rec.txHash} of a failed attempt is not the step's transaction`);
      Object.assign(rec, { txHash: null, explorer: null, blockHash: null });
    }
    this.#note(rec, note);
    return this.#finish(rec, 'done');
  }

  #note(rec: StepRecord, note: string): void {
    rec.notes = [...rec.notes, note.slice(0, 1024)].slice(-64);
  }

  async #finish(rec: StepRecord, status: StepRecord['status'], halt: Halt | null = null): Promise<Halt | null> {
    rec.status = status;
    if (status === 'done' || status === 'skipped') rec.error = null;
    await this.#save(rec);
    return halt;
  }

  async #save(rec: StepRecord): Promise<void> {
    rec.updatedAt = new Date(this.#now()).toISOString();
    await this.#saveAll();
  }

  async #saveAll(): Promise<void> {
    this.#plan.updatedAt = new Date(this.#now()).toISOString();
    await this.#d.store.save(this.#plan);
  }

  #log(step: string, message: string, txHash?: string): void {
    this.#d.log?.({ step, message, ...(txHash === undefined ? {} : { txHash }) });
  }
}

/** Decodes with `decode`, mapping a decode failure (an event of another standard) to null. */
function tryDecode<T>(decode: (b: Uint8Array) => T): (b: Uint8Array) => T | null {
  return (b) => {
    try {
      return decode(b);
    } catch {
      return null;
    }
  };
}

/** What onboarding asks keyd for: an ed25519 key (the default) or a buyer's EVM key under its namespace. */
function sessionKeyRequest(k: Plan['spec']['sessionKey']): SessionKeyRequest {
  if (k.keyType !== 'secp256k1') return { mustExist: k.mustExist };
  return { mustExist: k.mustExist, keyType: 'secp256k1', ...(k.namespace === undefined ? {} : { namespace: k.namespace }) };
}

/**
 * The key id of an ed25519 session key. A small-order key signs every message at once under the
 * contract's ZIP-215 rules, and the CIS-8 namespace forbids binding one
 * (spec/cis8-namespace-ccdtab.md). A seed never yields one.
 */
function ed25519SessionKeyId(name: string, key: SessionKeyInfo): ExternalKeyId {
  if (key.publicKey.length !== 32 || !isStrictEd25519PublicKey(key.publicKey)) {
    throw new OnboardError('key_mismatch', `key ${name} is not a usable ed25519 key: it is of small order or not a canonical point`);
  }
  const keyId = ed25519KeyId(key.publicKey, key.keyId.namespace);
  if (!externalKeyIdEqual(keyId, key.keyId)) throw new OnboardError('key_mismatch', 'the key id is not a 32-byte ed25519 key');
  return keyId;
}

/** The key id of a buyer's EVM session key: a 33-byte compressed secp256k1 point under the plan's eip155 namespace. */
function evmSessionKeyId(name: string, key: SessionKeyInfo, namespace: string | undefined): ExternalKeyId {
  if (key.publicKey.length !== 33 || !isSecp256k1PublicKey(key.publicKey)) {
    throw new OnboardError('key_mismatch', `key ${name} is not a usable EVM key: not a 33-byte compressed secp256k1 point`);
  }
  if (namespace === undefined || !isEip155Namespace(namespace)) throw new OnboardError('invalid_input', 'an EVM session key needs its eip155:<chain id> namespace');
  const keyId = secp256k1KeyId(key.publicKey, namespace);
  if (!externalKeyIdEqual(keyId, key.keyId)) throw new OnboardError('key_mismatch', `the key id is not a 33-byte EVM key under ${namespace}`);
  return keyId;
}
