/**
 * Test fixtures. Every key here is TEST-ONLY: derived from a fixed public label. The fakes stand in
 * for the bureau views, the relay, the handshake chain and the upstream API.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  contractAddress,
  type ContractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  encodeVoucherV1,
  type LineView,
  requestHash,
  type SellerView,
  sha256,
  type SpendDecision,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
  type VoucherV1,
  VoucherV1Codec,
  zeroHash,
} from '@opentab/codec';
import type { HandshakeChain } from '@opentab/handshake';
import { createLocalSigners, type LocalSigners } from '@opentab/keyd';
import { type BureauPort, type ChainEventHandler, type ChainEventSource, type RelayPort, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, type ExactOffer, parsePrices, type TabGate, type TabGateConfig } from '../src/index.js';

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab tab-gate TEST-ONLY seed: ${label}`));
}

export const GENESIS = testnetGenesis();
export const BUREAU: ContractAddress = contractAddress(5150n, 0n);
export const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const PUBLIC = 'https://api.seller.example';
export const SELLER_TOKEN = 77n;
export const TAB_ID = 4n;
export const LINE_ID = 2n;
export const T0 = Date.UTC(2026, 10, 18, 12);
export const BUYER_SEED = testSeed('buyer');
export const SELLER_SEED = testSeed('seller');
export const PAY_TO = '3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G';
export const PRICES = '{"GET /v1/quote": "1000", "POST /v1/*": "5000"}';
export const SECRET = 'x'.repeat(40);

export function tab(): TabView {
  return {
    lineId: LINE_ID,
    sellerToken: SELLER_TOKEN,
    sellerOwner: new Uint8Array(32).fill(1),
    sellerWallet: new Uint8Array(32).fill(2),
    sellerKey: ed25519PublicKey(SELLER_SEED),
    limit: 1_000_000n,
    cycleMs: 600_000n,
    graceMs: 60_000n,
    settleWindowMs: 60_000n,
    maxLanes: 4,
    openedAt: BigInt(T0 - 1_000),
    lanes: Array.from({ length: 4 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: new Uint8Array(32),
  };
}

export function line(): LineView {
  return {
    buyerToken: 5n,
    owner: new Uint8Array(32).fill(3),
    buyerWallet: null,
    sessionKey: ed25519KeyId(ed25519PublicKey(BUYER_SEED)),
    tier: 0,
    standingKey: { kind: 'account', account: new Uint8Array(32).fill(3) },
    lineLimit: 10_000_000n,
    perSellerMax: 5_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(T0 + 86_400_000),
    openTotal: 1_000_000n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [TAB_ID],
    termsHash: new Uint8Array(32),
    openedAt: BigInt(T0 - 3_600_000),
  };
}

export class FakeBureau implements BureauPort {
  decision: SpendDecision = { go: true };
  async tabOf(id: bigint) {
    return id === TAB_ID ? tab() : null;
  }
  async lineOf(id: bigint) {
    return id === LINE_ID ? line() : null;
  }
  async sellerOf(): Promise<SellerView | null> {
    return null;
  }
  async checkSpend() {
    return this.decision;
  }
}

export class FakeEvents implements ChainEventSource {
  subscriptions = 0;
  handlers = new Set<ChainEventHandler>();
  subscribe(handler: ChainEventHandler): () => void {
    this.subscriptions++;
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}

export interface UpstreamCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string;
}

/** An upstream that echoes and records; `respond` overrides its answer. */
export class Upstream {
  readonly calls: UpstreamCall[] = [];
  respond: (req: Request) => Response | Promise<Response> = (req) =>
    new Response(JSON.stringify({ ok: true, path: new URL(req.url).pathname }), { status: 200, headers: { 'content-type': 'application/json' } });
  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    this.calls.push({ url: req.url, method: req.method, headers: req.headers, body: await req.clone().text() });
    return this.respond(req);
  };
}

export interface Fixture {
  readonly gate: TabGate;
  readonly signers: LocalSigners;
  readonly upstream: Upstream;
  readonly bureau: FakeBureau;
  readonly events: FakeEvents;
  readonly relayed: Uint8Array[];
  readonly clock: { ms: number };
  close(): Promise<void>;
}

export async function fixture(over: Partial<TabGateConfig> = {}, extra: { exact?: ExactOffer } = {}): Promise<Fixture> {
  const clock = { ms: T0 };
  const s = await createLocalSigners({ bureau: BUREAU, now: () => clock.ms, sellerSeed: SELLER_SEED, buyerSeed: BUYER_SEED });
  const store = new SqliteSellerStore(path.join(await mkdtemp(path.join(tmpdir(), 'tabgate-')), 'store.sqlite'));
  const upstream = new Upstream();
  const bureau = new FakeBureau();
  const events = new FakeEvents();
  const relayed: Uint8Array[] = [];
  const relay: RelayPort = {
    async relay(_entrypoint, parameter) {
      relayed.push(parameter);
      return { txHash: 'a'.repeat(64), blockHash: 'b'.repeat(64) };
    },
  };
  let gate: TabGate;
  try {
    gate = createTabGate({
    config: {
      genesis: GENESIS,
      bureau: BUREAU,
      sellerToken: SELLER_TOKEN,
      publicUrl: PUBLIC,
      payTo: PAY_TO,
      upstream: new URL('https://upstream.internal/base'),
      prices: parsePrices(PRICES),
      mode: 'full',
      ...over,
    },
    signer: s.seller,
    bureau,
    store,
    relay,
    handshakeChain: {} as HandshakeChain,
    events,
    fetch: upstream.fetch,
    clock: () => BigInt(clock.ms),
    ...(extra.exact === undefined ? {} : { exact: extra.exact }),
    });
  } catch (e) {
    store.close();
    await s.keyring.close();
    throw e;
  }
  return {
    gate,
    signers: s,
    upstream,
    bureau,
    events,
    relayed,
    clock,
    async close() {
      gate.stop();
      store.close();
      await s.keyring.close();
    },
  };
}

/** A buyer voucher for `method path` on `lane` (seq 1 unless given), as a PAYMENT-SIGNATURE header. */
export function voucherHeader(method: string, pathAndQuery: string, opts: { lane?: number; body?: string; maxPrice?: bigint; issuedAt?: number } = {}): {
  header: string;
  voucher: VoucherV1;
} {
  const voucher: VoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: TAB_ID,
    lane: opts.lane ?? 0,
    seq: 1n,
    ackedCumulative: 0n,
    maxPrice: opts.maxPrice ?? 5_000n,
    requestHash: requestHash(method, pathAndQuery, opts.body ?? ''),
    prevReceiptHash: zeroHash(),
    issuedAt: BigInt(opts.issuedAt ?? T0),
  };
  const sig = VoucherV1Codec.sign(voucher, BUYER_SEED);
  const json = {
    x402Version: 2,
    scheme: 'batch-settlement',
    network: NETWORK,
    payload: { tabId: TAB_ID.toString(), lane: voucher.lane, voucher: toHex(encodeVoucherV1(voucher)), sig: toHex(sig) },
  };
  return { header: Buffer.from(JSON.stringify(json)).toString('base64'), voucher };
}

export function decodeB64<T>(value: string | null): T {
  return JSON.parse(Buffer.from(value ?? '', 'base64').toString('utf8')) as T;
}
