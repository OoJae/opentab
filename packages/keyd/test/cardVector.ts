/**
 * Builds spec/vectors/offchain/AgentCardSignatureV1.json (spec §2.12) from fixed TEST-ONLY inputs,
 * by signing each case's card with keyd's own `signCard` (an in-process core holding the case's
 * seed). `cardVector.test.ts` checks the committed file against this build and rewrites it with
 * `UPDATE_CARD_VECTOR=1`. The seeds follow spec/vectors' convention:
 * `seed(x) = SHA-256("opentab test-only seed: " ‖ x)`.
 */
import {
  a2aCardProjection,
  ATTESTOR_KEY_NAMESPACE,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  encodeExternalKeyId,
  fromUtf8,
  jcsString,
  parseCardKid,
  SESSION_KEY_NAMESPACE,
  sha256,
  TESTNET_CAIP2,
  testnetGenesis,
  toHex,
  utf8,
  withCardSignature,
  base64urlDecode,
  cardSigningInput,
} from '@opentab/codec';
import { LocalKeyring } from '../src/local.js';
import type { KeyRole } from '../src/roles.js';

export const CARD_VECTOR_FILE = new URL('../../../spec/vectors/offchain/AgentCardSignatureV1.json', import.meta.url);

/** `seed(x)` of spec/vectors/README.md. */
export const vectorSeed = (label: string): Uint8Array => sha256(utf8(`opentab test-only seed: ${label}`));

const BUREAU = contractAddress(13064n, 0n);
const BUREAU_JSON = { index: '13064', subindex: '0' };
/** A fixed clock: signCard reads none, but keyd's core wants one. */
const NOW = 1_795_521_600_000;

