import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  closeAckFor,
  CloseAckV1Codec,
  ConsentAttestationV1Codec,
  ReceiptV1Codec,
  TabAgreementV1Codec,
  VoucherV1Codec,
  verifyHello,
} from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeydError } from '../src/errors.js';
import type { LocalSigners } from '../src/local.js';
import { RPC_METHODS } from '../src/rpc/protocol.js';
import { DEFAULT_KEYD_TIMEOUT_MS, KeydClient } from '../src/rpc/client.js';
import { KeydServer } from '../src/rpc/server.js';
import { voucherWire } from '../src/rpc/wire.js';
import type { KeydBackend } from '../src/signers.js';
import {
  agreement,
  ATTESTOR_PUB,
  attestation,
  BUYER_PUB,
  Clock,
  closeFor,
  hello,
  Lane,
  receiptFor,
  SELLER_PUB,
  sellerSign,
  signedVoucher,
  signersAt,
  T0,
  tabTerms,
  tempDir,
  voucher,
} from './helpers.js';

const POLICY = { tabLimit: 1_000_000n };
const NOW = BigInt(T0);

let clock: Clock;
let s: LocalSigners;
let socketPath: string;
let server: KeydServer;
let client: KeydClient;
const cleanups: (() => Promise<void> | void)[] = [];

async function listen(backend: KeydBackend, opts: Partial<Parameters<typeof KeydServer.listen>[0]> = {}): Promise<KeydServer> {
  const srv = await KeydServer.listen({ socketPath, backend, ...opts });
  cleanups.push(() => srv.close());
  return srv;
}

beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock);
  s.tabs.set(tabTerms(7n));
  socketPath = path.join(await tempDir(), 'run', 'keyd.sock');
  server = await listen(s.keyring.backend());
  client = new KeydClient({ socketPath });
  cleanups.push(() => client.close());
});

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await s.keyring.close();
});

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

/** Sends raw bytes and collects `count` response lines (or whatever arrives before the socket closes). */
function raw(payload: string | Buffer, count: number, waitForClose = false, timeoutMs = 2_000): Promise<{ lines: unknown[]; closed: boolean }> {
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    const lines: unknown[] = [];
    let buf = '';
    let closed = false;
    const done = (): void => {
      clearTimeout(timer);
      sock.destroy();
      resolve({ lines, closed });
    };
    const timer = setTimeout(done, timeoutMs);
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        lines.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
      if (lines.length >= count && !waitForClose) done();
    });
    sock.on('close', () => {
      closed = true;
      done();
    });
    sock.on('error', () => undefined);
    sock.on('connect', () => sock.write(payload));
  });
}

const req = (id: number | string | null, method: string, params?: unknown): string =>
  `${JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params === undefined ? {} : { params }) })}\n`;

describe('socket', () => {
  it('is mode 0600 inside a 0700 directory', async () => {
    expect((await fsp.lstat(socketPath)).mode & 0o777).toBe(0o600);
    expect((await fsp.stat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
    expect((await fsp.lstat(socketPath)).isSocket()).toBe(true);
  });

  it('refuses a socket directory others can enter', async () => {
    const dir = path.join(await tempDir(), 'open');
    await fsp.mkdir(dir, { mode: 0o755 });
    await fsp.chmod(dir, 0o755);
    await expectCode(KeydServer.listen({ socketPath: path.join(dir, 'k.sock'), backend: s.keyring.backend() }), 'insecure_permissions');
  });

  it('refuses a live socket, replaces a stale one, and never touches a non-socket file', async () => {
    await expectCode(KeydServer.listen({ socketPath, backend: s.keyring.backend() }), 'unavailable');

    const stale = path.join(path.dirname(socketPath), 'stale.sock');
    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [
        '-e',
        "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
        stale,
      ]);
      child.on('exit', () => resolve());
    });
    expect((await fsp.lstat(stale)).isSocket()).toBe(true);
    const srv = await KeydServer.listen({ socketPath: stale, backend: s.keyring.backend() });
    await srv.close();

    const file = path.join(path.dirname(socketPath), 'file.sock');
    await fsp.writeFile(file, 'x', { mode: 0o600 });
    await expectCode(KeydServer.listen({ socketPath: file, backend: s.keyring.backend() }), 'insecure_permissions');
    expect(await fsp.readFile(file, 'utf8')).toBe('x');
  });

  it('removes the socket on close', async () => {
    await client.close();
    await server.close();
    await expect(fsp.lstat(socketPath)).rejects.toThrow();
  });
});

