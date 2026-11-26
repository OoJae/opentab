/**
 * Serves A2A JSON-RPC where the served card says it is. agent-kit mounts the endpoint at
 * `/a2a/v1`; a card built elsewhere (onboarding's builder defaults to `<base>/a2a`) may name
 * another path on the same origin, and that path must answer too, with the same extensions.
 */
import type { AgentApp } from '../http/app.js';
import type { Logger } from '../http/log.js';
import { A2A_JSONRPC_PATH, jsonRpcInterface, parseAgentCard } from './card.js';
import { type A2aExtension, type A2aSkill, a2aRoute } from './jsonrpc.js';

/** Mounts the A2A endpoint at the card's JSON-RPC interface path when it differs from `/a2a/v1`. */
export function mountCardA2aPath(
  app: AgentApp,
  cardBytes: Uint8Array,
  skills: readonly A2aSkill[],
  publicBaseUrl: string,
  log?: Logger,
  extensions?: readonly A2aExtension[],
): string | null {
  const parsed = parseAgentCard(cardBytes);
  if (!parsed.ok) throw new TypeError(`invalid agent card: ${parsed.issues.join('; ')}`);
  const iface = jsonRpcInterface(parsed.card);
  if (iface === undefined) return null;
  const url = new URL(iface.url);
  if (url.origin !== new URL(publicBaseUrl).origin) return null;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === A2A_JSONRPC_PATH || path === '/') return null;
  a2aRoute(app, {
    skills,
    card: parsed.card,
    path,
    ...(log === undefined ? {} : { log }),
    ...(extensions === undefined ? {} : { extensions }),
  });
  return path;
}
