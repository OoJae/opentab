/**
 * The pure parts of the ERC-8004 scripts (evm-keys.ts, bind-evm-keys.ts, erc8004-register.ts,
 * erc8004-consent.ts): which EVM key belongs to which agent and owner, the Concordium updates they
 * send, the deployment record, and how a plan is printed. infra/test/erc8004Scripts.test.ts tests
 * them. Importing this module runs nothing and reads no key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountAddressFromBase58,
  cis8EvmCanonicalMessage,
  cis8EvmProofDigest,
  encodeCis8EvmRegisterParams,
  encodeExternalKeyId,
  type ExternalKeyId,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
} from '../../packages/codec/src/index.js';
import {
  AGENT_TOKENS,
  BASE_SEPOLIA_CHAIN_ID,
  CONSENT_KEY,
  cis8Reference,
  encodeSetExternalReferenceParams,
  encodeSetMetadataParams,
  IDENTITY_REGISTRY,
  REGISTRY_VERSION,
  REPUTATION_REGISTRY,
} from '../../packages/erc8004-export/src/core.js';
import type { ContractUpdate } from '../../packages/onboard/src/index.js';
import { ACCOUNTS, type AccountName } from './register-agents.js';

export interface EvmKeyDef {
  readonly slug: 'meter' | 'notary' | 'scout';
  /** `~/opentab-keys/<keyName>.evm.json`. */
  readonly keyName: string;
  readonly token: bigint;
  /** The agent's owner, which binds the key in CIS-8 and sets the external reference. */
  readonly owner: AccountName;
  readonly role: string;
}

/** The three EVM keys of Feature A: the sellers' posting keys and Scout's ERC-8004 owner key. */
export const EVM_KEYS: readonly EvmKeyDef[] = [
  { slug: 'meter', keyName: 'meter-erc8004', token: AGENT_TOKENS.meter, owner: 'O1', role: 'posts Meter’s ERC-8004 feedback' },
  { slug: 'notary', keyName: 'notary-erc8004', token: AGENT_TOKENS.notary, owner: 'O1', role: 'posts Notary’s ERC-8004 feedback' },
  { slug: 'scout', keyName: 'scout-erc8004', token: AGENT_TOKENS.scout, owner: 'O2', role: 'owns Scout’s ERC-8004 identity' },
];

/** `--only a,b` → the keys named (all when absent); throws for an unknown name. */
export function selectKeys(only: string | undefined): EvmKeyDef[] {
  if (only === undefined) return [...EVM_KEYS];
  const names = only.split(',').filter((s) => s !== '');
  const unknown = names.filter((n) => !EVM_KEYS.some((k) => k.slug === n));
  if (unknown.length > 0 || names.length === 0) throw new Error(`unknown key in --only: ${unknown.join(', ') || '(none)'}; known: ${EVM_KEYS.map((k) => k.slug).join(', ')}`);
  return EVM_KEYS.filter((k) => names.includes(k.slug));
}

/** The placeholder a dry run shows where the EVM key's 65-byte proof goes (the key is not loaded). */
export const PLACEHOLDER_SIGNATURE = new Uint8Array(65);

export interface BindPlan {
  readonly def: EvmKeyDef;
  readonly ownerAddress: string;
  readonly keyId: ExternalKeyId;
  /** The 217 bytes the EVM key signs (EIP-191 personal_sign). */
  readonly canonical: Uint8Array;
  readonly digest: Uint8Array;
  /** CIS-8 registerExternalKey from the owner (with `signature`, or the placeholder in a dry run). */
  readonly register: ContractUpdate;
  /** CIS-8004 setExternalReference(token, Some(Cis8 key)) from the owner. */
  readonly reference: ContractUpdate;
}

