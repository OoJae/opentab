/**
 * Local stand-ins for a testnet node that does not answer properly, at the transport level, for the
 * deadline tests (test/deadline.test.ts):
 *
 * - `h2Node`: a plaintext HTTP/2 server that takes every gRPC call and then, by `mode`, never
 *   answers (`silent`), sends the response headers and half a message and stalls (`stall`), resets
 *   the connection (`reset`), or answers NOT_FOUND after `lateMs` (`late`). It records each call's
 *   stream: when it opened, and when and how it closed.
 * - `tcpBlackHole`: a TCP server that accepts connections and never sends a byte, so a TLS handshake
 *   (the CLI's live client is TLS) waits forever. It records each socket.
 */
import { once } from 'node:events';
import { createServer as createH2Server, type IncomingHttpHeaders, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2';
import { type AddressInfo, createServer as createTcpServer, type Socket } from 'node:net';

export type H2Mode = 'silent' | 'stall' | 'reset' | 'late';

export interface StreamRecord {
  readonly path: string;
  readonly openedAt: number;
  closedAt?: number;
  rstCode?: number;
}

export async function h2Node(mode: H2Mode, lateMs = 3_000) {
  const server = createH2Server();
  const streams: StreamRecord[] = [];
  const sessions = new Set<ServerHttp2Session>();
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
  });
  server.on('session', (s) => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
    s.on('error', () => undefined);
  });
  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    const rec: StreamRecord = { path: String(headers[':path']), openedAt: Date.now() };
    streams.push(rec);
    stream.on('error', () => undefined);
    stream.on('close', () => {
      rec.closedAt = Date.now();
      rec.rstCode = stream.rstCode;
    });
    if (mode === 'reset') {
      // A TCP reset (RST), as a load balancer that drops the connection sends: ECONNRESET.
      for (const s of sockets) s.resetAndDestroy();
    } else if (mode === 'stall') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' });
      // A length-prefixed message that announces 100 bytes and sends 3.
      stream.write(Buffer.from([0, 0, 0, 0, 100, 1, 2, 3]));
    } else if (mode === 'late') {
      const t = setTimeout(() => {
        timers.delete(t);
        if (!stream.destroyed) stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '5', 'grpc-message': 'not found' }, { endStream: true });
      }, lateMs);
      timers.add(t);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    streams,
    close: async (): Promise<void> => {
      for (const t of timers) clearTimeout(t);
      for (const s of sessions) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function tcpBlackHole() {
  const sockets: { openedAt: number; closedAt?: number }[] = [];
  const open = new Set<Socket>();
  const server = createTcpServer((socket) => {
    const rec: { openedAt: number; closedAt?: number } = { openedAt: Date.now() };
    sockets.push(rec);
    open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      rec.closedAt = Date.now();
      open.delete(socket);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    sockets,
    close: async (): Promise<void> => {
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Polls `done` every 10 ms for up to `ms` of real time. */
export async function waitFor(done: () => boolean, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
}