describe('client over the socket', () => {
  it('signs every message kind and every signature verifies', async () => {
    const buyer = client.buyer('buyer');
    const seller = client.seller('seller');
    expect(await buyer.publicKey()).toEqual(BUYER_PUB);
    const h = hello();
    expect(verifyHello(h, await buyer.signHello(h), BUYER_PUB)).toBe(true);
    const a = agreement();
    expect(TabAgreementV1Codec.verify(a, await buyer.signAgreement(a), BUYER_PUB)).toBe(true);
    expect(TabAgreementV1Codec.verify(a, await seller.signAgreement(a), SELLER_PUB)).toBe(true);
    const lane = new Lane(7n, 2);
    const v = lane.next(100n, NOW);
    expect(VoucherV1Codec.verify(v, await buyer.signVoucher(v, { tabLimit: 1_000n, cycleBudget: 500n }), BUYER_PUB)).toBe(true);
    const r = lane.receive(v, 30n);
    expect(ReceiptV1Codec.verify(r, await seller.signReceipt(r), SELLER_PUB)).toBe(true);
    expect(await buyer.resyncLane(r, sellerSign(r))).toEqual({ tabId: 7n, lane: 2, seq: 1n, chargedCumulative: 30n });
    // The voucher a receipt answers travels with it, and is checked on the daemon's side.
    expect(await buyer.resyncLane(r, sellerSign(r), signedVoucher(v))).toEqual({ tabId: 7n, lane: 2, seq: 1n, chargedCumulative: 30n });
    await expect(buyer.resyncLane(r, sellerSign(r), signedVoucher({ ...v, maxPrice: 99n }))).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'receipt_mismatch',
    );
    const close = closeFor(7n, 0, [lane], NOW);
    await buyer.signClose(close);
    const ack = closeAckFor(close);
    expect(CloseAckV1Codec.verify(ack, await seller.signCloseAck(ack), SELLER_PUB)).toBe(true);
    const att = attestation();
    expect(ConsentAttestationV1Codec.verify(att, await client.attestor('attestor').signAttestation(att), ATTESTOR_PUB)).toBe(true);
    const status = await client.status();
    expect(status.keys).toHaveLength(4);
    expect(status.audit.seq).toBeGreaterThan(5);
  });

  it('returns keyd refusals as the same error codes', async () => {
    await expectCode(client.buyer('seller').signVoucher(voucher(), POLICY), 'role_forbidden');
    await expectCode(client.seller('buyer').signReceipt(receiptFor(voucher(), 1n)), 'role_forbidden');
    await expectCode(client.buyer('nobody').signHello(hello()), 'unknown_key');
    await client.buyer('buyer').signVoucher(voucher(), POLICY);
    await expectCode(client.buyer('buyer').signVoucher(voucher(), POLICY), 'seq_not_next');
    await expectCode(client.attestor('ci-attestor').signAttestation(attestation()), 'ci_key_misuse');
  });

  it('refuses a signature from keyd that does not verify', async () => {
    const real = s.keyring.backend();
    const lying: KeydBackend = { ...real, signHello: async () => new Uint8Array(64).fill(7) };
    await client.close();
    await server.close();
    await listen(lying);
    const c = new KeydClient({ socketPath });
    cleanups.push(() => c.close());
    await expectCode(c.buyer('buyer').signHello(hello()), 'internal');
  });

  it('times out, and reports an unreachable daemon', async () => {
    const real = s.keyring.backend();
    const stuck: KeydBackend = { ...real, signHello: () => new Promise<Uint8Array>(() => undefined) };
    await client.close();
    await server.close();
    await listen(stuck);
    const c = new KeydClient({ socketPath, timeoutMs: 100 });
    cleanups.push(() => c.close());
    await c.identity('buyer');
    await expectCode(c.buyer('buyer').signHello(hello()), 'unavailable');
    const nowhere = new KeydClient({ socketPath: path.join(path.dirname(socketPath), 'none.sock') });
    await expectCode(nowhere.status(), 'unavailable');
  });

  it("by default waits out keyd's worst case (a 45 s terms read), so a voucher is not committed after the client gave up", async () => {
    expect(DEFAULT_KEYD_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    const real = s.keyring.backend();
    let reached!: () => void;
    const called = new Promise<void>((r) => {
      reached = r;
    });
    const slow: KeydBackend = {
      ...real,
      signHello: async (name, m) => {
        reached();
        await new Promise((r) => setTimeout(r, 45_000)); // the first voucher on a tab waits for its terms
        return real.signHello(name, m);
      },
    };
    await client.close();
    await server.close();
    await listen(slow);
    const c = new KeydClient({ socketPath });
    cleanups.push(() => c.close());
    await c.identity('buyer');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const signed = c.buyer('buyer').signHello(hello());
      await called;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(verifyHello(hello(), await signed, BUYER_PUB)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails pending requests when the daemon goes away, then reconnects', async () => {
    const real = s.keyring.backend();
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const slow: KeydBackend = { ...real, status: async () => (await hold, real.status()) };
    await client.close();
    await server.close();
    let srv = await listen(slow);
    const c = new KeydClient({ socketPath });
    cleanups.push(() => c.close());
    const failed = expectCode(c.status(), 'unavailable');
    await new Promise((r) => setTimeout(r, 30));
    await srv.close();
    release();
    await failed;
    srv = await listen(real);
    expect((await c.status()).keys).toHaveLength(4);
  });
});

describe('protocol hardening', () => {
  it('exposes only the typed methods: no generic sign-bytes', () => {
    expect([...RPC_METHODS].sort()).toEqual(
      [
        'identity',
        'resyncLane',
        'signAAuthRequest',
        'signAccept',
        'signAgreement',
        'signAttestation',
        'signCard',
        'signClose',
        'signCloseAck',
        'signDrpRequest',
        'signHello',
        'signLimit',
        'signReceipt',
        'signReport',
        'signStatusRequest',
        'signVoucher',
        'status',
      ].sort(),
    );
  });

  it('answers parse errors and keeps the connection usable', async () => {
    const { lines } = await raw(`{nope\n${req(2, 'identity', { key: 'buyer' })}`, 2);
    expect(lines[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(lines[1]).toMatchObject({ id: 2, result: { name: 'buyer', role: 'buyer' } });
  });

  it('rejects invalid requests: no id, wrong version, batches, junk ids', async () => {
    const payload = [
      req(null, 'status', {}),
      `${JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'status' })}\n`,
      `${JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'status' }])}\n`,
      `${JSON.stringify({ jsonrpc: '2.0', id: { x: 1 }, method: 'status' })}\n`,
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'status', extra: true })}\n`,
    ].join('');
    const { lines } = await raw(payload, 5);
    expect(lines).toHaveLength(5);
    for (const l of lines) expect(l).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('rejects unknown methods, including any raw signing method', async () => {
    const { lines } = await raw(
      req(1, 'signBytes', { key: 'buyer', bytes: '00' }) + req(2, 'sign', {}) + req(3, '__proto__', {}) + req(4, 'constructor', {}),
      4,
    );
    for (const l of lines) expect(l).toMatchObject({ error: { code: -32601 } });
  });

  it('rejects invalid params strictly', async () => {
    const v = voucherWire.toWire(voucher());
    const bad = [
      req(1, 'signVoucher', { key: 'buyer', voucher: v }),
      req(2, 'signVoucher', { key: 'buyer', voucher: { ...v, extra: 1 }, policy: { tabLimit: '1' } }),
      req(3, 'signVoucher', { key: 'buyer', voucher: { ...v, requestHash: 'ab' }, policy: { tabLimit: '1' } }),
      req(4, 'signVoucher', { key: 'buyer', voucher: { ...v, seq: '18446744073709551616' }, policy: { tabLimit: '1' } }),
      req(5, 'signVoucher', { key: 'buyer', voucher: { ...v, seq: 1 }, policy: { tabLimit: '1' } }),
      req(6, 'signVoucher', { key: 'buyer', voucher: { ...v, lane: 70_000 }, policy: { tabLimit: '1' } }),
      req(7, 'signVoucher', { key: 'Buyer!', voucher: v, policy: { tabLimit: '1' } }),
      req(8, 'signVoucher', { key: 'buyer', voucher: { ...v, genesis: v.genesis!.toString().toUpperCase() }, policy: { tabLimit: '1' } }),
      req(9, 'signHello', { key: 'buyer', hello: { ...hello(), smuggled: 'x' } }),
      req(10, 'resyncLane', { key: 'buyer', receipt: {}, signature: '00' }),
      req(11, 'status', { key: 'buyer' }),
      req(12, 'signVoucher', 'not an object'),
    ];
    const { lines } = await raw(bad.join(''), bad.length);
    expect(lines).toHaveLength(bad.length);
    for (const l of lines) expect(l).toMatchObject({ error: { code: -32602, data: { error: 'invalid_params' } } });
  });

  it('closes the connection after an oversized line', async () => {
    const { lines, closed } = await raw(Buffer.alloc(70 * 1024, 0x61), 1, true);
    expect(lines[0]).toMatchObject({ error: { data: { error: 'message_too_large' } } });
    expect(closed).toBe(true);
    // and a huge but newline-terminated request is refused the same way
    const big = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'status', params: { pad: 'x'.repeat(70 * 1024) } })}\n`;
    const second = await raw(big, 1);
    expect(second.lines[0]).toMatchObject({ error: { data: { error: 'message_too_large' } } });
  });

  it('bounds the requests in flight per connection', async () => {
    const real = s.keyring.backend();
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const slow: KeydBackend = { ...real, status: async () => (await hold, real.status()) };
    await client.close();
    await server.close();
    await listen(slow, { maxInflightPerConnection: 2 });
    const pending = raw(req(1, 'status', {}) + req(2, 'status', {}) + req(3, 'status', {}), 3);
    await new Promise((r) => setTimeout(r, 50));
    release();
    const { lines } = await pending;
    const busy = lines.find((l) => (l as { id: number }).id === 3);
    expect(busy).toMatchObject({ error: { data: { error: 'too_many_requests' } } });
    expect(lines.filter((l) => 'result' in (l as object))).toHaveLength(2);
  });

  it('queues requests beyond its in-flight bound instead of tripping the daemon limit', async () => {
    const real = s.keyring.backend();
    let active = 0;
    let peak = 0;
    const slow: KeydBackend = {
      ...real,
      status: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return real.status();
      },
    };
    await client.close();
    await server.close();
    await listen(slow, { maxInflightPerConnection: 2 });
    const c = new KeydClient({ socketPath, maxInflight: 2 });
    cleanups.push(() => c.close());
    const all = await Promise.all(Array.from({ length: 12 }, () => c.status()));
    expect(all).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(2);
    expect(() => new KeydClient({ socketPath, maxInflight: 0 })).toThrow(RangeError);
  });

  it('keeps a timed-out request in its slot until the daemon answers, so it never trips the daemon limit', async () => {
    const real = s.keyring.backend();
    let active = 0;
    let peak = 0;
    const slow: KeydBackend = {
      ...real,
      status: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 100));
        active--;
        return real.status();
      },
    };
    await client.close();
    await server.close();
    await listen(slow, { maxInflightPerConnection: 2 });
    const c = new KeydClient({ socketPath, maxInflight: 2, timeoutMs: 40 });
    cleanups.push(() => c.close());
    // Both slots time out client-side while the daemon is still working on them.
    await Promise.all([expectCode(c.status(), 'unavailable'), expectCode(c.status(), 'unavailable')]);
    // A third request must wait for a slot the daemon has freed, not be refused too_many_requests.
    const third = c.status();
    const outcome = await third.then(
      () => 'answered',
      (e: unknown) => (e as KeydError).code,
    );
    expect(outcome).not.toBe('too_many_requests');
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('recycles the connection when every slot is held by a request the daemon never answers', async () => {
    const real = s.keyring.backend();
    let calls = 0;
    const stuckOnce: KeydBackend = {
      ...real,
      status: async () => {
        calls++;
        if (calls <= 2) return new Promise<never>(() => undefined);
        return real.status();
      },
    };
    await client.close();
    await server.close();
    await listen(stuckOnce, { maxInflightPerConnection: 2 });
    const c = new KeydClient({ socketPath, maxInflight: 2, timeoutMs: 40 });
    cleanups.push(() => c.close());
    await Promise.all([expectCode(c.status(), 'unavailable'), expectCode(c.status(), 'unavailable')]);
    // The daemon will never answer those two: the client must not wait forever for their slots.
    const status = await c.status();
    expect(status.version).toBe('opentab-keyd/1');
  });

  it('fails queued requests when the client closes', async () => {
    const real = s.keyring.backend();
    const stuck: KeydBackend = { ...real, status: () => new Promise(() => undefined) };
    await client.close();
    await server.close();
    await listen(stuck);
    const c = new KeydClient({ socketPath, maxInflight: 1 });
    const first = expectCode(c.status(), 'unavailable');
    const queued = expectCode(c.status(), 'unavailable');
    await new Promise((r) => setTimeout(r, 20));
    c.close();
    await Promise.all([first, queued]);
  });

  it('does not leak internal error details', async () => {
    const real = s.keyring.backend();
    const broken: KeydBackend = {
      ...real,
      status: async () => {
        throw new Error('secret path /home/x/.opentab');
      },
    };
    await client.close();
    await server.close();
    await listen(broken);
    const { lines } = await raw(req(1, 'status', {}), 1);
    expect(lines[0]).toMatchObject({ error: { code: -32603, message: 'internal error' } });
    expect(JSON.stringify(lines[0])).not.toContain('/home');
  });
});
