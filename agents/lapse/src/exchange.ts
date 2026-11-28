/**
 * The handshake exchanges a drill command sends, kept for its report: the probe's refusal is shown
 * with the exact request it sent, as a curl that sends the same bytes again (the golden path keeps
 * its refusal the same way, `e2e/testnet/src/services.ts` and `evidence.ts`; agents do not import e2e).
 *
 * Only the HTTP binding is recorded: its request is `POST <url>` with these headers and this body,
 * so the curl is exact. Over the A2A binding the hello travels inside a JSON-RPC message the
 * transport builds, so a curl of the hello alone would not be the request that was sent.
 *
 * A replayed hello proves nothing new: the seller refuses its nonce as a replay while the hello is
 * fresh and as expired after (30 s by default). What the bytes still show offline is the hello's
 * signature under the line's pinned session key, the seller and URL it names, and its time.
 */
import type { HandshakeTransport } from '@opentab/handshake';

export interface HandshakeExchange {
  readonly url: string;
  readonly requestBody: string;
  readonly status: number;
  readonly responseBody: string;
  /** When the answer arrived (ms since the epoch). */
  readonly at: number;
}

/** The headers the handshake's `fetchTransport` sends with every hello. */
export const HANDSHAKE_REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json',
  accept: 'application/json',
});

/** Wraps the HTTP binding's transport so every exchange is appended to `out`. */
export function recordingTransport(inner: HandshakeTransport, out: HandshakeExchange[], now: () => number = Date.now): HandshakeTransport {
  return {
    async post(url, body, opts) {
      const res = await inner.post(url, body, opts);
      out.push({ url, requestBody: body, status: res.status, responseBody: new TextDecoder().decode(res.body), at: now() });
      return res;
    },
  };
}

/** Shell-quotes one argument for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A curl command line that sends exactly this POST again. */
export function curlOf(req: { readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly body: string }): string {
  const parts = ['curl', '-sS', '-i', '-X', 'POST'];
  for (const [k, v] of Object.entries(req.headers)) parts.push('-H', shellQuote(`${k}: ${v}`));
  parts.push('--data-binary', shellQuote(req.body), shellQuote(req.url));
  return parts.join(' ');
}
