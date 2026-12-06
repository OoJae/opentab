/**
 * `InitRequestV1`: the unsigned work `opentab init` hands to the onboarding companion page in the
 * URL fragment (`/init#p=<base64url JSON>`). The page decodes every parameter it can, shows exactly
 * the bytes the wallet will sign, and refuses anything outside the allow-list: only the testnet
 * registries and the configured bureau, only onboarding entrypoints, never attached CCD.
 *
 * Every call but `CIS-8004.setMetadata` is decoded: CIS-8's registerExternalKey (an ed25519 session
 * key, or a buyer's EVM session key, with a proof that must verify for the sender), CIS-8004's
 * setAgentWallet and tab_bureau's registerSeller with @opentab/codec, CIS-8004's `register` and
 * `setAgentURI` with @opentab/onboard's own codecs (packages/onboard/src/cis8004.ts, the bytes
 * `opentab init` builds; imported by path, as it needs nothing but @opentab/codec). A parameter
 * that does not decode as its call is refused.
 *
 * Everything in the link, the labels included, is the link's claim. The page names each step by
 * its call ({@link callTitle}, from `receiveName`), not by the link's label, and shows the label
 * only as the link's words: a forged link cannot put a reassuring title over another call.
 *
 * Every call that acts on an existing agent (setAgentWallet, setAgentURI, setMetadata,
 * registerSeller, openLine) must name the agent the link names, and a link that names no agent may
 * not carry one: `opentab init` names the agent in every link after `register`. A card URI is
 * shown only if it is a plain https URL in printable ASCII, as @opentab/onboard builds them (no
 * credentials, no control, bidi or other hidden characters that would make it read as another URI).
 */
import {
  accountAddressFromBase58,
  bytesEqual,
  type ContractAddress,
  contractAddress,
  decodeRegisterExternalKeyParams,
  decodeRegisterSellerParams,
  decodeSetAgentWalletParams,
  evmAddress,
  fromHex,
  isEip155Namespace,
  KEY_TYPE_ED25519,
  KEY_TYPE_SECP256K1_COMPRESSED,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  PROOF_SCHEME_SOLANA_ED25519,
  type RegisterExternalKeyParams,
  SESSION_KEY_NAMESPACE,
  sessionKeyScheme,
  sha256,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  verifyCis8Canonical,
  verifyCis8EvmProof,
} from '@opentab/codec';
import { z } from 'zod';
import { decodeRegisterAgentParams, decodeSetAgentUriParams } from '../../../../packages/onboard/src/cis8004.js';
import { decodeJsonBase64url, encodeJsonBase64url, PayloadError } from './base64url.js';
import { describeFields } from './fields.js';
import { accountAddress, hexUpTo, text, u64String } from './schemas.js';
import { type LineProposal, lineProposalSchema, proposalKeyProblem } from './terms.js';

/** Most energy an onboarding update may reserve. */
export const MAX_UPDATE_ENERGY = 1_000_000n;

/** Contract updates the page lets the wallet send, by receive name. */
export const ALLOWED_UPDATES: ReadonlySet<string> = new Set([
  'CIS-8004.register',
  'CIS-8004.setAgentURI',
  'CIS-8004.setAgentWallet',
  'CIS-8004.setMetadata',
  'CIS-8.registerExternalKey',
  'tab_bureau.registerSeller',
]);

const label = text(120).min(1);

/**
 * What the page calls each step, by its call: the same words `opentab init` labels its links with
 * (packages/cli/src/commands/initLink.ts `companionLabel`; a test checks they match, so a link the
 * CLI printed shows no second label), but taken from the call, never from the link.
 */
const CALL_TITLES: Readonly<Record<string, string>> = {
  'CIS-8004.register': 'Register the agent in the CIS-8004 registry',
  'CIS-8004.setAgentWallet': 'Set the agent wallet (with the wallet’s proof)',
  'CIS-8004.setAgentURI': 'Pin the badged card',
  'CIS-8004.setMetadata': 'Set the agent’s registry metadata',
  'CIS-8.registerExternalKey': 'Bind the session key in CIS-8',
  'tab_bureau.registerSeller': 'Register as a seller in tab_bureau',
};

/** The page's title for a step, from its call (an allow-listed receive name) or its kind. */
export function callTitle(step: Pick<UpdateStep, 'kind' | 'receiveName'> | Pick<SponsoredStep, 'kind' | 'entrypoint'> | Pick<OpenLineStep, 'kind'>): string {
  if (step.kind === 'openLine') return 'Open the credit line';
  const receiveName = step.kind === 'update' ? step.receiveName : `tab_bureau.${step.entrypoint}`;
  return CALL_TITLES[receiveName] ?? receiveName;
}

