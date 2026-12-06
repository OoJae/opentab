/**
 * Tab B of the golden path with the runner's own parts, against e2e/local's fake bureau (TEST ONLY;
 * only the chain is faked, everything else is real code over HTTP on 127.0.0.1):
 *
 * - seller 1's agent front (front.ts) in front of a real tab-gate that answers its A2A hellos
 *   (`handshakeA2aUrl`) and serves the `quote` tool (`mcp`), configured as `startGate` does;
 * - the buyer client over the A2A binding, its fetch recording the wire and routing tool calls
 *   (services.ts `recordingFetch` over `mcpRoutingFetch`);
 * - @opentab/mcp's buyer proxy in process with an MCP host (mcpBuyer.ts), one of whose calls keyd
 *   refuses `unavailable` once (made again and paid, as on testnet);
 * - the receipt log the bundle gets (evidence.ts), which the verify kit's offline rules accept.
 *
 * The testnet run does the same against the live bureau; this is how its tab B is checked without
 * sending a transaction.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { OpenTabClient, Tab } from '@opentab/client';
import { agentTokenAddress, jcs, TESTNET_CIS8004, toHex } from '@opentab/codec';
import { BUREAU, CCD, GENESIS, type Loop, startLoop } from '@opentab/e2e-local';
import { fetchTransport, HANDSHAKE_PATH, HandshakeError, HandshakeInitiator } from '@opentab/handshake';
import { KeydError, LocalKeyring } from '@opentab/keyd';
import type { SellerTools } from '@opentab/mcp';
import { HttpRelayClient, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices, type TabGate } from '@opentab/tab-gate';
import { verifyReceipts } from '@useopentab/cli';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRICE, PRICES, QUOTE_TOOL, TAB_B } from '../src/config.js';
import { mcpCallsOf, receiptLog, type WireRecord } from '../src/evidence.js';
import { type AgentFront, autoTargetOf, startFront } from '../src/front.js';
import { startMcpBuyer, toolReceiptProblem } from '../src/mcpBuyer.js';
import { listen, mcpRoutingFetch, recordingFetch } from '../src/services.js';

let loop: Loop;
let tmp: string;
let keyring: LocalKeyring;
let store: SqliteSellerStore;
let gate: TabGate;
let gateServer: Awaited<ReturnType<typeof listen>>;
let front: AgentFront;
let client: OpenTabClient;
const wire: WireRecord[] = [];
const routes = new Map<string, SellerTools>();

/**
 * `tab`, whose next `refusals` priced calls keyd refuses `unavailable` before it signs anything, as
 * it does when it cannot read the tab from the node (TEST ONLY).
 */