/** An OpenTab card as onboarding builds it (badge omitted for brevity), before it is signed. */
function card(input: { name: string; host: string; role: 'seller' | 'operator'; skills: { id: string; name: string; description: string; tags: string[] }[]; token: number }) {
  const base = `https://${input.host}`;
  const ccdTab: Record<string, unknown> = {
    binding: 'ccd-tab/v1',
    network: TESTNET_CAIP2,
    bureau: BUREAU_JSON,
    sessionKeyNamespace: SESSION_KEY_NAMESPACE,
    assets: ['CCD'],
    role: input.role,
    ...(input.role === 'seller' ? { handshakeUrl: `${base}/.well-known/ccd-tab/handshake`, termsUrl: `${base}/.well-known/ccd-tab/terms` } : {}),
  };
  return {
    name: input.name,
    description: `${input.name}: a TEST-ONLY card for the AgentCardSignatureV1 vector.`,
    supportedInterfaces: [{ url: `${base}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [{ uri: 'urn:ccd-tab:v1', description: 'Pays and accepts metered calls on ccd-tab/v1 tabs (Concordium testnet)', required: false, params: ccdTab }],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: input.skills,
    registrations: [{ agentId: input.token, agentRegistry: `${TESTNET_CAIP2}:12802.0` }],
    ...(input.role === 'seller' ? { services: [{ name: 'api', endpoint: `${base}/v1` }] } : {}),
  };
}

interface CaseInput {
  readonly name: string;
  readonly seedLabel: string;
  readonly role: KeyRole;
  readonly card: Record<string, unknown>;
}

const CASES: readonly CaseInput[] = [
  {
    name: "AgentCardSignatureV1/1 a seller's card, signed by its ccdtab:session-v1 key",
    seedLabel: 'vectors:card-seller-session',
    role: 'seller',
    card: card({
      name: 'Vector Seller',
      host: 'seller.example.org',
      role: 'seller',
      skills: [{ id: 'ask', name: 'Ask', description: 'A question about registry data.', tags: ['registry', 'query'] }],
      token: 1311,
    }),
  },
  {
    name: "AgentCardSignatureV1/2 the operator's card, signed by its ccdtab:attestor-v1 key",
    seedLabel: 'vectors:card-operator-attestor',
    role: 'attestor',
    card: card({
      name: 'Vector Operator',
      host: 'operator.example.org',
      role: 'operator',
      skills: [{ id: 'explain-standing', name: 'Explain standing', description: 'Explains payment standing from public facts.', tags: ['standing'] }],
      token: 1312,
    }),
  },
];

export interface CardVectorCase {
  readonly name: string;
  readonly signer_seed: string;
  readonly public_key: string;
  /** hex(serialize(ExternalKeyId)): what `ownerOfKey` takes. */
  readonly key_id: string;
  readonly kid: string;
  /** The card before it is signed. */
  readonly card: Record<string, unknown>;
  /** Members of `card` outside the A2A v1.0 schema: not covered by the signature. */
  readonly unsigned_members: readonly string[];
  /** The JWS payload: JCS of the card's A2A v1.0 projection, as text. */
  readonly payload: string;
  readonly protected_header: string;
  readonly protected: string;
  /** hex(SHA-256(JWS signing input)): keyd's audit `messageHash`. */
  readonly signing_input_sha256: string;
  readonly signature: string;
  /** JCS text of the signed card (`card` with `signatures: [{ protected, signature }]`). */
  readonly signed_card: string;
  /** hex(SHA-256(UTF-8 of signed_card)): the `metadata_hash` that pins it. */
  readonly signed_card_sha256: string;
}

export interface CardVectorFile {
  readonly message: 'AgentCardSignatureV1';
  readonly spec: string;
  readonly generated_by: string;
  readonly cases: readonly CardVectorCase[];
}

export async function buildCardVector(): Promise<CardVectorFile> {
  const cases: CardVectorCase[] = [];
  for (const c of CASES) {
    const seed = vectorSeed(c.seedLabel);
    const ring = await LocalKeyring.open({ keys: [{ name: 'agent', role: c.role, seed }], bureau: BUREAU, genesis: testnetGenesis(), now: () => NOW });
    try {
      const sig = await ring.core.signCard('agent', c.card);
      const publicKey = ed25519PublicKey(seed);
      const namespace = c.role === 'attestor' ? ATTESTOR_KEY_NAMESPACE : SESSION_KEY_NAMESPACE;
      const header = JSON.parse(fromUtf8(base64urlDecode(sig.protected))) as { kid: string };
      // The kid must name this case's key: a mismatch is a builder bug, not a vector.
      if (toHex(encodeExternalKeyId(parseCardKid(header.kid).keyId)) !== toHex(encodeExternalKeyId(ed25519KeyId(publicKey, namespace)))) {
        throw new Error(`${c.name}: the kid names another key`);
      }
      const signed = jcsString(withCardSignature(c.card, sig));
      cases.push({
        name: c.name,
        signer_seed: toHex(seed),
        public_key: toHex(publicKey),
        key_id: toHex(encodeExternalKeyId(ed25519KeyId(publicKey, namespace))),
        kid: header.kid,
        card: c.card,
        unsigned_members: a2aCardProjection(c.card).unknownMembers,
        payload: jcsString(a2aCardProjection(c.card).value),
        protected_header: fromUtf8(base64urlDecode(sig.protected)),
        protected: sig.protected,
        signing_input_sha256: toHex(sha256(cardSigningInput(sig.protected, c.card))),
        signature: sig.signature,
        signed_card: signed,
        signed_card_sha256: toHex(sha256(utf8(signed))),
      });
    } finally {
      await ring.close();
    }
  }
  return {
    message: 'AgentCardSignatureV1',
    spec: 'spec/ccd-tab-v1.md §2.12, spec/cis8-namespace-ccdtab.md §9',
    generated_by:
      'TS-generated by packages/keyd/test/cardVector.ts (UPDATE_CARD_VECTOR=1), not by the Rust contract tests: the contract never sees this message. Checked by packages/codec, packages/keyd and packages/registry. TEST-ONLY seeds.',
    cases,
  };
}
