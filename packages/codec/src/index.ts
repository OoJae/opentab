/**
 * @opentab/codec: byte-exact encoders, decoders and signing preimages for ccd-tab/v1.
 * spec/ccd-tab-v1.md is the source of truth for every byte.
 */

export * from './aauth.js';
export * from './address.js';
export * from './agentCard.js';
export {
  ascii,
  bytesEqual,
  CodecError,
  concatBytes,
  fromHex,
  fromUtf8,
  Reader,
  toHex,
  toU64,
  U8_MAX,
  U16_MAX,
  U32_MAX,
  U64_MAX,
  utf8,
  Writer,
} from './bytes.js';
export {
  type AnyFieldCodec,
  type BytesRole,
  type CodecDesc,
  decodeExternalKeyId,
  decodeWith,
  defineMessage,
  type EnumVariantDesc,
  type ExternalKeyId,
  encodeExternalKeyId,
  encodeWith,
  type FieldCodec,
  type MessageCodec,
  type StructFields,
  TOKEN_ID_U64_PREFIX,
  wire,
} from './codec.js';
export * from './constants.js';
export * from './crypto.js';
export * from './events.js';
export * from './evm.js';
export * from './handshake.js';
export * from './messages.js';
export * from './params.js';
export * from './registry.js';
export * from './registry-events.js';
export * from './session.js';
export * from './views.js';
