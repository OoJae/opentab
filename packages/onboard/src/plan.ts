/**
 * The onboarding plan: a JSON file with the agent's spec and the state of every step (status,
 * transaction hash, explorer link, the signed transaction while it is in flight, notes). It holds
 * no secrets: no keys, seeds or signatures other than the public ones that end up on chain.
 *
 * The plan is the resume point. Every state change is written before the next chain action, and a
 * transaction is recorded (hash and signed bytes) before it is sent, so a run that dies mid-way
 * picks up the same transaction instead of sending a second one.
 */
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  type ContractAddress,
  formatContractAddress,
  isEip155Namespace,
  parseContractAddress,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  TESTNET_GENESIS_HEX,
} from '@opentab/codec';
import { isAccountAddress } from '@opentab/registry';
import { z } from 'zod';
import { agentServiceSchema, agentSkillSchema, normalizeBaseUrl } from './card.js';
import { OnboardError } from './errors.js';

export const PLAN_FORMAT = 'opentab-onboard-plan/v1';
const MAX_PLAN_BYTES = 256 * 1024;

/** The steps, in the order they run. */
export const STEP_NAMES = ['register', 'setAgentWallet', 'sessionKey', 'badge', 'role'] as const;
export type StepName = (typeof STEP_NAMES)[number];

export const STEP_STATUSES = [
  'pending',
  'awaiting_signature',
  'submitted',
  'pending_hosting',
  'awaiting_owner',
  'done',
  'skipped',
  'failed',
] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

const address = z.string().max(64).refine(isAccountAddress, 'an account address');
const hex32 = z.string().regex(/^[0-9a-f]{64}$/, '32 bytes of lowercase hex');
/** A 33-byte compressed secp256k1 public key (an EVM session key), lowercase hex. */
const hex33 = z.string().regex(/^0[23][0-9a-f]{64}$/, 'a 33-byte compressed secp256k1 key (02 or 03, then 32 bytes) in lowercase hex');
const hex = z.string().regex(/^([0-9a-f]{2}){0,65536}$/, 'lowercase hex');
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/, 'a u64 decimal string').refine((s) => BigInt(s) < 1n << 64n, 'u64 out of range');
const contract = z.string().regex(/^<\d{1,20},\d{1,20}>$/, '`<index,subindex>`');
const keyName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

/** The seller policy for `registerSeller` (amounts and times as decimal strings). */
export const sellerPolicySchema = z
  .object({
    maxTabLimit: u64,
    minBuyerTier: z.number().int().min(0).max(2),
    minBuyerK: z.number().int().min(0).max(255),
    minCycleMs: u64,
    maxCycleMs: u64,
    maxNewTabsPerDay: z.number().int().min(0).max(0xffff_ffff),
    priceScheduleHash: hex32,
    admitBadgeInvalid: z.boolean(),
  })
  .strict()
  .refine((p) => BigInt(p.minCycleMs) <= BigInt(p.maxCycleMs), 'minCycleMs must not exceed maxCycleMs');
export type SellerPolicyJson = z.infer<typeof sellerPolicySchema>;

/**
 * What is wrong with a spec's session key, in plain words: an EVM key (spec §1.2) is a buyer's,
 * under an `eip155:<chain id>` namespace, with a 33-byte expected key, and signs no card (keyd signs
 * cards with ed25519 keys only); an ed25519 key names no namespace and expects 32 bytes.
 */
export function sessionKeySpecProblems(
  k: { readonly role: string; readonly keyType?: string | undefined; readonly namespace?: string | undefined; readonly expectedPublicKey: string | null },
  signCard: boolean,
): string[] {
  const problems: string[] = [];
  if (k.keyType === 'secp256k1') {
    if (k.role !== 'buyer') problems.push(`only a buyer session key may be an EVM (secp256k1) key; a ${k.role} key is ed25519`);
    if (k.namespace === undefined || !isEip155Namespace(k.namespace)) {
      problems.push('an EVM session key needs its namespace, eip155:<chain id> (1 to 32 digits, no leading zero)');
    }
    if (k.expectedPublicKey !== null && k.expectedPublicKey.length !== 66) problems.push('the expected public key of an EVM session key is 33 bytes');
    if (signCard) problems.push('an EVM session key signs no agent card; leave signCard off');
  } else {
    if (k.namespace !== undefined) problems.push('a session key namespace is given only for an EVM (secp256k1) key');
    if (k.expectedPublicKey !== null && k.expectedPublicKey.length !== 64) problems.push('the expected public key of an ed25519 session key is 32 bytes');
  }
  return problems;
}

