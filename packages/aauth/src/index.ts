/**
 * @opentab/aauth: AAuth agent tokens (AAuth Protocol draft -11) for OpenTab session keys.
 *
 * - Agent side: {@link AAuthAgent} enrols the key at an AAuth agent provider (the Concordium AAuth
 *   provider issues tokens to keys a live CIS-8004 badge links on chain) and signs requests that
 *   present the token; {@link aauthFetch} does it for every request to the given origins. The key
 *   stays in keyd (`signAAuthRequest`).
 * - Verifier side: {@link AAuthVerifier} checks a token and a signed request against a provider's
 *   published keys, with no Concordium code; {@link tabBinding} says whether the agent is a tab's buyer.
 */
export * from './agent.js';
export * from './binding.js';
export * from './errors.js';
export * from './fetch.js';
export * from './jws.js';
export * from './provider.js';
export * from './verify.js';
export { type BareItem, parseDictionary, serializeInnerList, type SfInnerList, type SfItem, type SfMember } from './sfv.js';