const updateStep = z.strictObject({
  kind: z.literal('update'),
  label,
  contract: z.strictObject({ index: u64String, subindex: u64String }),
  receiveName: z.string().max(100),
  maxEnergy: u64String,
  /** Lowercase hex of the codec-encoded parameter. */
  parameter: hexUpTo(65_535),
});

const sponsoredStep = z.strictObject({
  kind: z.literal('sponsored'),
  label,
  entrypoint: z.literal('registerSeller'),
  parameter: hexUpTo(65_535),
});

const openLineStep = z.strictObject({
  kind: z.literal('openLine'),
  label,
  buyerToken: u64String,
  proposal: lineProposalSchema,
});

export const initRequestSchema = z.strictObject({
  v: z.literal(1),
  network: z.literal('testnet'),
  role: z.enum(['buyer', 'seller']),
  /** The owner account that must sign every step. */
  sender: accountAddress,
  /** The agent being onboarded, when it is already registered. */
  agent: u64String.optional(),
  steps: z.array(z.discriminatedUnion('kind', [updateStep, sponsoredStep, openLineStep])).min(1).max(8),
});
export type InitRequest = z.infer<typeof initRequestSchema>;

export interface DecodedParameter {
  /** Decoded fields as `[path, value]`. */
  readonly fields: readonly (readonly [string, string])[];
  /** Extra checks the page ran on the decoded parameter. */
  readonly checks: readonly string[];
}

interface StepBase {
  /** The link's own words for the step: shown as such, never as the step's title ({@link callTitle}). */
  readonly label: string;
}

export interface UpdateStep extends StepBase {
  readonly kind: 'update';
  readonly contract: ContractAddress;
  readonly receiveName: string;
  readonly maxEnergy: bigint;
  readonly parameter: Uint8Array;
  /** SHA-256 of the parameter bytes (hex), to compare with what the CLI printed. */
  readonly fingerprint: string;
  /** Null when the page has no decoder for this entrypoint (only `CIS-8004.setMetadata`); the raw bytes are shown instead. */
  readonly decoded: DecodedParameter | null;
}

export interface SponsoredStep extends StepBase {
  readonly kind: 'sponsored';
  readonly entrypoint: 'registerSeller';
  readonly parameter: Uint8Array;
  readonly fingerprint: string;
  readonly decoded: DecodedParameter;
}

export interface OpenLineStep extends StepBase {
  readonly kind: 'openLine';
  readonly buyerToken: string;
  readonly proposal: LineProposal;
  /** Path of the line consent page with the proposal in its fragment. */
  readonly href: string;
}

export type PreparedStep = UpdateStep | SponsoredStep | OpenLineStep;

export interface PreparedInit {
  readonly role: 'buyer' | 'seller';
  readonly sender: string;
  readonly agent: string | null;
  readonly steps: readonly PreparedStep[];
}

/** Calls that act on an agent that is already registered: a link carrying one must name the agent. */
const AGENT_CALLS: ReadonlySet<string> = new Set(['CIS-8004.setAgentWallet', 'CIS-8004.setAgentURI', 'CIS-8004.setMetadata', 'tab_bureau.registerSeller']);

/** The check that a call names the agent the link names (prepareInit refuses an agent call in a link that names none). */
function sameAgent(tokenId: bigint, agent: string | undefined): string[] {
  if (agent === undefined) throw new PayloadError('the link names no agent, but this call is for one');
  if (tokenId.toString() !== agent) throw new PayloadError(`the call is for agent #${tokenId}, not agent #${agent}, the one this link onboards`);
  return [`The call is for agent #${agent}, the agent this link onboards.`];
}

/** Longest card URI accepted: the bound /agents.json puts on an agent_uri (OpenTab's are short https URLs). */
const MAX_CARD_URI_CHARS = 4096;

/**
 * The checks on a card URI a register or setAgentURI call pins: present, printable ASCII (so no
 * control, bidi or look-alike characters can make it read as another URI), https and without
 * credentials, as @opentab/onboard's `cardUrl` builds every one `opentab init` pins.
 */
function cardUriChecks(agentUri: string | null): string[] {
  if (agentUri === null) throw new PayloadError('the call pins no card URI; opentab init always pins one');
  if (agentUri.length > MAX_CARD_URI_CHARS || !/^[\x21-\x7e]+$/.test(agentUri)) {
    throw new PayloadError('the card URI has characters other than printable ASCII (spaces, control, bidi or non-ASCII characters), so it may not read as the URI it pins');
  }
  let url: URL;
  try {
    url = new URL(agentUri);
  } catch {
    throw new PayloadError('the card URI is not a URL');
  }
  if (url.protocol !== 'https:') throw new PayloadError('the card URI is not an https URL');
  if (url.username !== '' || url.password !== '') throw new PayloadError('the card URI carries credentials');
  return ['The card URI is a plain https URL in printable ASCII, shown exactly as it will be pinned.'];
}