function refusing(tab: Tab, refusals: number): Tab {
  let left = refusals;
  return new Proxy(tab, {
    get(target, prop) {
      if (prop === 'priced') {
        return (maxPrice: bigint) => {
          const send = target.priced(maxPrice);
          return (input: string | URL | Request, init?: RequestInit) =>
            left-- > 0 ? Promise.reject(new KeydError('unavailable', 'getTab failed (TEST ONLY: the node is down)')) : send(input, init);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

beforeAll(async () => {
  // Every client of this loop dials the A2A binding, as the run's `a2aClient` does.
  loop = await startLoop({ handshakeBinding: 'a2a' });
  tmp = await mkdtemp(path.join(tmpdir(), 'gp-tab-b-'));
  keyring = await LocalKeyring.open({
    keys: [{ name: 'seller-1', role: 'seller', seed: loop.seller1.seed }],
    bureau: BUREAU,
    genesis: GENESIS,
    tabs: loop.node.tabDirectory(),
    stateDir: path.join(tmp, 'keyd'),
    auditLog: path.join(tmp, 'audit.jsonl'),
    now: loop.clock.now,
  });
  front = await startFront({ sellerToken: loop.seller1.token });
  gateServer = await listen();
  store = new SqliteSellerStore(path.join(tmp, 'seller-1.sqlite'));
  gate = createTabGate({
    config: {
      genesis: GENESIS,
      bureau: BUREAU,
      sellerToken: loop.seller1.token,
      publicUrl: gateServer.url,
      payTo: loop.seller1.wallet.address,
      upstream: new URL(loop.upstream.url),
      prices: parsePrices(JSON.stringify(PRICES)),
      mode: 'full',
      handshakeA2aUrl: front.a2aUrl,
      mcp: { tools: [QUOTE_TOOL] },
    },
    signer: keyring.seller('seller-1'),
    bureau: loop.node.sellerBureau(),
    store,
    relay: new HttpRelayClient({ baseUrl: loop.facilitatorUrl }),
    handshakeChain: loop.node.handshakeChain(),
    events: loop.node.events(),
    clock: () => BigInt(loop.clock.now()),
  });
  gate.watch();
  gateServer.setHandler((req, env) => gate.app.fetch(req, env as never));
  front.attach(gateServer.url);
  client = loop.newClient('a', recordingFetch(wire, mcpRoutingFetch(routes)));
}, 60_000);

afterAll(async () => {
  gate?.stop();
  await front?.close();
  await gateServer?.close();
  store?.close();
  await keyring?.close();
  await loop?.close();
  if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
});

describe("tab B: the A2A binding and MCP through seller 1's agent", () => {
  it('serves a card from which auto picks A2A, and keeps the gate private', async () => {
    expect(autoTargetOf(await front.servedCard(), front.url)).toEqual({ binding: 'a2a', url: front.a2aUrl });
    expect((await fetch(`${front.url}/metrics`)).status).toBe(404);
    expect((await fetch(`${front.url}/healthz`)).status).toBe(200);
  });

  it('opens over A2A, pays HTTP and MCP calls with every receipt verified, and settles them all on time', async () => {
    const { seller1, seller2, buyerA, bureau } = loop;
    const opened = await client.openTab({
      url: front.url,
      sellerToken: seller1.token,
      payTo: seller1.wallet.address,
      limit: TAB_B.limit,
      cycleMs: TAB_B.cycleMs,
      maxLanes: TAB_B.maxLanes,
      maxPricePerCall: PRICE,
    });
    expect(opened.handshakeBinding).toBe('a2a');
    expect(opened.handshake.url).toBe(front.a2aUrl);
    expect(opened.handshake.hello.aud.url).toBe(front.a2aUrl);
    expect(front.relayed.map((r) => r.status)).toEqual([200]);
    const tab = opened.tab;
    loop.clock.advance(1_000);

    for (let i = 0; i < TAB_B.httpCalls; i++) expect((await tab.fetch(`${front.url}/v1/quote?i=b-${i}`)).status).toBe(200);

    // keyd refuses the first MCP call once: it reaches the host as the proxy's JSON-RPC error, and
    // the call is made again, as the runner's HTTP calls are.
    const waits: number[] = [];
    const mcp = await startMcpBuyer({
      origin: front.url,
      tab: refusing(tab, 1),
      maxPricePerCall: PRICE,
      route: (o, s) => void routes.set(o, s),
      sleep: async (ms) => void waits.push(ms),
    });
    try {
      expect(await mcp.listTools()).toContainEqual({ name: QUOTE_TOOL.name, priceMicroCcd: PRICE });
      for (let i = 0; i < TAB_B.mcpCalls; i++) {
        const r = await mcp.call(QUOTE_TOOL.name, { i: `b-mcp-${i}` });
        expect(r.isError).toBeUndefined();
        expect(r._meta?.['ccd-tab/v1']).toMatchObject({ status: 200, chargedMicroCcd: PRICE.toString(), tabId: tab.tabId.toString() });
      }
      expect(waits).toEqual([3_000]);
      expect(mcp.paid).toHaveLength(TAB_B.mcpCalls);
      const check = { genesis: GENESIS, bureau: BUREAU, tabId: tab.tabId, sellerKey: seller1.publicKey, price: PRICE };
      for (const r of mcp.paid) expect(toolReceiptProblem(r, check)).toBeNull();
      expect(toolReceiptProblem(mcp.paid[0]!, { ...check, sellerKey: seller2.publicKey })).toBe("the receipt is not signed by the seller's key");
      expect(gate.metrics.get('tabgate_mcp_calls_total', { outcome: 'paid' })).toBe(BigInt(TAB_B.mcpCalls));
    } finally {
      await mcp.close();
    }

    const calls = TAB_B.httpCalls + TAB_B.mcpCalls;
    const due = BigInt(calls) * PRICE;
    expect(tab.status().receiptedTotal).toBe(due);
    expect((await gate.engine.tabStatus(tab.tabId))?.receiptedTotal).toBe(due);

    // The bundle's receipt log: each MCP call is the request its voucher binds, which the verify kit recomputes.
    const log = receiptLog({ wire, genesis: GENESIS, bureau: BUREAU, tabId: tab.tabId, buyerKey: buyerA.publicKey, sellerKey: seller1.publicKey });
    expect(log.calls).toHaveLength(calls);
    expect(mcpCallsOf(log)).toBe(TAB_B.mcpCalls);
    expect(log.calls.filter((c) => c.request?.pathAndQuery === '/mcp/tools/quote').map((c) => c.request?.bodyHex)).toEqual(
      Array.from({ length: TAB_B.mcpCalls }, (_, i) => toHex(jcs({ i: `b-mcp-${i}` }))),
    );
    expect((await verifyReceipts(log, null, GENESIS)).ok).toBe(true);

    const settled = await tab.settle({ through: 'current' });
    expect(settled).toMatchObject({ cycle: 0, amount: due, acked: true });
    expect(bureau.tabOf(tab.tabId)).toMatchObject({ settledTotal: due, lastSettledCycle: 0, lastAcked: true });
  }, 60_000);

  it("refuses an HTTP hello sent to the agent's origin: it answers the handshake over A2A alone", async () => {
    const initiator = new HandshakeInitiator({
      chain: loop.node.handshakeChain(),
      signer: loop.buyerSigners.b,
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: loop.buyerB.token,
      lineId: loop.lineB,
      transport: fetchTransport({ allowPrivateHosts: true }),
      now: loop.clock.now,
    });
    const refused = await initiator
      .open({ url: `${front.url}${HANDSHAKE_PATH}`, sellerBadge: agentTokenAddress(TESTNET_CIS8004, loop.seller1.token), limit: CCD, cycleMs: 600_000n, maxLanes: 1, maxPricePerCall: PRICE, cycleBudget: CCD })
      .then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(HandshakeError);
    expect(refused).toMatchObject({ code: 'seller_rejected', remote: { code: 'wrong_audience_url' } });
  });
});