/** Who the agent is and how it is onboarded. */
export const agentSpecSchema = z
  .object({
    name: z.string().min(1).max(128),
    description: z.string().min(1).max(2048),
    skills: z.array(agentSkillSchema).max(64),
    role: z.enum(['buyer', 'seller', 'operator']),
    owner: address,
    agentWallet: address,
    /** Where the agent's cards are served (`<publicBaseUrl>/cards/<sha256>.json`). */
    publicBaseUrl: z.string().max(2048),
    /** The web app origin that serves the openLine consent page (buyers). */
    webBaseUrl: z.string().max(2048),
    staged: z.boolean(),
    sessionKey: z
      .object({
        name: keyName,
        role: z.enum(['buyer', 'seller', 'attestor', 'ci-attestor']),
        /** Refuse to generate: the key must already be in keyd's directory (attestor keys). */
        mustExist: z.boolean(),
        /** 32 bytes for an ed25519 key, 33 (compressed) for an EVM key. */
        expectedPublicKey: z.union([hex32, hex33]).nullable(),
        /**
         * `secp256k1`: an EVM buyer session key (spec §1.2), bound with an `ethereum-personal-sign`
         * proof under `namespace`. Absent: an ed25519 key (plans saved before EVM keys).
         */
        keyType: z.literal('secp256k1').optional(),
        /** The `eip155:<chain id>` namespace of an EVM key; absent for an ed25519 key. */
        namespace: z.string().max(64).optional(),
      })
      .strict(),
    seller: z.object({ policy: sellerPolicySchema }).strict().nullable(),
    /** Registers with this URI and hash instead of the pre-badge card (CI probes). */
    register: z.object({ uri: z.string().min(1).max(2048), metadataHash: hex32.nullable() }).strict().nullable(),
    services: z.array(agentServiceSchema).max(32),
    /**
     * Sign the badged card with the session key (spec §2.12). Absent in plans saved before card
     * signatures, which read as unsigned.
     */
    signCard: z.boolean().optional(),
    /**
     * Sellers: the handshake bindings the card states (spec §5.1). Absent in plans saved before the
     * A2A binding, and for agents that answer HTTP only.
     */
    handshakeBindings: z.array(z.enum(['http', 'a2a'])).min(1).max(2).optional(),
    /** Which steps run; the others are skipped. */
    steps: z.array(z.enum(STEP_NAMES)).min(1).max(STEP_NAMES.length),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.owner === s.agentWallet) ctx.addIssue({ code: 'custom', message: 'agentWallet must differ from the owner', path: ['agentWallet'] });
    if (s.role === 'seller' && s.seller === null) ctx.addIssue({ code: 'custom', message: 'a seller needs a policy', path: ['seller'] });
    if (s.role !== 'seller' && s.seller !== null) ctx.addIssue({ code: 'custom', message: 'only sellers take a policy', path: ['seller'] });
    if (s.role !== 'seller' && s.handshakeBindings !== undefined) ctx.addIssue({ code: 'custom', message: 'only sellers state handshake bindings', path: ['handshakeBindings'] });
    if (s.handshakeBindings !== undefined && new Set(s.handshakeBindings).size !== s.handshakeBindings.length) {
      ctx.addIssue({ code: 'custom', message: 'handshake bindings repeat', path: ['handshakeBindings'] });
    }
    if (new Set(s.steps).size !== s.steps.length) ctx.addIssue({ code: 'custom', message: 'steps repeat', path: ['steps'] });
    for (const message of sessionKeySpecProblems(s.sessionKey, s.signCard === true)) ctx.addIssue({ code: 'custom', message, path: ['sessionKey'] });
  });
export type AgentSpec = z.infer<typeof agentSpecSchema>;

/** What a Browser Wallet companion page signs and sends for an `awaiting_signature` step. */
export const unsignedPayloadSchema = z
  .object({
    kind: z.literal('UpdateContract'),
    sender: address,
    contract: z.object({ index: u64, subindex: u64 }).strict(),
    receiveName: z.string().max(128),
    amountMicroCcd: u64,
    parameterHex: hex,
    maxContractExecutionEnergy: u64,
  })
  .strict();