/**
 * The checks on a session key registration (`CIS-8.registerExternalKey`). Buyers and sellers
 * onboard a session key only, so any other namespace (an attestor's, say) would bind the key to this
 * account for something the page does not describe. The key is either
 *  - ed25519 under `ccdtab:session-v1` with a `solana-ed25519` proof, or
 *  - for a buyer only, an EVM key (`secp256k1-compressed`, 33 bytes) under `eip155:<chain id>` with
 *    an `ethereum-personal-sign` proof (spec §1.2): a seller's session key stays ed25519.
 * Either way the proof must verify for the signing account.
 */
function keyRegistrationChecks(p: RegisterExternalKeyParams, sender: string, role: InitRequest['role']): string[] {
  const key = p.externalKey;
  const account = accountAddressFromBase58(sender);
  if (key.keyType === KEY_TYPE_SECP256K1_COMPRESSED) {
    if (role !== 'buyer') throw new PayloadError('only a buyer binds an EVM (secp256k1) session key; a seller session key is ed25519');
    if (!isEip155Namespace(key.namespace)) throw new PayloadError('the EVM key registration is not under an eip155:<chain id> namespace');
    if (p.proof.scheme !== PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN) throw new PayloadError('the EVM key registration does not carry an ethereum-personal-sign proof');
    if (sessionKeyScheme(key) !== 'secp256k1') throw new PayloadError('the EVM key is not a 33-byte compressed secp256k1 key starting 02 or 03');
    if (!verifyCis8EvmProof({ account, externalKey: key }, p.proof.signature)) throw new PayloadError('the key ownership proof does not verify for this account');
    return [
      'The key ownership proof (ethereum-personal-sign) verifies for this account (CIS-8 canonical message).',
      `The key is an EVM session key under ${key.namespace}, address ${evmAddress(key.publicKey)}: it signs ccd-tab messages with EIP-191 personal_sign.`,
    ];
  }
  if (key.keyType !== KEY_TYPE_ED25519 || p.proof.scheme !== PROOF_SCHEME_SOLANA_ED25519) {
    throw new PayloadError('the key registration is not an ed25519 key with a solana-ed25519 proof');
  }
  if (key.namespace !== SESSION_KEY_NAMESPACE) throw new PayloadError(`the key registration is not a ${SESSION_KEY_NAMESPACE} session key`);
  if (!verifyCis8Canonical({ account, externalKey: key, proofScheme: p.proof.scheme }, p.proof.signature)) {
    throw new PayloadError('the key ownership proof does not verify for this account');
  }
  return ['The key ownership proof verifies for this account (CIS-8 canonical message).'];
}

function decodeKnown(receiveName: string, parameter: Uint8Array, req: Pick<InitRequest, 'sender' | 'agent' | 'role'>): DecodedParameter | null {
  const { sender, agent } = req;
  switch (receiveName) {
    case 'CIS-8.registerExternalKey': {
      const p = decodeRegisterExternalKeyParams(parameter);
      return { fields: describeFields(p), checks: keyRegistrationChecks(p, sender, req.role) };
    }
    case 'CIS-8004.setAgentWallet': {
      const p = decodeSetAgentWalletParams(parameter);
      // The agent wallet receives payments; it must not be the owner account (as @opentab/onboard
      // and tab_bureau require), or the owner's identity and the agent's earnings are one account.
      if (bytesEqual(p.newWallet, accountAddressFromBase58(sender))) {
        throw new PayloadError('the agent wallet must be a different account from the owner');
      }
      return { fields: describeFields(p), checks: [...sameAgent(p.tokenId, agent), 'The agent wallet is a different account from the owner.'] };
    }
    case 'CIS-8004.register': {
      // The agent_uri and card hash the new agent is registered with, as the wallet will send them.
      const p = decodeRegisterAgentParams(parameter);
      // opentab init registers with the card alone: anything else is a call it never prints.
      if (p.externalReference !== null || p.initialMetadata.length > 0) {
        throw new PayloadError('the registration carries an external reference or initial metadata, which opentab init never sets');
      }
      return { fields: describeFields(p), checks: cardUriChecks(p.agentUri) };
    }
    case 'CIS-8004.setAgentURI': {
      // The card this pins: the URI and the hash its bytes must have. Check them before signing.
      const p = decodeSetAgentUriParams(parameter);
      return { fields: describeFields(p), checks: [...sameAgent(p.tokenId, agent), ...cardUriChecks(p.agentUri)] };
    }
    case 'tab_bureau.registerSeller': {
      const p = decodeRegisterSellerParams(parameter);
      return { fields: describeFields(p), checks: sameAgent(p.sellerToken, agent) };
    }
    default:
      return null;
  }
}

