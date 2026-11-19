/**
 * CIS-8004 `register` and `setAgentURI` parameters, composed from @opentab/codec field codecs.
 *
 * @opentab/codec has no encoders for these two entrypoints yet, so they are declared here from the
 * codec's own primitives (`wire`, `externalReference`, `agentMetadataEntry`). Their layout is the
 * live module's embedded schema (contracts/tab_bureau/tests/fixtures/cis8004.schema.bin), which the
 * tests check byte for byte, and onboarding also compares them with the hosted MCP builders.
 */
import {
  type AgentMetadataEntry,
  agentMetadataEntry,
  decodeWith,
  encodeWith,
  type ExternalReference,
  externalReference,
  wire,
} from '@opentab/codec';

export interface RegisterAgentParams {
  agentUri: string | null;
  /** SHA-256 of the card bytes served at `agentUri`. */
  metadataHash: Uint8Array | null;
  externalReference: ExternalReference | null;
  initialMetadata: AgentMetadataEntry[];
}

/** `register`: `agent_uri: Option<String>, metadata_hash: Option<Hash>, external_reference: Option<ExternalReference>, initial_metadata: Vec<u32, MetadataEntry>`. */
export const registerAgentParams = wire.struct<RegisterAgentParams>('RegisterParams', [
  ['agentUri', wire.option(wire.string)],
  ['metadataHash', wire.option(wire.hash)],
  ['externalReference', wire.option(externalReference)],
  ['initialMetadata', wire.vec(agentMetadataEntry, 4)],
]);

export const encodeRegisterAgentParams = (p: RegisterAgentParams): Uint8Array => encodeWith(registerAgentParams, p, 'RegisterParams');
export const decodeRegisterAgentParams = (b: Uint8Array): RegisterAgentParams => decodeWith(registerAgentParams, b, 'RegisterParams');

export interface SetAgentUriParams {
  tokenId: bigint;
  agentUri: string | null;
  metadataHash: Uint8Array | null;
}

/** `setAgentURI`: `token_id: AgentTokenId, agent_uri: Option<String>, metadata_hash: Option<Hash>`. */
export const setAgentUriParams = wire.struct<SetAgentUriParams>('SetAgentURIParams', [
  ['tokenId', wire.agentTokenId],
  ['agentUri', wire.option(wire.string)],
  ['metadataHash', wire.option(wire.hash)],
]);

export const encodeSetAgentUriParams = (p: SetAgentUriParams): Uint8Array => encodeWith(setAgentUriParams, p, 'SetAgentURIParams');
export const decodeSetAgentUriParams = (b: Uint8Array): SetAgentUriParams => decodeWith(setAgentUriParams, b, 'SetAgentURIParams');

/** Receive names of the registry entrypoints onboarding calls. */
export const RECEIVE = Object.freeze({
  register: 'CIS-8004.register',
  setAgentWallet: 'CIS-8004.setAgentWallet',
  setAgentURI: 'CIS-8004.setAgentURI',
  registerExternalKey: 'CIS-8.registerExternalKey',
  registerSeller: 'tab_bureau.registerSeller',
} as const);