export type UnsignedPayload = z.infer<typeof unsignedPayloadSchema>;

export const stepRecordSchema = z
  .object({
    status: z.enum(STEP_STATUSES),
    attempts: z.number().int().min(0).max(1000),
    txHash: hex32.nullable(),
    explorer: z.string().max(256).nullable(),
    blockHash: hex32.nullable(),
    /** The signed transaction while it is in flight: resent as is if it never reached the node. */
    pending: z.object({ transactionHex: hex, expiry: u64 }).strict().nullable(),
    unsigned: unsignedPayloadSchema.nullable(),
    error: z.object({ code: z.string().max(64), message: z.string().max(2048) }).strict().nullable(),
    /** Step facts for the report (consent URL, wallet message, card URL...). Public values only. */
    data: z.record(z.string().max(64), z.string().max(4096)),
    notes: z.array(z.string().max(1024)).max(64),
    updatedAt: z.string().max(64),
  })
  .strict();
export type StepRecord = z.infer<typeof stepRecordSchema>;

const cardRef = z.object({ sha256: hex32, url: z.string().max(2048), stored: z.string().max(4096) }).strict();

export const planSchema = z
  .object({
    format: z.literal(PLAN_FORMAT),
    createdAt: z.string().max(64),
    updatedAt: z.string().max(64),
    network: z.literal('testnet'),
    genesis: hex32,
    cis8004: contract,
    cis8: contract,
    bureau: contract,
    spec: agentSpecSchema,
    tokenId: u64.nullable(),
    /** The bound key: 32 bytes (ed25519) or 33 (an EVM key), and its serialized ExternalKeyId. */
    sessionKey: z.object({ publicKey: z.union([hex32, hex33]), keyIdHex: hex }).strict().nullable(),
    cards: z.object({ initial: cardRef.nullable(), badged: cardRef.nullable() }).strict(),
    steps: z.object({
      register: stepRecordSchema,
      setAgentWallet: stepRecordSchema,
      sessionKey: stepRecordSchema,
      badge: stepRecordSchema,
      role: stepRecordSchema,
    }),
  })
  .strict();
export type Plan = z.infer<typeof planSchema>;

/** The input of {@link createPlan}: a spec with defaults for the optional parts. */
export interface AgentSpecInput extends Omit<AgentSpec, 'webBaseUrl' | 'staged' | 'seller' | 'register' | 'services' | 'steps' | 'sessionKey'> {
  readonly webBaseUrl?: string;
  readonly staged?: boolean;
  readonly seller?: { readonly policy: SellerPolicyJson } | null;
  readonly register?: { readonly uri: string; readonly metadataHash: string | null } | null;
  readonly services?: AgentSpec['services'];
  readonly steps?: readonly StepName[];
  readonly sessionKey: {
    readonly name: string;
    readonly role: AgentSpec['sessionKey']['role'];
    readonly mustExist?: boolean;
    readonly expectedPublicKey?: string | null;
    /** `secp256k1` for an EVM buyer session key; default `ed25519`. */
    readonly keyType?: 'ed25519' | 'secp256k1';
    /** The `eip155:<chain id>` namespace of an EVM key. */
    readonly namespace?: string;
  };
}

function freshStep(now: string, skipped: boolean): StepRecord {
  return {
    status: skipped ? 'skipped' : 'pending',
    attempts: 0,
    txHash: null,
    explorer: null,
    blockHash: null,
    pending: null,
    unsigned: null,
    error: null,
    data: {},
    notes: [],
    updatedAt: now,
  };
}

/**
 * A new plan for `input` against the testnet registries and `bureau`. Refuses an agent wallet equal
 * to the owner (`wallet_is_owner`) and any malformed spec (`plan_invalid`).
 */
