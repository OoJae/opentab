/**
 * KeydClient: talks to the keyd daemon over its Unix socket and offers the shared signer
 * interfaces. It reconnects lazily, bounds every request by a timeout and the response size,
 * parses responses strictly, and verifies every signature it receives against the key's public
 * key before returning it (fail closed).
 */
import net from 'node:net';
import {
  acceptSigningBytes,
  type CloseAckV1,
  CloseAckV1Codec,
  type CloseVoucherV1,
  CloseVoucherV1Codec,
  type ConsentAttestationV1,
  ConsentAttestationV1Codec,
  ed25519Verify,
  fromHex,
  type HandshakeAccept,
  type HandshakeHello,
  helloSigningBytes,
  type ReceiptV1,
  ReceiptV1Codec,
  type ReportV1,
  ReportV1Codec,
  type TabAgreementV1,
  TabAgreementV1Codec,
  toHex,
  type VoucherV1,
  VoucherV1Codec,
} from '@opentab/codec';
import type { z } from 'zod';
import type { KeydStatus } from '../core.js';
import { isKeydErrorCode, KeydError } from '../errors.js';
import type { KeyInfo } from '../keys/key.js';
import type { LaneSyncResult } from '../policy/engine.js';
import type { AttestorSigner, SellerSigner, VoucherPolicy } from '../signer.js';
import { bindAttestor, bindBuyer, bindSeller, type KeydBackend, type KeydBuyerSigner } from '../signers.js';
import {
  JSONRPC_ERROR,
  keyInfoSchema,
  MAX_MESSAGE_BYTES,
  type RpcMethod,
  responseSchema,
  resyncResultSchema,
  signatureResultSchema,
  statusSchema,
} from './protocol.js';
import {
  agreementWire,
  attestationWire,
  closeAckWire,
  closeWire,
  type JsonObject,
  policyWire,
  receiptWire,
  reportWire,
  voucherWire,
} from './wire.js';

