/**
 * KeydClient: talks to the keyd daemon over its Unix socket and offers the shared signer
 * interfaces. It reconnects lazily, bounds every request by a timeout and the response size,
 * parses responses strictly, and verifies every signature it receives against the key's public
 * key before returning it (fail closed).
 */
import net from 'node:net';
import {
  aauthPartsFor,
  aauthSignatureBase,
  type AAuthSigningRequest,
  acceptSigningBytes,
  type AgentCardSignatureJson,
  base64urlDecode,
  CARD_JWS_ALG,
  CARD_JWS_TYP,
  cardSigningInput,
  type CloseAckV1,
  CloseAckV1Codec,
  type CloseVoucherV1,
  CloseVoucherV1Codec,
  CodecError,
  type ConsentAttestationV1,
  ConsentAttestationV1Codec,
  decodeCardProtected,
  ed25519Verify,
  externalKeyIdEqual,
  fromHex,
  type AnyHandshakeHello,
  type HandshakeAccept,
  helloSigningBytes,
  type LimitV1,
  LimitV1Codec,
  parseCardKid,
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
import { type KeyInfo, verifiesUnderKey } from '../keys/key.js';
import type { LaneSyncResult } from '../policy/engine.js';
import { type DrpRequestV1, encodeDrpRequestV1 } from '../drpRequest.js';
import type { SignedVoucher, VoucherPolicy } from '../signer.js';
import {
  bindAttestor,
  bindBuyer,
  bindSeller,
  type KeydAttestorSigner,
  type KeydBackend,
  type KeydBuyerSigner,
  type KeydSellerSigner,
  keyIdFromInfo,
} from '../signers.js';
import { encodeTabStatusRequestV1, type TabStatusRequestV1 } from '../statusRequest.js';
import {
  cardSignatureResultSchema,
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
  aauthRequestWire,
  agreementWire,
  attestationWire,
  closeAckWire,
  closeWire,
  drpRequestWire,
  type JsonObject,
  limitWire,
  policyWire,
  receiptWire,
  reportWire,
  statusRequestWire,
  voucherWire,
} from './wire.js';

/**
 * Default per-request timeout, ms. Longer than keyd's worst case, because the daemon goes on with a
 * request the client gave up on: a voucher committed after the client timed out leaves the client's
 * retry at the same seq refused with `seq_not_next`. The worst case is about 45 s for one terms
 * lookup (the first voucher on a tab: a 30 s retry budget plus a last 15 s call), and about 55 s
 * when a refusal over the on-chain bound is read again (only after a first read of at most 10 s,
 * `FRESH_REREAD_WITHIN_MS`).
 */
export const DEFAULT_KEYD_TIMEOUT_MS = 60_000;

export interface KeydClientOptions {
  /** The daemon's socket (KEYD_SOCKET). */
  socketPath: string;
  /** Per-request timeout (default {@link DEFAULT_KEYD_TIMEOUT_MS}, 60 s). Keep it above keyd's worst case of about 55 s. */
  timeoutMs?: number;
  /** Largest accepted response line (default 64 KiB). */
  maxMessageBytes?: number;
  /**
   * Requests this client keeps in flight on its connection (default 8, the daemon's
   * per-connection limit); further calls wait for a free slot instead of being refused. A request
   * that times out client-side keeps its slot until the daemon answers it (the daemon still counts
   * it); when every slot is held that way, the client opens a new connection.
   */
  maxInflight?: number;
  /**
   * How long every slot may stay held by timed-out requests before the client gives the
   * connection up and opens a new one (default 4 × timeoutMs).
   */
  recycleAfterMs?: number;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** The connection the request was written to. */
  socket: net.Socket;
  /** Frees the connection slot (once). */
  release: () => void;
  /** The caller already got a timeout; the daemon may still be working on it. */
  timedOut: boolean;
}

export class KeydClient implements KeydBackend {
  readonly #opts: Required<Omit<KeydClientOptions, 'recycleAfterMs'>> & { recycleAfterMs: number };
  #socket: net.Socket | undefined;
  #connecting: Promise<net.Socket> | undefined;
  readonly #pending = new Map<number, Pending>();
  readonly #identities = new Map<string, Promise<KeyInfo>>();
  #nextId = 1;
  #closed = false;
  #active = 0;
  /** Timed-out requests still holding a slot on the current connection. */
  #orphans = 0;
  #recycle: NodeJS.Timeout | undefined;
  readonly #waiting: (() => void)[] = [];

  constructor(opts: KeydClientOptions) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_KEYD_TIMEOUT_MS;
    this.#opts = { maxMessageBytes: MAX_MESSAGE_BYTES, maxInflight: 8, ...opts, timeoutMs, recycleAfterMs: opts.recycleAfterMs ?? 4 * timeoutMs };
    if (!Number.isInteger(this.#opts.maxInflight) || this.#opts.maxInflight < 1) throw new RangeError('maxInflight must be a positive integer');
  }

  buyer(name: string): KeydBuyerSigner {
    return bindBuyer(this, name);
  }

  seller(name: string): KeydSellerSigner {
    return bindSeller(this, name);
  }

  attestor(name: string): KeydAttestorSigner {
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

  signHello(name: string, hello: AnyHandshakeHello): Promise<Uint8Array> {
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

  signStatusRequest(name: string, request: TabStatusRequestV1): Promise<Uint8Array> {
    return this.#signed('signStatusRequest', name, { request: statusRequestWire.toWire(request) }, encodeTabStatusRequestV1(request));
  }

  signDrpRequest(name: string, request: DrpRequestV1): Promise<Uint8Array> {
    return this.#signed('signDrpRequest', name, { request: drpRequestWire.toWire(request) }, encodeDrpRequestV1(request));
  }

  signLimit(name: string, limit: LimitV1): Promise<Uint8Array> {
    return this.#signed('signLimit', name, { limit: limitWire.toWire(limit) }, LimitV1Codec.encode(limit));
  }

  /** The base keyd signs presents this key inline for an enrolment, so the client needs the key to check it. */
  async signAAuthRequest(name: string, request: AAuthSigningRequest): Promise<Uint8Array> {
    const info = await this.identity(name);
    let preimage: Uint8Array = new Uint8Array();
    if (info.keyType === undefined) {
      try {
        preimage = aauthSignatureBase(aauthPartsFor(request, fromHex(info.publicKey, 32)));
      } catch (err) {
        if (err instanceof CodecError) throw new KeydError('invalid_message', err.message);
        throw err;
      }
    }
    // A secp256k1 key: keyd refuses (key_type_unsupported); a signature it returned would not verify.
    return this.#signed('signAAuthRequest', name, { request: aauthRequestWire.toWire(request) }, preimage);
  }

  /**
   * Fails closed unless the protected header is keyd's fixed one naming this key's CIS-8 key id and
   * the signature verifies over the card sent, as every other signature this client returns.
   */
  async signCard(name: string, card: Readonly<Record<string, unknown>>): Promise<AgentCardSignatureJson> {
    const [result, info] = await Promise.all([this.#call('signCard', { key: name, card: card as JsonObject }), this.identity(name)]);
    const sig = parse(cardSignatureResultSchema, result, 'signCard');
    const bad = (why: string): never => {
      throw new KeydError('internal', `keyd returned a signCard signature that ${why} for key "${name}"`);
    };
    let header: Record<string, unknown>;
    try {
      header = decodeCardProtected(sig.protected);
    } catch {
      return bad('has an unreadable protected header');
    }
    const keys = Object.keys(header).sort().join(',');
    if (keys !== 'alg,kid,typ' || header['alg'] !== CARD_JWS_ALG || header['typ'] !== CARD_JWS_TYP || typeof header['kid'] !== 'string') {
      bad('is not under the fixed protected header');
    }
    let named = false;
    try {
      named = externalKeyIdEqual(parseCardKid(header['kid'] as string).keyId, keyIdFromInfo(info));
    } catch {
      named = false;
    }
    if (!named) bad('names another key');
    if (info.keyType !== undefined) bad('is not from an ed25519 key');
    if (!ed25519Verify(base64urlDecode(sig.signature), cardSigningInput(sig.protected, card), fromHex(info.publicKey, 32))) bad('does not verify');
    return sig;
  }

  async resyncLane(name: string, receipt: ReceiptV1, signature: Uint8Array, answered?: SignedVoucher): Promise<LaneSyncResult> {
    const result = await this.#call('resyncLane', {
      key: name,
      receipt: receiptWire.toWire(receipt),
      signature: toHex(signature),
      // Sent only when there is one, so a daemon from before `answered` still takes the other resyncs.
      ...(answered === undefined ? {} : { answered: { voucher: voucherWire.toWire(answered.voucher), signature: toHex(answered.signature) } }),
    });
    return parse(resyncResultSchema, result, 'resyncLane');
  }

  /** Closes the connection; pending and queued requests fail with `unavailable`. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#recycle);
    this.#socket?.destroy();
    this.#failAll(new KeydError('unavailable', 'the keyd client was closed'), null);
    for (const wake of this.#waiting.splice(0)) wake();
  }

  // -------------------------------------------------------------------------

  async #signed(method: RpcMethod, name: string, params: JsonObject, preimage: Uint8Array): Promise<Uint8Array> {
    const [result, info] = await Promise.all([this.#call(method, { key: name, ...params }), this.identity(name)]);
    const { signature } = parse(signatureResultSchema, result, method);
    if (!verifiesForKey(info, signature, preimage)) {
      throw new KeydError('internal', `keyd returned a ${method} signature that does not verify against key "${name}"`);
    }
    return signature;
  }

  /**
   * Runs one request in a connection slot. The slot is held until the daemon answers (or the
   * connection closes), not just until the caller gives up, because the daemon counts the request
   * against its per-connection limit until then. A released slot passes straight to the next waiter.
   */
  async #call(method: RpcMethod, params: JsonObject): Promise<unknown> {
    if (this.#active < this.#opts.maxInflight) this.#active++;
    else await new Promise<void>((wake) => this.#waiting.push(wake));
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift();
      if (next === undefined) this.#active--;
      else next();
    };
    return this.#send(method, params, release);
  }

  async #send(method: RpcMethod, params: JsonObject, release: () => void): Promise<unknown> {
    let socket: net.Socket;
    try {
      if (this.#closed) throw new KeydError('unavailable', 'the keyd client was closed');
      socket = await this.#connect();
    } catch (err) {
      release();
      throw err;
    }
    const id = this.#nextId++;
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    if (Buffer.byteLength(line) > this.#opts.maxMessageBytes) {
      release();
      throw new KeydError('message_too_large', `${method} request exceeds ${this.#opts.maxMessageBytes} bytes`);
    }
    return new Promise<unknown>((resolve, reject) => {
      const entry: Pending = {
        resolve,
        reject,
        socket,
        release,
        timedOut: false,
        timer: setTimeout(() => {
          // The caller gives up; the request keeps its slot until the daemon answers it.
          entry.timedOut = true;
          this.#orphans++;
          reject(new KeydError('unavailable', `keyd did not answer ${method} within ${this.#opts.timeoutMs} ms`));
          this.#watchOrphans(socket);
        }, this.#opts.timeoutMs),
      };
      this.#pending.set(id, entry);
      socket.write(line);
    });
  }

  /**
   * When every slot is held by a timed-out request, waits `recycleAfterMs` for the daemon to answer
   * one; if none is answered by then, the connection is given up (its slots are freed, and the
   * daemon's limit applies to the new connection afresh).
   */
  #watchOrphans(socket: net.Socket): void {
    if (this.#orphans < this.#opts.maxInflight || this.#recycle !== undefined) return;
    this.#recycle = setTimeout(() => {
      this.#recycle = undefined;
      if (this.#orphans >= this.#opts.maxInflight && !socket.destroyed) socket.destroy();
    }, this.#opts.recycleAfterMs);
    this.#recycle.unref();
  }

  /** Removes a request and frees its slot. */
  #finish(id: number, entry: Pending): void {
    this.#pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.timedOut) this.#orphans--;
    entry.release();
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
        this.#failAll(new KeydError('unavailable', 'the keyd connection closed'), socket);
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
      if ('error' in msg) this.#failAll(toKeydError(msg.error), null);
      return;
    }
    const pending = this.#pending.get(msg.id);
    if (pending === undefined) return;
    this.#finish(msg.id, pending);
    if (pending.timedOut) return;
    if ('error' in msg) pending.reject(toKeydError(msg.error));
    else pending.resolve(msg.result);
  }

  /** Fails the requests written to `socket` (every request when null) and frees their slots. */
  #failAll(err: Error, socket: net.Socket | null): void {
    for (const [id, p] of [...this.#pending]) {
      if (socket !== null && p.socket !== socket) continue;
      this.#finish(id, p);
      if (!p.timedOut) p.reject(err);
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

/** Whether `signature` over `preimage` is key `info`'s: ed25519, or EIP-191 for a secp256k1 key (`keyType` set). */
function verifiesForKey(info: KeyInfo, signature: Uint8Array, preimage: Uint8Array): boolean {
  if (info.keyType === 'secp256k1') return verifiesUnderKey(keyIdFromInfo(info), signature, preimage);
  return ed25519Verify(signature, preimage, fromHex(info.publicKey, 32));
}
