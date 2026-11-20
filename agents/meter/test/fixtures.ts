/**
 * Test fixtures: an in-memory data source, TEST-ONLY account addresses derived from public labels,
 * and record builders shaped like the indexer contract.
 */
import { createHash } from 'node:crypto';
import type { AgentDetail, AgentSummary, BadgeResult, Cis8Key, Page, Standing, WalletHistory } from '@opentab/indexer-client';
import { accountToBase58 } from '@opentab/registry';
import { type AgentFilter, type AgentRecord, DataError, type KeyFilter, type KeyRecord, type KeyRef, type MeterData } from '../src/index.js';

/** A TEST-ONLY base58 account address derived from `label`. */
export function testAccount(label: string): string {
  return accountToBase58(new Uint8Array(createHash('sha256').update(`opentab meter TEST-ONLY account: ${label}`).digest()));
}

export const OWNER = testAccount('owner');
export const WALLET = testAccount('wallet');
export const OTHER = testAccount('other');
export const T0 = Date.UTC(2026, 10, 19, 12);
export const ISO = new Date(T0).toISOString();
export const HASH = 'ab'.repeat(32);

export function badge(valid: boolean, source: BadgeResult['source'] = 'local', reasons: string[] = []): BadgeResult {
  return { valid, source, checkedAt: ISO, reasons };
}

export function summary(token: bigint, over: Partial<AgentSummary> = {}): AgentSummary {
  return {
    token: token.toString(),
    owner: OWNER,
    agentWallet: WALLET,
    uri: `https://cards.opentab.example/${token}.json`,
    status: 'Active',
    registeredAt: ISO,
    updatedAt: ISO,
    badge: badge(true),
    ours: false,
    ...over,
  };
}

export function detail(token: bigint, over: Partial<AgentDetail> = {}): AgentDetail {
  return {
    ...summary(token),
    history: [{ kind: 'registered', txHash: HASH, blockHeight: '100', at: ISO, data: { owner: OWNER } }],
    keys: [],
    ...over,
  };
}

export function key(over: Partial<Cis8Key> = {}): Cis8Key {
  return {
    namespace: 'ccdtab:session-v1',
    keyType: 'ed25519',
    keyId: '11'.repeat(32),
    owner: OWNER,
    status: 'Active',
    registeredAt: ISO,
    txHash: HASH,
    revokedAt: null,
    ...over,
  };
}

export function standing(over: Partial<Standing> = {}): Standing {
  return { key: OWNER, tier: 0, k: 1, openLimits: '0', flagUntil: null, counters: { defaults: '0' }, history: [], ...over };
}

/** An in-memory {@link MeterData}; `down` makes every call fail like an unreachable indexer. */
export class MemoryData implements MeterData {
  readonly agentsById = new Map<string, AgentDetail>();
  readonly wallets = new Map<string, WalletHistory>();
  readonly keys: Cis8Key[] = [];
  readonly standings = new Map<string, Standing>();
  readonly calls: string[] = [];
  down = false;

  #guard(name: string): void {
    this.calls.push(name);
    if (this.down) throw new DataError('unavailable', 'indexer: network_error');
  }

  async agents(q: AgentFilter): Promise<Page<AgentSummary>> {
    this.#guard('agents');
    const items = [...this.agentsById.values()]
      .filter((a) => (q.status === undefined || a.status === q.status) && (q.owner === undefined || a.owner === q.owner))
      .slice(0, q.limit ?? 100)
      .map(({ history: _h, keys: _k, ...s }) => s);
    return { items, next: null };
  }

  async agent(token: bigint): Promise<AgentRecord | null> {
    this.#guard('agent');
    const a = this.agentsById.get(token.toString());
    return a === undefined ? null : { source: 'indexer', agent: a };
  }

  async walletHistory(token: bigint): Promise<WalletHistory | null> {
    this.#guard('walletHistory');
    return this.wallets.get(token.toString()) ?? (this.agentsById.has(token.toString()) ? { items: [] } : null);
  }

  async cis8Keys(q: KeyFilter): Promise<Page<Cis8Key>> {
    this.#guard('cis8Keys');
    const items = this.keys.filter(
      (k) => (q.owner === undefined || k.owner === q.owner) && (q.namespace === undefined || k.namespace === q.namespace) && (q.status === undefined || k.status === q.status),
    );
    return { items: items.slice(0, q.limit ?? 100), next: null };
  }

  async cis8Key(ref: KeyRef): Promise<KeyRecord | null> {
    this.#guard('cis8Key');
    const k = this.keys.find((x) => x.namespace === ref.namespace && x.keyId === ref.keyId && x.keyType === ref.keyType);
    return k === undefined ? null : { source: 'indexer', key: k };
  }

  async standing(k: string): Promise<Standing | null> {
    this.#guard('standing');
    return this.standings.get(k) ?? null;
  }
}

/** A data source with agent 5 (valid badge), agent 6 (revoked), one key and a clean standing. */
export function seeded(): MemoryData {
  const d = new MemoryData();
  d.agentsById.set('5', detail(5n));
  d.agentsById.set('6', detail(6n, { status: 'Revoked', badge: badge(false, 'local', ['agent is revoked']) }));
  d.wallets.set('5', { items: [{ wallet: WALLET, txHash: HASH, at: ISO }] });
  d.keys.push(key());
  d.standings.set(OWNER, standing());
  return d;
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const PAYMENT_NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/** A ccd-tab/v1 PAYMENT-SIGNATURE naming `tabId` (the voucher bytes do not matter to the edge). */
export function tabHeader(tabId: string | number, form: 'flat' | 'accepted' = 'flat'): string {
  const payload = { tabId, lane: 0, voucher: '00', sig: '11'.repeat(64) };
  return b64(form === 'flat' ? { x402Version: 2, scheme: 'batch-settlement', network: PAYMENT_NETWORK, payload } : { x402Version: 2, accepted: { scheme: 'batch-settlement', network: PAYMENT_NETWORK }, payload });
}

/** An x402 exact PAYMENT-SIGNATURE whose sponsored transaction is sent by `sender`. */
export function exactHeader(sender: string): string {
  return b64({ x402Version: 2, accepted: { scheme: 'exact', network: PAYMENT_NETWORK }, payload: { signedTransaction: { version: 1, header: { sender, nonce: 1, expiry: 1, numSignatures: 1 } } } });
}
