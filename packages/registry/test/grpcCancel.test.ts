/**
 * Ending node reads at the transport (grpc.ts and retry.ts): a real web-sdk Node client, with the
 * options of `createTestnetGrpcClient`, over a plaintext local HTTP/2 server that takes every call
 * and never answers, as a node in a slow spell does. The web-sdk's reads take no AbortSignal, so a
 * read a retry loop gave up on used to keep its stream open until the client's own deadline (30 s in
 * the CLI); inside `withCallSignal` the server sees the stream reset as soon as the read is given up.
 */
import { once } from 'node:events';
import { constants, createServer, type ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { afterEach, describe, expect, it } from 'vitest';
import { closeGrpcClient, ReadRetryExhaustedError, retryRead, testnetClientOptions, withCallSignal } from '../src/index.js';

interface StreamRecord {
  readonly path: string;
  closedAt?: number;
  rstCode?: number;
}

/** A local HTTP/2 server that accepts every gRPC call and never answers it. */
async function silentNode() {
  const server = createServer();
  const streams: StreamRecord[] = [];
  const sessions: ServerHttp2Session[] = [];
  const closed = { sessions: 0 };
  server.on('session', (s) => {
    sessions.push(s);
    s.on('close', () => void closed.sessions++);
    s.on('error', () => undefined);
  });
  server.on('stream', (stream, headers) => {
    const rec: StreamRecord = { path: String(headers[':path']) };
    streams.push(rec);
    stream.on('error', () => undefined);
    stream.on('close', () => {
      rec.closedAt = Date.now();
      rec.rstCode = stream.rstCode;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    streams,
    closed,
    close: async () => {
      for (const s of sessions) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Polls `done` every 10 ms for up to `ms`. */
async function waitFor(done: () => boolean, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(timeoutMs = 20_000) {
  const node = await silentNode();
  const client = new ConcordiumGRPCNodeClient('127.0.0.1', node.port, credentials.createInsecure(), testnetClientOptions(timeoutMs));
  cleanups.push(() => node.close(), () => closeGrpcClient(client));
  return { node, client };
}

describe('withCallSignal', () => {
  it('cancels the call at the transport when the read is given up', async () => {
    const { node, client } = await setup();
    const stop = new AbortController();
    const read = withCallSignal(stop.signal, () => client.getConsensusStatus());
    read.catch(() => undefined);
    await waitFor(() => node.streams.length === 1);
    expect(node.streams[0]?.path).toBe('/concordium.v2.Queries/GetConsensusInfo');
    expect(node.streams[0]?.closedAt).toBeUndefined();
    stop.abort();
    await expect(read).rejects.toMatchObject({ code: 'CANCELLED' });
    await waitFor(() => node.streams[0]?.closedAt !== undefined);
    expect(node.streams[0]?.rstCode).toBe(constants.NGHTTP2_CANCEL);
  });

  it('does not send a call whose read was already given up', async () => {
    const { node, client } = await setup();
    const stop = new AbortController();
    stop.abort();
    const started = Date.now();
    await expect(withCallSignal(stop.signal, () => client.getConsensusStatus())).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(node.streams.every((s) => s.closedAt !== undefined)).toBe(true);
  });

  it('leaves calls made outside a scope alone', async () => {
    const { node, client } = await setup(300);
    await expect(client.getConsensusStatus()).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    expect(node.streams).toHaveLength(1);
  });
});

describe('retryRead over the transport', () => {
  it('resets the stream of an attempt it abandons at the deadline, where it used to stay open', async () => {
    const { node, client } = await setup();
    const deadlineAt = Date.now() + 300;
    // The CLI's reads, as they were: the attempt is abandoned at the deadline, the call is not.
    const before = retryRead(() => client.getConsensusStatus(), { label: 'getConsensusStatus', deadlineAt });
    await expect(before).rejects.toBeInstanceOf(ReadRetryExhaustedError);
    await new Promise((r) => setTimeout(r, 300));
    expect(node.streams[0]?.closedAt, 'the abandoned call is still open').toBeUndefined();

    // With the attempt's signal handed to the transport: reset when abandoned.
    const cutAt = Date.now() + 300;
    const after = retryRead((signal) => withCallSignal(signal, () => client.getConsensusStatus()), { label: 'getConsensusStatus', deadlineAt: cutAt });
    await expect(after).rejects.toThrow(/getConsensusStatus: out of time after 1 attempt .*; the last attempt got no answer/);
    await waitFor(() => node.streams[1]?.closedAt !== undefined);
    expect(node.streams[1]?.rstCode).toBe(constants.NGHTTP2_CANCEL);
    expect(node.streams[1]!.closedAt! - cutAt).toBeLessThan(1_000);
  });
});

describe('closeGrpcClient', () => {
  it("closes the client's channel, and ignores what is not a web-sdk client", async () => {
    const { node, client } = await setup();
    const stop = new AbortController();
    const read = withCallSignal(stop.signal, () => client.getConsensusStatus());
    read.catch(() => undefined);
    await waitFor(() => node.streams.length === 1);
    stop.abort();
    await read.catch(() => undefined);
    expect(node.closed.sessions).toBe(0);
    closeGrpcClient(client);
    await waitFor(() => node.closed.sessions === 1);
    expect(node.closed.sessions).toBe(1);
    expect(() => closeGrpcClient({ getConsensusStatus: async () => ({}) })).not.toThrow();
    expect(() => closeGrpcClient(null)).not.toThrow();
  });
});
