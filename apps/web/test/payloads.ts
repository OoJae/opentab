/** Codec-encoded onboarding parameters and InitRequestV1 payloads for tests. */
import {
  accountAddressFromBase58,
  cis8CanonicalMessage,
  ed25519KeyId,
  type ExternalKeyId,
  encodeRegisterExternalKeyParams,
  encodeRegisterSellerParams,
  encodeSetAgentWalletParams,
  KEY_TYPE_SECP256K1_COMPRESSED,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  PROOF_SCHEME_SOLANA_ED25519,
  secp256k1PublicKey,
  secp256k1SignEip191,
  signCis8Canonical,
  singleKeyAccountSignatures,
  toHex,
  verifyCis8EvmProof,
} from '@opentab/codec';
import { encodeRegisterAgentParams, encodeSetAgentUriParams, type RegisterAgentParams } from '../../../packages/onboard/src/cis8004.js';
import { encodeJsonBase64url } from '../src/lib/base64url.js';
import { AGENT_WALLET, BUREAU_INDEX, EVM_NAMESPACE, EVM_SESSION_PUB, EVM_SESSION_SECRET, NOW, OWNER, SESSION_PUB, SESSION_SEED } from './fakes.js';

export function registerKeyParam(account = OWNER, seed = SESSION_SEED, namespace?: string): string {
  const externalKey = namespace === undefined ? ed25519KeyId(SESSION_PUB) : ed25519KeyId(SESSION_PUB, namespace);
  const signature = signCis8Canonical({ account: accountAddressFromBase58(account), externalKey, proofScheme: PROOF_SCHEME_SOLANA_ED25519 }, seed);
  return toHex(encodeRegisterExternalKeyParams({ externalKey, proof: { scheme: PROOF_SCHEME_SOLANA_ED25519, signature }, metadata: [] }));
}

/**
 * A CIS-8 `ethereum-personal-sign` proof by a TEST-ONLY secp256k1 secret over the canonical bytes
 * (any key id: the bytes are built as CIS-8 builds them): `r‖s` and the `v` (27 or 28) that recovers
 * the key, as keyd's `signCis8Proof` returns it.
 */
export function evmProof(account: string, externalKey: ExternalKeyId, secret = EVM_SESSION_SECRET): Uint8Array {
  const canonical = cis8CanonicalMessage({ account: accountAddressFromBase58(account), externalKey, proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN });
  const rs = secp256k1SignEip191(canonical, secret);
  const withV = (v: number): Uint8Array => Uint8Array.of(...rs, v);
  const key = { ...externalKey, publicKey: secp256k1PublicKey(secret) };
  return verifyCis8EvmProof({ account: accountAddressFromBase58(account), externalKey: key }, withV(27)) ? withV(27) : withV(28);
}

/**
 * `CIS-8.registerExternalKey` binding the TEST-ONLY EVM session key, with its proof for `account`.
 * `patch` builds the malformed ones: another key id or proof scheme in the parameter.
 */
export function evmRegisterKeyParam(
  account = OWNER,
  patch: { readonly externalKey?: Partial<ExternalKeyId>; readonly scheme?: string; readonly signature?: Uint8Array } = {},
): string {
  const externalKey: ExternalKeyId = { namespace: EVM_NAMESPACE, keyType: KEY_TYPE_SECP256K1_COMPRESSED, publicKey: EVM_SESSION_PUB, ...patch.externalKey };
  const signature = patch.signature ?? evmProof(account, externalKey);
  return toHex(encodeRegisterExternalKeyParams({ externalKey, proof: { scheme: patch.scheme ?? PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, signature }, metadata: [] }));
}

export function setWalletParam(wallet = AGENT_WALLET, tokenId = 7n): string {
  return toHex(
    encodeSetAgentWalletParams({
      tokenId,
      newWallet: accountAddressFromBase58(wallet),
      deadline: BigInt(NOW + 600_000),
      signature: singleKeyAccountSignatures(new Uint8Array(64).fill(9)),
    }),
  );
}

/** The card a test registers or pins: its URI and the SHA-256 of its bytes. */
export const CARD_URI = 'https://cards.acme.example/seller/cards/ab.json';
export const CARD_HASH = new Uint8Array(32).fill(0xab);

/** `CIS-8004.register` as @opentab/onboard encodes it for `opentab init` (extra: what it never sets). */
export function registerAgentParam(agentUri: string | null = CARD_URI, extra: Partial<Pick<RegisterAgentParams, 'externalReference' | 'initialMetadata'>> = {}): string {
  return toHex(encodeRegisterAgentParams({ agentUri, metadataHash: CARD_HASH, externalReference: null, initialMetadata: [], ...extra }));
}

/** `CIS-8004.setAgentURI` as @opentab/onboard encodes it for `opentab init`. */
export function setAgentUriParam(tokenId = 9n, agentUri: string | null = CARD_URI): string {
  return toHex(encodeSetAgentUriParams({ tokenId, agentUri, metadataHash: CARD_HASH }));
}

export function registerSellerParam(sellerToken = 9n): string {
  return toHex(
    encodeRegisterSellerParams({
      sellerToken,
      sessionKey: ed25519KeyId(SESSION_PUB),
      policy: {
        maxTabLimit: 50_000_000n,
        minBuyerTier: 0,
        minBuyerK: 0,
        minCycleMs: 60_000n,
        maxCycleMs: 86_400_000n,
        maxNewTabsPerDay: 100,
        priceScheduleHash: new Uint8Array(32).fill(5),
        admitBadgeInvalid: false,
      },
    }),
  );
}

export const proposal = {
  v: 1,
  sessionKey: toHex(SESSION_PUB),
  lineLimit: '100000000',
  perSellerMax: '25000000',
  maxCycleMs: '86400000',
  validUntil: String(NOW + 30 * 86_400_000),
};

/** {@link proposal} for a line that pins the TEST-ONLY EVM session key. */
export const evmProposal = { ...proposal, sessionKey: toHex(EVM_SESSION_PUB), sessionKeyNamespace: EVM_NAMESPACE };

export function initRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    network: 'testnet',
    role: 'seller',
    sender: OWNER,
    agent: '9',
    steps: [
      { kind: 'update', label: 'Register the session key', contract: { index: '12801', subindex: '0' }, receiveName: 'CIS-8.registerExternalKey', maxEnergy: '30000', parameter: registerKeyParam() },
      { kind: 'update', label: 'Set the agent wallet', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.setAgentWallet', maxEnergy: '30000', parameter: setWalletParam(AGENT_WALLET, 9n) },
      { kind: 'update', label: 'Register the agent', contract: { index: '12802', subindex: '0' }, receiveName: 'CIS-8004.register', maxEnergy: '50000', parameter: registerAgentParam() },
      { kind: 'sponsored', label: 'Register as a seller', entrypoint: 'registerSeller', parameter: registerSellerParam() },
    ],
    ...overrides,
  };
}

export const encodeInit = (value: unknown): string => encodeJsonBase64url(value);
export const BUREAU = BUREAU_INDEX;