export function bindPlan(def: EvmKeyDef, keyId: ExternalKeyId, signature: Uint8Array | null = null): BindPlan {
  const ownerAddress = ACCOUNTS[def.owner];
  const account = accountAddressFromBase58(ownerAddress);
  const input = { account, externalKey: keyId };
  const sig = signature ?? PLACEHOLDER_SIGNATURE;
  const registerParam =
    signature === null
      ? // The placeholder cannot pass the low-S check, so the dry-run parameter is assembled from its parts.
        placeholderRegisterParams(keyId)
      : encodeCis8EvmRegisterParams(keyId, sig);
  return {
    def,
    ownerAddress,
    keyId,
    canonical: cis8EvmCanonicalMessage(input),
    digest: cis8EvmProofDigest(input),
    register: { sender: ownerAddress, contract: TESTNET_CIS8, receiveName: 'CIS-8.registerExternalKey', parameter: registerParam, amount: 0n },
    reference: {
      sender: ownerAddress,
      contract: TESTNET_CIS8004,
      receiveName: 'CIS-8004.setExternalReference',
      parameter: encodeSetExternalReferenceParams({ tokenId: def.token, externalReference: cis8Reference(keyId) }),
      amount: 0n,
    },
  };
}

function placeholderRegisterParams(keyId: ExternalKeyId): Uint8Array {
  const scheme = new TextEncoder().encode('ethereum-personal-sign');
  const u32 = (n: number) => Uint8Array.of(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255);
  return Uint8Array.from([...encodeExternalKeyId(keyId), ...u32(scheme.length), ...scheme, ...u32(65), ...PLACEHOLDER_SIGNATURE, ...u32(0)]);
}

/** CIS-8004 setMetadata(1492, "opentab.erc8004/v1", value) from Scout's owner. */
export function consentUpdate(value: Uint8Array, owner: string = ACCOUNTS.O2, token: bigint = AGENT_TOKENS.scout): ContractUpdate {
  return { sender: owner, contract: TESTNET_CIS8004, receiveName: 'CIS-8004.setMetadata', parameter: encodeSetMetadataParams({ tokenId: token, key: CONSENT_KEY, value }), amount: 0n };
}

/** Printable lines for one Concordium update (the parameter in full: it holds no secret). */
export function describeUpdate(u: ContractUpdate, note = ''): string[] {
  return [
    `  ${u.receiveName} on <${u.contract.index},${u.contract.subindex}> from ${u.sender}, amount ${u.amount} microCCD${note === '' ? '' : ` (${note})`}`,
    `    parameter (${u.parameter.length} bytes): ${toHex(u.parameter)}`,
  ];
}

/** docs/deployments/erc8004.json. */
export interface Erc8004Deployment {
  readonly network: 'base-sepolia';
  readonly chainId: number;
  readonly identityRegistry: string;
  readonly reputationRegistry: string;
  readonly registryVersion: string;
  readonly agents: readonly Erc8004AgentRecord[];
}

export interface Erc8004AgentRecord {
  readonly slug: string;
  readonly concordiumToken: string;
  readonly agentId: string;
  /** The EVM key that owns the identity. */
  readonly owner: string;
  readonly registerTx: string;
  readonly setAgentUriTx: string | null;
  /** keccak-256 of the registration file the agent URI holds. */
  readonly registrationKeccak256: string | null;
  readonly registeredAt: string;
}

export function deploymentRecord(prev: Erc8004Deployment | null, agent: Erc8004AgentRecord): Erc8004Deployment {
  const others = (prev?.agents ?? []).filter((a) => a.slug !== agent.slug);
  return {
    network: 'base-sepolia',
    chainId: BASE_SEPOLIA_CHAIN_ID,
    identityRegistry: IDENTITY_REGISTRY,
    reputationRegistry: REPUTATION_REGISTRY,
    registryVersion: REGISTRY_VERSION,
    agents: [...others, agent].sort((a, b) => a.slug.localeCompare(b.slug)),
  };
}

/** The recorded ERC-8004 agent id of `slug`, or null. */
export function recordedAgentId(d: Erc8004Deployment | null, slug: string): bigint | null {
  const a = d?.agents.find((x) => x.slug === slug);
  return a === undefined ? null : BigInt(a.agentId);
}

/** docs/deployments/erc8004.json, which erc8004-register.ts --execute writes. */
export const DEPLOYMENT_FILE = join(import.meta.dirname, '..', '..', 'docs', 'deployments', 'erc8004.json');

/** The recorded deployment, or null before the first registration. */
export function loadDeployment(file: string = DEPLOYMENT_FILE): Erc8004Deployment | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  return JSON.parse(text) as Erc8004Deployment;
}

/** The consent's default end: 31 Mar 2027. */
export const DEFAULT_NOT_AFTER = '2027-03-31T00:00:00Z';
