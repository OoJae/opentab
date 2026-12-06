/**
 * The keyd daemon's socket server: newline-delimited JSON-RPC 2.0 on a Unix socket with mode
 * 0600 inside a 0700 directory. Every request is parsed strictly, size-limited and dispatched to
 * a {@link KeydBackend}; per-connection limits bound the work one client can queue.
 */
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { toHex } from '@opentab/codec';
import type { z } from 'zod';
import { KeydError } from '../errors.js';
import { ensurePrivateDir } from '../fsutil.js';
import type { KeydBackend } from '../signers.js';
import {
  isRpcMethod,
  JSONRPC_ERROR,
  MAX_MESSAGE_BYTES,
  METHOD_PARAMS,
  type RpcId,
  type RpcMethod,
  requestSchema,
  rpcErrorCode,
} from './protocol.js';

export interface KeydServerOptions {
  socketPath: string;
  backend: KeydBackend;
  /** Largest request line in bytes (default 64 KiB). The connection is closed after an oversized line. */
  maxMessageBytes?: number;
  /** Requests one connection may have in flight (default 8); more are answered `too_many_requests`. */
  maxInflightPerConnection?: number;
  /** Simultaneous connections (default 32). */
  maxConnections?: number;
  /** Close a connection idle this long (default 5 min). */
  idleTimeoutMs?: number;
}

type Params<M extends RpcMethod> = z.output<(typeof METHOD_PARAMS)[M]>;
type Handlers = { [M in RpcMethod]: (p: Params<M>) => Promise<unknown> };

const sig = async (p: Promise<Uint8Array>) => ({ signature: toHex(await p) });

function handlers(b: KeydBackend): Handlers {
  return {
    identity: (p) => b.identity(p.key),
    status: () => b.status(),
    signHello: (p) => sig(b.signHello(p.key, p.hello)),
    signAccept: (p) => sig(b.signAccept(p.key, p.accept)),
    signAgreement: (p) => sig(b.signAgreement(p.key, p.agreement)),
    signVoucher: (p) => sig(b.signVoucher(p.key, p.voucher, p.policy)),
    signClose: (p) => sig(b.signClose(p.key, p.close)),
    signReceipt: (p) => sig(b.signReceipt(p.key, p.receipt)),
    signCloseAck: (p) => sig(b.signCloseAck(p.key, p.ack)),
    signReport: (p) => sig(b.signReport(p.key, p.report)),
    signAttestation: (p) => sig(b.signAttestation(p.key, p.attestation)),
    signStatusRequest: (p) => sig(b.signStatusRequest(p.key, p.request)),
    signDrpRequest: (p) => sig(b.signDrpRequest(p.key, p.request)),
    signLimit: (p) => sig(b.signLimit(p.key, p.limit)),
    signCard: (p) => b.signCard(p.key, p.card),
    signAAuthRequest: (p) => sig(b.signAAuthRequest(p.key, p.request)),
    resyncLane: async (p) => {
      const r = await b.resyncLane(p.key, p.receipt, p.signature, p.answered);
      return { tabId: r.tabId.toString(), lane: r.lane, seq: r.seq.toString(), chargedCumulative: r.chargedCumulative.toString() };
    },
  };
}

function errorResponse(id: RpcId | null, code: number, message: string, keydCode?: string): string {
  const error = keydCode === undefined ? { code, message } : { code, message, data: { error: keydCode } };
  return `${JSON.stringify({ jsonrpc: '2.0', id, error })}\n`;
}

function keydErrorResponse(id: RpcId | null, err: KeydError): string {
  return errorResponse(id, rpcErrorCode(err.code), err.message, err.code);
}