export interface KeydClientOptions {
  /** The daemon's socket (KEYD_SOCKET). */
  socketPath: string;
  /** Per-request timeout (default 10 s). */
  timeoutMs?: number;
  /** Largest accepted response line (default 64 KiB). */
  maxMessageBytes?: number;
  /**
   * Requests this client keeps in flight on its connection (default 8, the daemon's
   * per-connection limit); further calls wait for a free slot instead of being refused.
   */
  maxInflight?: number;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class KeydClient implements KeydBackend {
  readonly #opts: Required<KeydClientOptions>;
  #socket: net.Socket | undefined;
  #connecting: Promise<net.Socket> | undefined;
  readonly #pending = new Map<number, Pending>();
  readonly #identities = new Map<string, Promise<KeyInfo>>();
  #nextId = 1;
  #closed = false;
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(opts: KeydClientOptions) {
    this.#opts = { timeoutMs: 10_000, maxMessageBytes: MAX_MESSAGE_BYTES, maxInflight: 8, ...opts };
    if (!Number.isInteger(this.#opts.maxInflight) || this.#opts.maxInflight < 1) throw new RangeError('maxInflight must be a positive integer');
  }

  buyer(name: string): KeydBuyerSigner {
    return bindBuyer(this, name);
  }

  seller(name: string): SellerSigner {
    return bindSeller(this, name);
  }

  attestor(name: string): AttestorSigner {
    return bindAttestor(this, name);
  }

  async identity(name: string): Promise<KeyInfo> {
    let info = this.#identities.get(name);
    if (info === undefined) {
      info = this.#call('identity', { key: name }).then((r) => parse(keyInfoSchema, r, 'identity') as KeyInfo);
      info.catch(() => this.#identities.delete(name));
      this.#identities.set(name, info);
    }
    return info;
  }

  async status(): Promise<KeydStatus> {
    return parse(statusSchema, await this.#call('status', {}), 'status');
  }

  signHello(name: string, hello: HandshakeHello): Promise<Uint8Array> {
    return this.#signed('signHello', name, { hello: hello as unknown as JsonObject }, helloSigningBytes(hello));
  }

  signAccept(name: string, accept: HandshakeAccept): Promise<Uint8Array> {
    return this.#signed('signAccept', name, { accept: accept as unknown as JsonObject }, acceptSigningBytes(accept));
  }

  signAgreement(name: string, agreement: TabAgreementV1): Promise<Uint8Array> {
    return this.#signed('signAgreement', name, { agreement: agreementWire.toWire(agreement) }, TabAgreementV1Codec.encode(agreement));
  }

  signVoucher(name: string, voucher: VoucherV1, policy: VoucherPolicy): Promise<Uint8Array> {
    return this.#signed(
      'signVoucher',
      name,
      { voucher: voucherWire.toWire(voucher), policy: policyWire.toWire(policy) },
      VoucherV1Codec.encode(voucher),
    );
  }

  signClose(name: string, close: CloseVoucherV1): Promise<Uint8Array> {
    return this.#signed('signClose', name, { close: closeWire.toWire(close) }, CloseVoucherV1Codec.encode(close));
  }

  signReceipt(name: string, receipt: ReceiptV1): Promise<Uint8Array> {
    return this.#signed('signReceipt', name, { receipt: receiptWire.toWire(receipt) }, ReceiptV1Codec.encode(receipt));
  }

  signCloseAck(name: string, ack: CloseAckV1): Promise<Uint8Array> {
    return this.#signed('signCloseAck', name, { ack: closeAckWire.toWire(ack) }, CloseAckV1Codec.encode(ack));
  }

  signReport(name: string, report: ReportV1): Promise<Uint8Array> {
    return this.#signed('signReport', name, { report: reportWire.toWire(report) }, ReportV1Codec.encode(report));
  }

  signAttestation(name: string, attestation: ConsentAttestationV1): Promise<Uint8Array> {
    return this.#signed(
      'signAttestation',
      name,
      { attestation: attestationWire.toWire(attestation) },
      ConsentAttestationV1Codec.encode(attestation),
    );
  }

  async resyncLane(name: string, receipt: ReceiptV1, signature: Uint8Array): Promise<LaneSyncResult> {
    const result = await this.#call('resyncLane', { key: name, receipt: receiptWire.toWire(receipt), signature: toHex(signature) });
    return parse(resyncResultSchema, result, 'resyncLane');
  }

  /** Closes the connection; pending and queued requests fail with `unavailable`. */
  close(): void {
    this.#closed = true;
    this.#socket?.destroy();
    this.#failAll(new KeydError('unavailable', 'the keyd client was closed'));
    for (const wake of this.#waiting.splice(0)) wake();
  }

  // -------------------------------------------------------------------------

  async #signed(method: RpcMethod, name: string, params: JsonObject, preimage: Uint8Array): Promise<Uint8Array> {
    const [result, info] = await Promise.all([this.#call(method, { key: name, ...params }), this.identity(name)]);
    const { signature } = parse(signatureResultSchema, result, method);
    if (!ed25519Verify(signature, preimage, fromHex(info.publicKey, 32))) {
      throw new KeydError('internal', `keyd returned a ${method} signature that does not verify against key "${name}"`);
    }
    return signature;
  }

  /** Runs one request in a connection slot; a released slot passes straight to the next waiter. */
  async #call(method: RpcMethod, params: JsonObject): Promise<unknown> {
    if (this.#active < this.#opts.maxInflight) this.#active++;
    else await new Promise<void>((wake) => this.#waiting.push(wake));
    try {
      return await this.#send(method, params);
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) this.#active--;
      else next();
    }
  }

  async #send(method: RpcMethod, params: JsonObject): Promise<unknown> {
    if (this.#closed) throw new KeydError('unavailable', 'the keyd client was closed');
    const socket = await this.#connect();
    const id = this.#nextId++;
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    if (Buffer.byteLength(line) > this.#opts.maxMessageBytes) {
      throw new KeydError('message_too_large', `${method} request exceeds ${this.#opts.maxMessageBytes} bytes`);
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new KeydError('unavailable', `keyd did not answer ${method} within ${this.#opts.timeoutMs} ms`));
      }, this.#opts.timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      socket.write(line);
    });
  }

  #connect(): Promise<net.Socket> {
    if (this.#socket !== undefined && !this.#socket.destroyed) return Promise.resolve(this.#socket);
    this.#connecting ??= new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(this.#opts.socketPath);
      let buffered: Buffer = Buffer.alloc(0);
      socket.once('connect', () => {
        this.#socket = socket;
        this.#connecting = undefined;
        resolve(socket);
      });
      socket.on('data', (chunk: Buffer) => {
        buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
        for (;;) {
          const nl = buffered.indexOf(0x0a);
          if (nl < 0 ? buffered.length > this.#opts.maxMessageBytes : nl > this.#opts.maxMessageBytes) {
            socket.destroy(new KeydError('message_too_large', 'keyd sent an oversized response'));
            return;
          }
          if (nl < 0) return;
          const line = buffered.subarray(0, nl).toString('utf8');
          buffered = buffered.subarray(nl + 1);
          this.#onLine(line);
        }
      });
      socket.on('error', (err) => {
        if (this.#connecting !== undefined) {
          this.#connecting = undefined;
          reject(new KeydError('unavailable', `cannot reach keyd at ${this.#opts.socketPath}: ${err.message}`));
        }
      });
      socket.on('close', () => {
        if (this.#socket === socket) this.#socket = undefined;
        this.#failAll(new KeydError('unavailable', 'the keyd connection closed'));
      });
    });
    return this.#connecting;
  }

  #onLine(line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return;
    }
    const res = responseSchema.safeParse(json);
    if (!res.success) return;
    const msg = res.data;
    if (typeof msg.id !== 'number') {
      if ('error' in msg) this.#failAll(toKeydError(msg.error));
      return;
    }
    const pending = this.#pending.get(msg.id);
    if (pending === undefined) return;
    this.#pending.delete(msg.id);
    clearTimeout(pending.timer);
    if ('error' in msg) pending.reject(toKeydError(msg.error));
    else pending.resolve(msg.result);
  }

  #failAll(err: Error): void {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.#pending.delete(id);
    }
  }
}

function toKeydError(error: { code: number; message: string; data?: { error: string } | undefined }): KeydError {
  const code = error.data?.error;
  if (isKeydErrorCode(code)) return new KeydError(code, error.message);
  return new KeydError(error.code === JSONRPC_ERROR.invalidParams ? 'invalid_params' : 'internal', error.message);
}

function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new KeydError('internal', `keyd sent a malformed ${what} result`);
  return r.data;
}
