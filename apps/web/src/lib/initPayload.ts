/**
 * `InitRequestV1`: the unsigned work `opentab init` hands to the onboarding companion page in the
 * URL fragment (`/init#p=<base64url JSON>`). The page decodes every parameter it can with
 * @opentab/codec, shows exactly the bytes the wallet will sign, and refuses anything outside the
 * allow-list: only the testnet registries and the configured bureau, only onboarding entrypoints,
 * never attached CCD.
 */
import {
  accountAddressFromBase58,
  bytesEqual,
  type ContractAddress,
  contractAddress,
  decodeRegisterExternalKeyParams,
  decodeRegisterSellerParams,
  decodeSetAgentWalletParams,
  fromHex,
  KEY_TYPE_ED25519,
  PROOF_SCHEME_SOLANA_ED25519,
  SESSION_KEY_NAMESPACE,
  sha256,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  verifyCis8Canonical,
} from '@opentab/codec';
import { z } from 'zod';
import { decodeJsonBase64url, encodeJsonBase64url, PayloadError } from './base64url.js';
import { describeFields } from './fields.js';
import { accountAddress, hexUpTo, text, u64String } from './schemas.js';
import { type LineProposal, lineProposalSchema } from './terms.js';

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
  /** Null when the codec has no decoder for this entrypoint; the raw bytes are shown instead. */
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

function decodeKnown(receiveName: string, parameter: Uint8Array, sender: string): DecodedParameter | null {
  switch (receiveName) {
    case 'CIS-8.registerExternalKey': {
      const p = decodeRegisterExternalKeyParams(parameter);
      if (p.externalKey.keyType !== KEY_TYPE_ED25519 || p.proof.scheme !== PROOF_SCHEME_SOLANA_ED25519) {
        throw new PayloadError('the key registration is not an ed25519 key with a solana-ed25519 proof');
      }
      // Buyers and sellers onboard a session key only; any other namespace (an attestor's, say)
      // would bind the key to this account for something the page does not describe.
      if (p.externalKey.namespace !== SESSION_KEY_NAMESPACE) {
        throw new PayloadError(`the key registration is not a ${SESSION_KEY_NAMESPACE} session key`);
      }
      const ok = verifyCis8Canonical({ account: accountAddressFromBase58(sender), externalKey: p.externalKey, proofScheme: p.proof.scheme }, p.proof.signature);
      if (!ok) throw new PayloadError('the key ownership proof does not verify for this account');
      return { fields: describeFields(p), checks: ['The key ownership proof verifies for this account (CIS-8 canonical message).'] };
    }
    case 'CIS-8004.setAgentWallet': {
      const p = decodeSetAgentWalletParams(parameter);
      // The agent wallet receives payments; it must not be the owner account (as @opentab/onboard
      // and tab_bureau require), or the owner's identity and the agent's earnings are one account.
      if (bytesEqual(p.newWallet, accountAddressFromBase58(sender))) {
        throw new PayloadError('the agent wallet must be a different account from the owner');
      }
      return { fields: describeFields(p), checks: ['The agent wallet is a different account from the owner.'] };
    }
    case 'tab_bureau.registerSeller':
      return { fields: describeFields(decodeRegisterSellerParams(parameter)), checks: [] };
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

  const steps = req.steps.map((step, i): PreparedStep => {
    const where = `step ${i + 1}`;
    if (step.kind === 'openLine') {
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
        return decodeKnown(receiveName, parameter, req.sender);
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
