/** Compact JWS decoding for AAuth agent tokens (RFC 7515), strict. */
import { ascii, base64urlDecode, fromUtf8 } from '@opentab/codec';
import { AAuthError } from './errors.js';

export interface DecodedJws {
  readonly header: Readonly<Record<string, unknown>>;
  readonly payload: Readonly<Record<string, unknown>>;
  /** `BASE64URL(header) ‖ "." ‖ BASE64URL(payload)`, the bytes the issuer signed. */
  readonly signingInput: Uint8Array;
  readonly signature: Uint8Array;
}

/** Largest token decoded, in characters. */
export const MAX_TOKEN_CHARS = 8192;

function jsonObject(part: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(fromUtf8(base64urlDecode(part)));
  } catch {
    throw new AAuthError('malformed_token', `the token's ${what} is not base64url JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new AAuthError('malformed_token', `the token's ${what} is not a JSON object`);
  return value as Record<string, unknown>;
}

/** Splits and decodes a compact JWS; does not verify it. Throws an AAuthError `malformed_token`. */
export function decodeJws(token: string): DecodedJws {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS) throw new AAuthError('malformed_token', 'the token is missing or too long');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new AAuthError('malformed_token', 'the token is not a compact JWS');
  const [h, p, s] = parts as [string, string, string];
  let signature: Uint8Array;
  try {
    signature = base64urlDecode(s);
  } catch {
    throw new AAuthError('malformed_token', "the token's signature is not base64url");
  }
  return { header: jsonObject(h, 'header'), payload: jsonObject(p, 'payload'), signingInput: ascii(`${h}.${p}`), signature };
}
