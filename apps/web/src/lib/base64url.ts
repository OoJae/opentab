/**
 * Hand-over payloads in the URL fragment: base64url (RFC 4648 §5, no padding) of UTF-8 JSON. A
 * browser does not send the fragment when it loads the page, so this site's server never sees it
 * (what the page does with its contents is up to the page). Decoding is strict and size-capped.
 */

/** Longest fragment payload accepted, in base64url characters. */
export const MAX_FRAGMENT_CHARS = 32_768;

export class PayloadError extends Error {
  override readonly name = 'PayloadError';
}

/** base64url of the UTF-8 JSON of `value`. */
export function encodeJsonBase64url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Parses base64url UTF-8 JSON. Throws PayloadError for anything malformed or too large. */
export function decodeJsonBase64url(text: string): unknown {
  if (text.length === 0) throw new PayloadError('the payload is empty');
  if (text.length > MAX_FRAGMENT_CHARS) throw new PayloadError('the payload is too large');
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw new PayloadError('the payload is not base64url');
  let binary: string;
  try {
    binary = atob(text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
  } catch {
    throw new PayloadError('the payload is not base64url');
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  let json: string;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new PayloadError('the payload is not UTF-8');
  }
  try {
    return JSON.parse(json) as unknown;
  } catch {
    throw new PayloadError('the payload is not JSON');
  }
}

/** The value of `name` in a URL fragment such as `#p=abc&x=1`, or null. */
export function fragmentParam(hash: string, name: string): string | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  return params.get(name);
}
