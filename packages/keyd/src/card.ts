/**
 * A2A Agent Card signatures (spec §2.12, spec/cis8-namespace-ccdtab.md §9): what keyd checks before
 * it signs an agent's card, and the signing input it builds.
 *
 * keyd never signs caller bytes. `signCard` takes the card itself, canonicalizes it with
 * @opentab/codec's `a2aCardPayload` (the A2A v1.0 payload), and signs the JWS signing input under a
 * protected header keyd fixes: `alg` EdDSA, `typ` JOSE and a `kid` naming the signing key's own
 * CIS-8 key id. The input starts with that header's base64url (`eyJ…`), so it can never equal a
 * domain-tagged ccd-tab message (`CCD-TAB/v1/…`) or the CIS-8 canonical message (`CIS-8/v1/…`).
 *
 * keyd signs only an OpenTab agent card for its own network and bureau: the card must be a complete
 * A2A v1.0 card (every REQUIRED member present and non-empty, so every reading of A2A §8.4.1 gives
 * the same payload) whose ccd-tab/v1 extension names this network, this bureau and the agent role
 * the key serves (a buyer key signs a buyer's card, a seller key a seller's, the attestor key the
 * operator's).
 */
import {
  a2aCardProjection,
  cardKid,
  cardProtected,
  cardSigningInput,
  chainIdOfGenesis,
  type ContractAddress,
  type ExternalKeyId,
  jcs,
} from '@opentab/codec';
import { ensure, KeydError } from './errors.js';
import type { KeyRole } from './roles.js';
import type { MessageContext } from './validate.js';

/**
 * Largest card keyd signs, as JCS bytes: room for the signature within the 64 KiB a card may have,
 * and for the request around it within the daemon's 64 KiB message limit.
 */
export const MAX_SIGNED_CARD_BYTES = 60 * 1024;

/** The ccd-tab/v1 extension's URI (agent-kit's `CCD_TAB_EXTENSION_URI`; keyd does not depend on agent-kit). */
const CCD_TAB_EXTENSION_URI = 'urn:ccd-tab:v1';

/** The agent role (`role` in the card's ccd-tab/v1 params) whose card a key of each role may sign. */
export const CARD_ROLE_OF_KEY: Readonly<Partial<Record<KeyRole, 'buyer' | 'seller' | 'operator'>>> = Object.freeze({
  buyer: 'buyer',
  seller: 'seller',
  attestor: 'operator',
});

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
const nonEmptyList = (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0;

/** The REQUIRED members of a2a.proto v1.0.1 that are missing or empty in a projected card. */
function missingRequired(card: Json): string[] {
  const missing: string[] = [];
  for (const k of ['name', 'description', 'version']) if (!nonEmpty(card[k])) missing.push(k);
  if (!isObject(card['capabilities'])) missing.push('capabilities');
  for (const k of ['defaultInputModes', 'defaultOutputModes']) if (!nonEmptyList(card[k])) missing.push(k);
  const ifaces = card['supportedInterfaces'];
  if (!nonEmptyList(ifaces)) missing.push('supportedInterfaces');
  else
    ifaces.forEach((i, n) => {
      for (const k of ['url', 'protocolBinding', 'protocolVersion']) if (!isObject(i) || !nonEmpty(i[k])) missing.push(`supportedInterfaces.${n}.${k}`);
    });
  const skills = card['skills'];
  if (!nonEmptyList(skills)) missing.push('skills');
  else
    skills.forEach((s, n) => {
      for (const k of ['id', 'name', 'description']) if (!isObject(s) || !nonEmpty(s[k])) missing.push(`skills.${n}.${k}`);
      if (!isObject(s) || !nonEmptyList(s['tags'])) missing.push(`skills.${n}.tags`);
    });
  return missing;
}

/**
 * Refuses unless `card` is an OpenTab agent card a key of `role` may sign on this network and bureau
 * (module comment). Returns nothing; the signing input is built from the card as given.
 */
export function checkCard(card: unknown, role: KeyRole, ctx: MessageContext): void {
  ensure(isObject(card), 'invalid_message', 'a card is a JSON object');
  const size = jcs(card).length;
  ensure(size <= MAX_SIGNED_CARD_BYTES, 'invalid_message', `the card is ${size} bytes, over ${MAX_SIGNED_CARD_BYTES}`);
  const signed = a2aCardProjection(card).value;
  const missing = missingRequired(signed);
  ensure(missing.length === 0, 'invalid_message', `not a complete A2A v1.0 card: ${missing.slice(0, 5).join(', ')} missing or empty`);
  const caps = signed['capabilities'] as Json;
  const exts = Array.isArray(caps['extensions']) ? caps['extensions'] : [];
  const ccdTab = exts.filter((e): e is Json => isObject(e) && e['uri'] === CCD_TAB_EXTENSION_URI);
  ensure(ccdTab.length === 1, 'invalid_message', 'the card must declare the ccd-tab/v1 extension (urn:ccd-tab:v1) once');
  const params = (ccdTab[0] as Json)['params'];
  ensure(isObject(params), 'invalid_message', 'the ccd-tab/v1 extension has no params');
  ensure(params['network'] === chainIdOfGenesis(ctx.genesis), 'wrong_network', 'the card is for another network');
  const bureau = params['bureau'];
  ensure(
    isObject(bureau) && bureau['index'] === ctx.bureau.index.toString() && bureau['subindex'] === ctx.bureau.subindex.toString(),
    'wrong_bureau',
    'the card names another bureau',
  );
  const expected = CARD_ROLE_OF_KEY[role];
  if (expected === undefined || params['role'] !== expected) {
    throw new KeydError('role_forbidden', `a ${role} key signs ${expected === undefined ? 'no card' : `only a ${expected}'s card`}, not ${JSON.stringify(params['role'] ?? null)}`);
  }
}

/** What a card signature is made of before the signing: the protected header and the input to sign. */
export interface CardSigningParts {
  /** BASE64URL(UTF8(the fixed protected header)). */
  readonly protected: string;
  readonly signingInput: Uint8Array;
}

/** The protected header naming `keyId` in `cis8` on this network, and the signing input of `card` under it. */
export function cardSigningParts(card: Json, keyId: ExternalKeyId, ctx: MessageContext, cis8: ContractAddress): CardSigningParts {
  const prot = cardProtected(cardKid({ chain: chainIdOfGenesis(ctx.genesis), cis8, keyId }));
  return { protected: prot, signingInput: cardSigningInput(prot, card) };
}