/** Removes a stale socket file left by a dead daemon; refuses to touch a live socket or a non-socket. */
async function clearStaleSocket(socketPath: string): Promise<void> {
  let st;
  try {
    st = await fsp.lstat(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isSocket()) throw new KeydError('insecure_permissions', `${socketPath} exists and is not a socket`);
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.createConnection(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
  if (live) throw new KeydError('unavailable', `another keyd is already listening on ${socketPath}`);
  await fsp.unlink(socketPath);
}

export class KeydServer {
  readonly socketPath: string;
  readonly #server: net.Server;
  readonly #sockets = new Set<net.Socket>();

  private constructor(socketPath: string, server: net.Server) {
    this.socketPath = socketPath;
    this.#server = server;
  }

  /** Creates the private socket directory, clears a stale socket, listens, and sets the socket to 0600. */
  static async listen(opts: KeydServerOptions): Promise<KeydServer> {
    const socketPath = path.resolve(opts.socketPath);
    await ensurePrivateDir(path.dirname(socketPath));
    await clearStaleSocket(socketPath);
    const table = handlers(opts.backend);
    const limits = {
      maxBytes: opts.maxMessageBytes ?? MAX_MESSAGE_BYTES,
      maxInflight: opts.maxInflightPerConnection ?? 8,
      idleMs: opts.idleTimeoutMs ?? 300_000,
    };
    const server = net.createServer();
    const keyd = new KeydServer(socketPath, server);
    server.maxConnections = opts.maxConnections ?? 32;
    server.on('connection', (socket) => keyd.#serve(socket, table, limits));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await fsp.chmod(socketPath, 0o600);
    return keyd;
  }

  #serve(socket: net.Socket, table: Handlers, limits: { maxBytes: number; maxInflight: number; idleMs: number }): void {
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(limits.idleMs, () => socket.destroy());
    let pending: Buffer = Buffer.alloc(0);
    let inflight = 0;
    let closed = false;

    const reply = (line: string): void => {
      if (!socket.destroyed && socket.writable) socket.write(line);
    };

    const handle = async (raw: Buffer): Promise<void> => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        reply(errorResponse(null, JSONRPC_ERROR.parseError, 'parse error'));
        return;
      }
      const req = requestSchema.safeParse(json);
      if (!req.success) {
        reply(errorResponse(null, JSONRPC_ERROR.invalidRequest, 'invalid request (an id is required; batches are not supported)'));
        return;
      }
      const { id, method, params } = req.data;
      if (!isRpcMethod(method)) {
        reply(errorResponse(id, JSONRPC_ERROR.methodNotFound, `method not found: ${method.slice(0, 64)}`));
        return;
      }
      if (inflight >= limits.maxInflight) {
        reply(keydErrorResponse(id, new KeydError('too_many_requests', `at most ${limits.maxInflight} requests in flight per connection`)));
        return;
      }
      const parsed = METHOD_PARAMS[method].safeParse(params ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue === undefined ? '' : `${issue.path.join('.')}: ${issue.message}`;
        reply(keydErrorResponse(id, new KeydError('invalid_params', `invalid params for ${method}: ${where}`)));
        return;
      }
      inflight++;
      try {
        const run = table[method] as (p: unknown) => Promise<unknown>;
        const result = await run(parsed.data);
        reply(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
      } catch (err) {
        reply(err instanceof KeydError ? keydErrorResponse(id, err) : errorResponse(id, JSONRPC_ERROR.internal, 'internal error', 'internal'));
      } finally {
        inflight--;
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (closed) return;
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      for (;;) {
        const nl = pending.indexOf(0x0a);
        if (nl < 0 ? pending.length > limits.maxBytes : nl > limits.maxBytes) {
          closed = true;
          pending = Buffer.alloc(0);
          reply(keydErrorResponse(null, new KeydError('message_too_large', `a request line may be at most ${limits.maxBytes} bytes`)));
          socket.end();
          return;
        }
        if (nl < 0) return;
        const line = pending.subarray(0, nl);
        pending = pending.subarray(nl + 1);
        if (line.length > 0) void handle(line);
      }
    });
  }

  /** Stops accepting, closes open connections, and removes the socket file. */
  async close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await fsp.rm(this.socketPath, { force: true });
  }
}
