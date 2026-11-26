/**
 * How each tab of the default path was reached, for the record: the handshake binding its openTab
 * followed (spec §5.1) and how many of its paid calls went over MCP (spec §4.1).
 *
 * The binding is an off-chain fact: the chain holds the agreement's hash, not the hello whose
 * `aud.url` names the binding. So the bundle states it in the openTab transaction's label and the
 * companion in a table, and nothing claims it on chain. The MCP count is in the record itself: an
 * MCP call's receipt-log entry is `POST /mcp/tools/<name>` with the JCS of its arguments, which
 * `verify demo` recomputes into the voucher's `request_hash`, and the settlement that pays the calls
 * is checked against the receipts.
 *
 * Pure: tests feed it values.
 */
import { checkMcpTools, parsePrices, toolPrice } from '@opentab/tab-gate';
import { PRICE, PRICES, QUOTE_TOOL, TAB_B } from './config.js';
import { ccd, type TxMeasure } from './evidence.js';
import { autoTargetOf, FRONT_A2A_PATH, frontCard } from './front.js';

/** One tab of the default path: where the buyer dialled, the binding, and its calls by transport. */
export interface TabTransport {
  /** The tab's name in the run: `A`, `B`, `D`. */
  readonly name: string;
  readonly tabId: bigint;
  /** Who the buyer dialled: `seller 1's tab-gate`, `seller 1's agent (TEST ONLY front)`. */
  readonly dialled: string;
  readonly binding: 'http' | 'a2a';
  /** The URL the hello was sent to (its `aud.url`). */
  readonly handshakeUrl: string;
  readonly openTx: string;
  /** The one settlement of the run that paid the tab's calls. */
  readonly settlement: string;
  readonly settledMicroCcd: bigint;
  /** Receipted calls in the tab's receipt log, and those made over MCP. */
  readonly calls: number;
  readonly mcpCalls: number;
}

/** `handshake over A2A`. */
export const bindingText = (binding: 'http' | 'a2a'): string => `handshake over ${binding.toUpperCase()}`;

/** `8 calls, 4 over MCP`. */
export const callsText = (calls: number, mcpCalls: number): string => `${calls} call${calls === 1 ? '' : 's'}, ${mcpCalls} over MCP`;

/**
 * The run's transactions with each default-path tab's openTab label naming its handshake binding
 * and its settlement's label its calls by transport. Other transactions are unchanged.
 */
export function withTransports(txs: readonly TxMeasure[], rows: readonly TabTransport[]): TxMeasure[] {
  return txs.map((t) => {
    const open = rows.find((r) => r.openTx === t.hash && t.kind === 'openTab');
    if (open !== undefined) return { ...t, what: `${t.what}; ${bindingText(open.binding)}` };
    const settled = rows.find((r) => r.settlement === t.hash && t.kind === 'settleTab');
    if (settled !== undefined) return { ...t, what: `${t.what}; ${callsText(settled.calls, settled.mcpCalls)}` };
    return t;
  });
}

/** The companion's section on bindings and MCP. */
export function transportsMarkdown(o: {
  readonly rows: readonly TabTransport[];
  readonly front: { readonly url: string; readonly a2aUrl: string; readonly cardSha256: string };
  readonly relayMs: number | null;
  readonly tool: string;
  /** The optional legs' tabs of a local run (C1, C2, D2), which the table leaves out. */
  readonly legTabs: readonly bigint[];
}): string {
  const rows = o.rows
    .map((r) => `| ${r.name} | ${r.tabId} | ${r.dialled} | ${r.binding.toUpperCase()} (\`${r.handshakeUrl}\`) | ${r.calls - r.mcpCalls} | ${r.mcpCalls} | ${ccd(r.settledMicroCcd)} |`)
    .join('\n');
  // It holds by construction: the legs' clients get no `cards`, so `auto` dials HTTP, and no leg routes a tool call.
  const legs =
    o.legTabs.length === 0
      ? ''
      : `
The optional legs' tabs (${o.legTabs.join(', ')}) are not in this table, and their labels name no binding: their buyers'
clients read no card, so they dial the CI tab-gates' HTTP handshake, and the legs make no MCP calls. Their receipt logs
are in the bundle.
`;
  return `## Handshake bindings and MCP

| Tab | Id | Buyer dialled | Handshake binding (hello \`aud.url\`) | Calls over HTTP | Calls over MCP | Settled (CCD) |
|---|---|---|---|---|---|---|
${rows}

Tab B went through seller 1's agent, a local front on its own origin (\`${o.front.url}\`; TEST ONLY card
\`sha256 ${o.front.cardSha256}\`, served by agent-kit, whose JSON-RPC interface is \`${o.front.a2aUrl}\` and whose
ccd-tab/v1 extension states \`handshakeBindings: ["a2a"]\`). The run read that card and checked that \`auto\` picks A2A
from it; the buyer client was told \`a2a\`, since a client reads a seller's card only from the registry and the CI
sellers' registered cards are placeholders. The agent relayed the hello to seller 1's gate${o.relayMs === null ? '' : ` (${o.relayMs} ms)`},
which answers it because its \`handshakeA2aUrl\` is the agent's endpoint; \`openTab\` on chain is the same as over HTTP.
The tab's calls went through the agent's edge: over HTTP, then as MCP \`tools/call\`s of the gate's \`${o.tool}\` tool, paid
by @opentab/mcp's buyer proxy in process from the same tab (\`Tab.priced\`, the voucher in \`_meta["x402/payment"]\`).
Each MCP receipt was verified by the client, again by the runner from the seller's answer, and its receipt-log entry is
\`POST /mcp/tools/${o.tool}\` with the JCS of its arguments, the request its voucher binds, which \`opentab verify demo\`
recomputes; the settlement paid every call of the tab. The binding is not on chain (the agreement's hash is): the
bundle states it in each openTab label.
${legs}`;
}

/**
 * What the dry run says of tab B, after checking what it can without a chain or a service: the
 * front's card makes `auto` pick A2A at its own `/a2a/v1`, and the MCP tool is priced by the CI
 * price table at {@link PRICE}. Throws when either does not hold.
 */
export function tabBPlan(): string {
  const origin = 'http://127.0.0.1:1';
  const card = JSON.parse(new TextDecoder().decode(frontCard({ sellerToken: 1n, publicUrl: origin }))) as unknown;
  const target = autoTargetOf(card, origin);
  if (target.binding !== 'a2a' || target.url !== `${origin}${FRONT_A2A_PATH}`) throw new Error(`the agent front's card makes auto dial ${target.binding} at ${target.url}, not A2A`);
  const prices = parsePrices(JSON.stringify(PRICES));
  checkMcpTools([QUOTE_TOOL], prices);
  const price = toolPrice(prices, QUOTE_TOOL);
  if (price !== PRICE) throw new Error(`the MCP tool ${QUOTE_TOOL.name} costs ${price}, not ${PRICE}`);
  return (
    `A2A and MCP will run: tab B opens with seller 1 over the handshake's A2A binding at a local agent front (TEST ONLY card, ` +
    `JSON-RPC at ${FRONT_A2A_PATH}, handshakeBindings ["a2a"]), pays ${TAB_B.httpCalls} calls over HTTP through the agent's edge ` +
    `and ${TAB_B.mcpCalls} over MCP (tool ${QUOTE_TOOL.name}, ${ccd(price)} CCD a call, @opentab/mcp's buyer proxy in process), ` +
    'then settles and closes, while tab D waits for its report window'
  );
}