function contractFor(receiveName: string, bureau: ContractAddress): ContractAddress {
  const name = receiveName.split('.')[0];
  if (name === 'CIS-8004') return TESTNET_CIS8004;
  if (name === 'CIS-8') return TESTNET_CIS8;
  return bureau;
}

/** Decodes, checks and prepares an `#p=` fragment value. Throws PayloadError with a plain reason. */
export function prepareInit(fragmentValue: string, bureauIndex: bigint): PreparedInit {
  const parsed = initRequestSchema.safeParse(decodeJsonBase64url(fragmentValue));
  if (!parsed.success) throw new PayloadError('the onboarding payload does not match InitRequestV1');
  const req = parsed.data;
  const bureau = contractAddress(bureauIndex, 0n);

  // A link that names no agent may not act on one: opentab init names the agent in every link
  // after `register`, so such a link was not printed by it, and nothing would tie the call's token
  // to the agent the owner is onboarding.
  if (req.agent === undefined) {
    const i = req.steps.findIndex((step) =>
      step.kind === 'openLine' ? true : AGENT_CALLS.has(step.kind === 'sponsored' ? `tab_bureau.${step.entrypoint}` : step.receiveName),
    );
    if (i >= 0) throw new PayloadError(`step ${i + 1}: the link names no agent, but this step acts on one (opentab init names the agent in every link after register)`);
  }

  const steps = req.steps.map((step, i): PreparedStep => {
    const where = `step ${i + 1}`;
    if (step.kind === 'openLine') {
      if (step.buyerToken !== req.agent) throw new PayloadError(`${where}: the line is for agent #${step.buyerToken}, not agent #${req.agent ?? ''}, the one this link onboards`);
      const keyProblem = proposalKeyProblem(step.proposal);
      if (keyProblem !== null) throw new PayloadError(`${where}: the line proposal's session key is not usable: ${keyProblem}`);
      return {
        kind: 'openLine',
        label: step.label,
        buyerToken: step.buyerToken,
        proposal: step.proposal,
        href: `/line/${step.buyerToken}#p=${encodeJsonBase64url(step.proposal)}`,
      };
    }
    const parameter = fromHex(step.parameter);
    const fingerprint = toHex(sha256(parameter));
    const decode = (receiveName: string): DecodedParameter | null => {
      try {
        return decodeKnown(receiveName, parameter, req);
      } catch (e) {
        throw new PayloadError(`${where}: ${e instanceof PayloadError ? e.message : `the parameter does not decode as ${receiveName}`}`);
      }
    };
    if (step.kind === 'sponsored') {
      const decoded = decode(`tab_bureau.${step.entrypoint}`);
      if (decoded === null) throw new PayloadError(`${where}: no decoder for ${step.entrypoint}`);
      return { kind: 'sponsored', label: step.label, entrypoint: step.entrypoint, parameter, fingerprint, decoded };
    }
    if (!ALLOWED_UPDATES.has(step.receiveName)) throw new PayloadError(`${where}: ${step.receiveName} is not an onboarding call this page sends`);
    const contract = contractAddress(BigInt(step.contract.index), BigInt(step.contract.subindex));
    const expectedContract = contractFor(step.receiveName, bureau);
    if (contract.index !== expectedContract.index || contract.subindex !== expectedContract.subindex) {
      throw new PayloadError(`${where}: ${step.receiveName} must go to <${expectedContract.index},${expectedContract.subindex}>`);
    }
    const maxEnergy = BigInt(step.maxEnergy);
    if (maxEnergy === 0n || maxEnergy > MAX_UPDATE_ENERGY) throw new PayloadError(`${where}: the energy limit is out of range`);
    return { kind: 'update', label: step.label, contract, receiveName: step.receiveName, maxEnergy, parameter, fingerprint, decoded: decode(step.receiveName) };
  });

  return { role: req.role, sender: req.sender, agent: req.agent ?? null, steps };
}

/** What the page says of the link's agent: its token, the step that registers it, or that the link names none. */
export function agentText(init: Pick<PreparedInit, 'agent' | 'steps'>): string {
  if (init.agent !== null) return `#${init.agent}`;
  const register = init.steps.findIndex((step) => step.kind === 'update' && step.receiveName === 'CIS-8004.register');
  return register >= 0 ? `a new agent, registered in step ${register + 1}` : 'none named by the link';
}
