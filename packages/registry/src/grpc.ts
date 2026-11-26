/**
 * gRPC client factory for the Concordium testnet node API (TLS), plus the narrow client interface
 * the readers in this package use, so tests can substitute recorded responses.
 *
 * The web-sdk's read methods take no AbortSignal, so a caller that gives up on a read cannot cancel
 * its call: the call keeps its HTTP/2 stream open until the client's own deadline. A client made
 * here cancels the calls started inside {@link withCallSignal} when that signal aborts (the
 * transport sends RST_STREAM CANCEL), and {@link closeGrpcClient} closes its channel.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { BlockHash, type ConcordiumGRPCClient } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { TESTNET_GENESIS, TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from './constants.js';
import { WrongNetworkError } from './errors.js';

/** The options of the web-sdk's Node client (protobuf-ts GrpcOptions), named without importing protobuf-ts. */
export type GrpcClientOptions = NonNullable<ConstructorParameters<typeof ConcordiumGRPCNodeClient>[3]>;
type RpcInterceptor = NonNullable<GrpcClientOptions['interceptors']>[number];
type RpcCallOptions = Parameters<NonNullable<RpcInterceptor['interceptUnary']>>[3];

/** The signal of the read running in this async context (withCallSignal). */
const callSignal = new AsyncLocalStorage<AbortSignal>();

/**
 * Runs `read` so that every gRPC call it starts on a client made here is cancelled when `signal`
 * aborts (for example when a retry loop abandons the attempt at its deadline). Calls started after
 * the signal aborted end at once with DEADLINE_EXCEEDED instead of being sent.
 */
export function withCallSignal<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  return callSignal.run(signal, read);
}

function scoped(options: RpcCallOptions): RpcCallOptions {
  const signal = callSignal.getStore();
  if (signal === undefined) return options;
  // The transport cancels on a later 'abort' event only: a signal that has already fired would never
  // cancel the call, so the call gets a deadline of now instead.
  if (signal.aborted) return { ...options, timeout: 0 };
  return { ...options, abort: options.abort === undefined ? signal : AbortSignal.any([options.abort, signal]) };
}

/** Hands the {@link withCallSignal} signal to unary and server-streaming calls (the reads). */
export const CALL_SIGNAL_INTERCEPTOR: RpcInterceptor = Object.freeze({
  interceptUnary: (next, method, input, options) => next(method, input, scoped(options)),
  interceptServerStreaming: (next, method, input, options) => next(method, input, scoped(options)),
} satisfies RpcInterceptor);

/**
 * The client options of {@link createTestnetGrpcClient}: the per-call deadline, the channel options
 * below and {@link CALL_SIGNAL_INTERCEPTOR}. Exported so a test can build the same client over a
 * plaintext local server.
 */
export function testnetClientOptions(timeoutMs = 15_000): Partial<GrpcClientOptions> {
  return { timeout: timeoutMs, clientOptions: { ...TESTNET_CHANNEL_OPTIONS }, interceptors: [CALL_SIGNAL_INTERCEPTOR] };
}

/**
 * Closes the channel of a web-sdk 12 Node client, so no connection, keepalive or pending connect
 * outlives the work that needed it; calls still open end with CANCELLED. The web-sdk keeps its
 * transport private, so this reaches `GrpcTransport.close()` (grpc-js `Client.close()`) through the
 * fields web-sdk 12.0.2 has (test/grpcCancel.test.ts pins them), and does nothing on any other shape
 * (a fake client, another version).
 */
export function closeGrpcClient(client: unknown): void {
  const transport = (client as { client?: { _transport?: { close?: unknown } } } | null)?.client?._transport;
  if (typeof transport?.close === 'function') (transport.close as () => void).call(transport);
}

/** The subset of the web-sdk gRPC client used by this package. */
export type RegistryGrpcClient = Pick<
  ConcordiumGRPCClient,
  'invokeContract' | 'getInstanceInfo' | 'getAccountInfo' | 'getConsensusStatus'
>;

export interface TestnetClientOptions {
  /** Default `grpc.testnet.concordium.com`. */
  readonly host?: string;
  /** Default 20000. */
  readonly port?: number;
  /** Per-call deadline in milliseconds. Default 15 s. */
  readonly timeoutMs?: number;
}

/**
 * grpc-js channel options for a long-lived client that may sit idle (the verifier between
 * consents). The public node sits behind a load balancer that drops idle HTTP/2 connections without
 * telling the client, and calls sent on such a connection hang until their deadline
 * (DEADLINE_EXCEEDED after 15 s, seen 25 Nov 2026). Keepalive pings find a dead connection within
 * about 10 s, and a channel idle for 4 minutes reconnects on its next call.
 */
export const TESTNET_CHANNEL_OPTIONS = Object.freeze({
  'grpc.keepalive_time_ms': 60_000,
  'grpc.keepalive_timeout_ms': 10_000,
  'grpc.keepalive_permit_without_calls': 1,
  'grpc.client_idle_timeout_ms': 240_000,
});

/**
 * A TLS gRPC client for the public testnet node. It never sends transactions on its own. Calls made
 * inside {@link withCallSignal} are cancelled when that signal aborts.
 */
export function createTestnetGrpcClient(opts: TestnetClientOptions = {}): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(opts.host ?? TESTNET_GRPC_HOST, opts.port ?? TESTNET_GRPC_PORT, credentials.createSsl(), testnetClientOptions(opts.timeoutMs));
}

/** Fail unless the node's genesis block is the testnet genesis (spec §1.1). */
export async function assertTestnet(client: Pick<RegistryGrpcClient, 'getConsensusStatus'>): Promise<void> {
  const status = await client.getConsensusStatus();
  const genesis = BlockHash.toHexString(status.genesisBlock);
  if (genesis !== TESTNET_GENESIS) throw new WrongNetworkError(TESTNET_GENESIS, genesis);
}
