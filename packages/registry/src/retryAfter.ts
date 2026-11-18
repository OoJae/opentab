/**
 * `Retry-After` (RFC 9110 §10.2.3): either delta-seconds or an HTTP-date. Returns the wait in
 * milliseconds, or `undefined` when the header is absent or unparseable. Waits are capped at
 * `maxMs` so a hostile or broken header cannot park a caller forever.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now(), maxMs = 3_600_000): number | undefined {
  if (value === null || value === undefined) return undefined;
  const v = value.trim();
  if (/^[0-9]+$/.test(v)) return Math.min(Number(v) * 1000, maxMs);
  // HTTP-date (IMF-fixdate and the obsolete forms Date.parse understands).
  if (!/[a-zA-Z]/.test(v)) return undefined;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.min(Math.max(0, at - now), maxMs);
}