export function createPlan(input: AgentSpecInput, opts: { readonly bureau: ContractAddress; readonly now?: Date }): Plan {
  if (input.owner === input.agentWallet) throw new OnboardError('wallet_is_owner', 'the agent wallet must be a different account from the owner');
  const now = (opts.now ?? new Date()).toISOString();
  const defaultSteps: StepName[] = input.role === 'operator' ? ['register', 'setAgentWallet', 'sessionKey', 'badge'] : [...STEP_NAMES];
  const steps = input.steps ?? defaultSteps;
  const spec = {
    ...input,
    publicBaseUrl: normalizeBaseUrl(input.publicBaseUrl),
    webBaseUrl: normalizeBaseUrl(input.webBaseUrl ?? new URL(input.publicBaseUrl).origin),
    staged: input.staged ?? false,
    seller: input.seller ?? null,
    register: input.register ?? null,
    services: input.services ?? [],
    steps: STEP_NAMES.filter((s) => steps.includes(s)),
    sessionKey: {
      name: input.sessionKey.name,
      role: input.sessionKey.role,
      mustExist: input.sessionKey.mustExist ?? false,
      expectedPublicKey: input.sessionKey.expectedPublicKey ?? null,
      // An ed25519 key (the default) is written as before EVM keys: no keyType, no namespace.
      ...(input.sessionKey.keyType === 'secp256k1' ? { keyType: 'secp256k1' as const } : {}),
      ...(input.sessionKey.namespace === undefined ? {} : { namespace: input.sessionKey.namespace }),
    },
  };
  const parsed = agentSpecSchema.safeParse(spec);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OnboardError('plan_invalid', `agent spec: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  const record = (name: StepName): StepRecord => freshStep(now, !parsed.data.steps.includes(name));
  return {
    format: PLAN_FORMAT,
    createdAt: now,
    updatedAt: now,
    network: 'testnet',
    genesis: TESTNET_GENESIS_HEX,
    cis8004: formatContractAddress(TESTNET_CIS8004),
    cis8: formatContractAddress(TESTNET_CIS8),
    bureau: formatContractAddress(opts.bureau),
    spec: parsed.data,
    tokenId: null,
    sessionKey: null,
    cards: { initial: null, badged: null },
    steps: {
      register: record('register'),
      setAgentWallet: record('setAgentWallet'),
      sessionKey: record('sessionKey'),
      badge: record('badge'),
      role: record('role'),
    },
  };
}

/** Parses an untrusted plan document strictly (`plan_invalid` on any deviation). */
export function parsePlan(json: unknown): Plan {
  const parsed = planSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OnboardError('plan_invalid', `plan: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  if (parsed.data.genesis !== TESTNET_GENESIS_HEX) throw new OnboardError('wrong_network', 'the plan is not for testnet');
  return parsed.data;
}

/** The bureau instance a plan names. */
export function planBureau(plan: Plan): ContractAddress {
  return parseContractAddress(plan.bureau);
}

/** Where plans are kept between runs. */
export interface PlanStore {
  load(): Promise<Plan | null>;
  save(plan: Plan): Promise<void>;
}

/** Keeps the plan in memory (tests, dry runs). */
export class MemoryPlanStore implements PlanStore {
  #json: string | null;

  constructor(plan: Plan | null = null) {
    this.#json = plan === null ? null : JSON.stringify(plan);
  }

  async load(): Promise<Plan | null> {
    return this.#json === null ? null : parsePlan(JSON.parse(this.#json));
  }

  async save(plan: Plan): Promise<void> {
    this.#json = JSON.stringify(parsePlan(plan));
  }
}

/** Keeps the plan in one JSON file, replaced atomically (temp file, fsync, rename). */
export class FilePlanStore implements PlanStore {
  readonly file: string;

  constructor(file: string) {
    this.file = path.resolve(file);
  }

  async load(): Promise<Plan | null> {
    let text: string;
    try {
      const stat = await fsp.lstat(this.file);
      if (!stat.isFile()) throw new OnboardError('plan_invalid', `${this.file} is not a regular file`);
      if (stat.size > MAX_PLAN_BYTES) throw new OnboardError('plan_invalid', `${this.file} is larger than ${MAX_PLAN_BYTES} bytes`);
      text = await fsp.readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new OnboardError('plan_invalid', `${this.file} is not JSON`);
    }
    return parsePlan(json);
  }

  async save(plan: Plan): Promise<void> {
    const body = `${JSON.stringify(parsePlan(plan), null, 2)}\n`;
    const dir = path.dirname(this.file);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(this.file)}.${randomBytes(6).toString('hex')}.tmp`);
    const handle = await fsp.open(tmp, 'wx', 0o644);
    try {
      await handle.writeFile(body, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, this.file);
  }
}
