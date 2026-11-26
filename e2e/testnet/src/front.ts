/**
 * Seller 1's agent in front of its tab-gate, TEST ONLY, as e2e/local's `agentFront` and the hosted
 * Meter and Notary run (spec §5.1, §4.1): agent-kit's app on an origin of its own on 127.0.0.1, with
 *
 * - a TEST ONLY card whose JSON-RPC interface is the front's `/a2a/v1` and whose ccd-tab/v1
 *   extension states `handshakeBindings: ["a2a"]`, so a buyer in `auto` that read this card would
 *   dial A2A;
 * - the handshake's A2A extension, relaying each hello to the gate (`gateForward`); the gate answers
 *   it because its `handshakeA2aUrl` is this front's A2A endpoint;
 * - the edge, forwarding the tab routes (terms, `/tab/:id` and its close), the priced routes of the
 *   CI price table and the gate's MCP endpoint (`/mcp`) to the gate.
 *
 * Seller 1's gate keeps its own origin as its public URL, so tabs A and D, the default leg and its
 * reporter dial it directly as before; only tab B goes through the front. An HTTP hello sent to
 * the front is forwarded too, and the gate refuses it (its audience is not one of the gate's URLs):
 * the front's origin answers the handshake over A2A alone, as its card says.
 *
 * The CI sellers' registered cards are placeholders (`https://ci.opentab.invalid/...`, no metadata
 * hash), so no client can pin this card from the registry; the run reads the card the front serves
 * and checks that `auto` would pick A2A from it ({@link autoTargetOf}), then tells the client `a2a`.
 */
import {
  A2A_JSONRPC_PATH,
  AGENT_CARD_WELL_KNOWN_PATH,
  ccdTabExtension,
  createAgentApp,
  edgeForward,
  encodeAgentCard,
  pricedRoutes,
  silentLogger,
} from '@opentab/agent-kit';
import { a2aHandshakeExtension, chooseHandshakeTarget, gateForward, type HandshakeForward, type HandshakeTarget } from '@opentab/handshake';
import { MCP_PATH } from '@opentab/mcp/wire';
import { BUREAU, PRICES } from './config.js';
import { log } from './expect.js';
import { listen } from './services.js';

/** The front's A2A endpoint path (agent-kit's JSON-RPC route). */
export const FRONT_A2A_PATH = A2A_JSONRPC_PATH;

/** The TEST ONLY card of seller `sellerToken`'s agent at `publicUrl` (canonical JCS bytes). */
export function frontCard(o: { readonly sellerToken: bigint; readonly publicUrl: string }): Uint8Array {
  return encodeAgentCard({
    name: `opentab-ci-seller-agent-${o.sellerToken}`,
    description: 'TEST ONLY: the local agent of a CI seller in the testnet golden path; it relays the handshake over A2A and forwards tab routes to the seller tab-gate',
    version: '1.0.0',
    supportedInterfaces: [{ url: `${o.publicUrl}${FRONT_A2A_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {
      // No handshakeUrl: the front's origin answers the handshake over A2A alone.
      extensions: [ccdTabExtension({ bureau: BUREAU, termsUrl: `${o.publicUrl}/.well-known/ccd-tab/terms`, handshakeBindings: ['a2a'] })],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{ id: 'quote', name: 'Quote', description: 'TEST ONLY: quotes, sold over HTTP and MCP on ccd-tab/v1 tabs', tags: ['ci'] }],
  });
}

/** One hello the front's A2A endpoint relayed to the gate, and the status the gate answered. */
export interface FrontRelay {
  readonly status: number;
  readonly ms: number;
}

/** The front's request handler: agent-kit's app over `card`, relaying to and forwarding to `gateUrl`. */
export function frontHandler(o: {
  readonly sellerToken: bigint;
  readonly publicUrl: string;
  readonly gateUrl: string;
  readonly card: Uint8Array;
  /** Every relayed hello is pushed here. */
  readonly relayed: FrontRelay[];
}): (req: Request, env?: unknown) => Response | Promise<Response> {
  const forward = gateForward({ gateUrl: o.gateUrl });
  const counted: HandshakeForward = async (body, headers) => {
    const started = performance.now();
    const res = await forward(body, headers);
    o.relayed.push({ status: res.status, ms: Math.round(performance.now() - started) });
    return res;
  };
  const app = createAgentApp({
    name: `ci-seller-agent-${o.sellerToken}`,
    card: o.card,
    skills: [{ id: 'quote', handle: () => ({ parts: [{ text: 'TEST ONLY: quotes are sold over HTTP and MCP on tabs' }] }) }],
    publicBaseUrl: o.publicUrl,
    a2a: { extensions: [a2aHandshakeExtension(counted)] },
    log: silentLogger,
  });
  app.all('*', edgeForward({ gateUrl: o.gateUrl, priced: pricedRoutes(PRICES), paths: [MCP_PATH] }));
  return (req, env) => app.fetch(req, env);
}

/** What `auto` dials at `origin` given `card`: A2A at the card's endpoint only when it states the A2A binding alone. */
export function autoTargetOf(card: unknown, origin: string): HandshakeTarget {
  return chooseHandshakeTarget('auto', origin, card);
}

export interface AgentFront {
  /** The agent's public origin (buyers dial it for tab B). */
  readonly url: string;
  /** Its A2A endpoint: the gate's `handshakeA2aUrl` and the hello's `aud.url`. */
  readonly a2aUrl: string;
  readonly card: Uint8Array;
  readonly relayed: readonly FrontRelay[];
  /** Starts serving in front of the gate at `gateUrl` (known once the gate listens, after the front). */
  attach(gateUrl: string): void;
  /** Reads the card the front serves, as a buyer would (the well-known path redirects to its hash path). */
  servedCard(): Promise<unknown>;
  close(): Promise<void>;
}

/** Listens on 127.0.0.1 first (the gate needs the URL), answering 503 until {@link AgentFront.attach}. */
export async function startFront(o: { readonly sellerToken: bigint }): Promise<AgentFront> {
  const server = await listen();
  const card = frontCard({ sellerToken: o.sellerToken, publicUrl: server.url });
  const relayed: FrontRelay[] = [];
  const a2aUrl = `${server.url}${FRONT_A2A_PATH}`;
  return {
    url: server.url,
    a2aUrl,
    card,
    relayed,
    attach(gateUrl) {
      server.setHandler(frontHandler({ sellerToken: o.sellerToken, publicUrl: server.url, gateUrl, card, relayed }));
      log('agent front listening (TEST ONLY card)', { seller: o.sellerToken, url: server.url, a2a: a2aUrl, gate: gateUrl, handshakeBindings: ['a2a'] });
    },
    async servedCard() {
      const res = await fetch(`${server.url}${AGENT_CARD_WELL_KNOWN_PATH}`);
      if (!res.ok) throw new Error(`the agent front's card answered ${res.status}`);
      return (await res.json()) as unknown;
    },
    close: () => server.close(),
  };
}
