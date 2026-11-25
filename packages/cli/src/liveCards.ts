/**
 * The live environment's agent-card fetch: https only, through @opentab/registry's SSRF-safe fetch
 * (the host resolved once and pinned to a public address, at most 64 KiB, 5 s and 3 redirects). It
 * is @opentab/onboard's SafeCardFetcher without onboarding: live.ts imports this module on first use,
 * so `verify agents` fetches cards without loading onboarding or the MCP client.
 */
import { fetchAgentCard } from '@opentab/registry';

export async function fetchCard(url: string): Promise<{ ok: true; body: Uint8Array } | { ok: false; error: string }> {
  if (!url.startsWith('https://')) return { ok: false, error: 'card URLs must be https' };
  const res = await fetchAgentCard(url);
  if (res.ok && res.body !== undefined) return { ok: true, body: res.body };
  return { ok: false, error: res.error ?? `HTTP ${res.status ?? '?'}` };
}
